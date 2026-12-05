"""SQLite persistence for favorites and teleport history."""

from __future__ import annotations

import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class SpooferStore:
    """Thread-safe lightweight SQLite store for saved locations and history."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_schema(self) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS favorites (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    lat REAL NOT NULL,
                    lon REAL NOT NULL,
                    note TEXT DEFAULT '',
                    created_at TEXT NOT NULL
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    lat REAL NOT NULL,
                    lon REAL NOT NULL,
                    label TEXT DEFAULT '',
                    note TEXT DEFAULT '',
                    created_at TEXT NOT NULL
                )
                """
            )
            cols = {
                row["name"]
                for row in conn.execute("PRAGMA table_info(history)").fetchall()
            }
            if "note" not in cols:
                conn.execute("ALTER TABLE history ADD COLUMN note TEXT DEFAULT ''")
            conn.commit()

    def list_favorites(self) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT id, name, lat, lon, note, created_at FROM favorites ORDER BY id DESC"
            ).fetchall()
        return [dict(row) for row in rows]

    def add_favorite(self, name: str, lat: float, lon: float, note: str = "") -> dict[str, Any]:
        clean_name = name.strip()
        if not clean_name:
            raise ValueError("Favorite name cannot be empty")
        created_at = _utc_now_iso()
        with self._connect() as conn:
            cur = conn.execute(
                "INSERT INTO favorites (name, lat, lon, note, created_at) VALUES (?, ?, ?, ?, ?)",
                (clean_name, float(lat), float(lon), note.strip(), created_at),
            )
            conn.commit()
            fav_id = int(cur.lastrowid)
        return {
            "id": fav_id,
            "name": clean_name,
            "lat": float(lat),
            "lon": float(lon),
            "note": note.strip(),
            "created_at": created_at,
        }

    def delete_favorite(self, fav_id: int) -> bool:
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM favorites WHERE id = ?", (int(fav_id),))
            conn.commit()
            return cur.rowcount > 0

    def add_history(
        self,
        lat: float,
        lon: float,
        label: str = "",
        note: str = "",
    ) -> dict[str, Any]:
        created_at = _utc_now_iso()
        clean_label = label.strip()
        clean_note = note.strip()
        with self._connect() as conn:
            cur = conn.execute(
                "INSERT INTO history (lat, lon, label, note, created_at) VALUES (?, ?, ?, ?, ?)",
                (float(lat), float(lon), clean_label, clean_note, created_at),
            )
            conn.commit()
            row_id = int(cur.lastrowid)
        return {
            "id": row_id,
            "lat": float(lat),
            "lon": float(lon),
            "label": clean_label,
            "note": clean_note,
            "created_at": created_at,
        }

    def list_history(self, limit: int = 30) -> list[dict[str, Any]]:
        safe_limit = max(1, min(200, int(limit)))
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT id, lat, lon, label, note, created_at FROM history ORDER BY id DESC LIMIT ?",
                (safe_limit,),
            ).fetchall()
        return [dict(row) for row in rows]

    def update_history_note(
        self,
        history_id: int,
        note: str,
        label: Optional[str] = None,
    ) -> Optional[dict[str, Any]]:
        clean_note = note.strip()
        with self._connect() as conn:
            if label is not None:
                cur = conn.execute(
                    "UPDATE history SET note = ?, label = ? WHERE id = ?",
                    (clean_note, label.strip(), int(history_id)),
                )
            else:
                cur = conn.execute(
                    "UPDATE history SET note = ? WHERE id = ?",
                    (clean_note, int(history_id)),
                )
            conn.commit()
            if cur.rowcount == 0:
                return None
            row = conn.execute(
                "SELECT id, lat, lon, label, note, created_at FROM history WHERE id = ?",
                (int(history_id),),
            ).fetchone()
        return dict(row) if row is not None else None

    def delete_history(self, history_id: int) -> bool:
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM history WHERE id = ?", (int(history_id),))
            conn.commit()
            return cur.rowcount > 0
