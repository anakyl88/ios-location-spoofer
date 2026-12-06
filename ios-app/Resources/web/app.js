(() => {
  const $ = (id) => document.getElementById(id);

  // ---------- Native Swift WKWebView Bridge ----------
  let nextReqId = 1;
  const pending = new Map();

  window.__nativeResolve = (id, result, errMsg) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (errMsg) entry.reject(new Error(errMsg));
    else entry.resolve(result);
  };

  window.__nativeStatus = (status) => {
    renderStatus(status);
  };

  function nativeCall(action, payload = {}) {
    return new Promise((resolve, reject) => {
      const handler = window.webkit?.messageHandlers?.spoofer;
      if (!handler) {
        reject(new Error("Thiếu bridge iOS native"));
        return;
      }
      const id = nextReqId++;
      pending.set(id, { resolve, reject });
      handler.postMessage({ id, action, payload });
    });
  }

  // ---------- Coordinate Math (WGS-84 / GCJ-02 / BD-09) ----------
  const PI = Math.PI;
  const X_PI = (PI * 3000.0) / 180.0;
  const EARTH_A = 6378245.0;
  const EARTH_EE = 0.00669342162296594323;

  function outOfChina(lat, lon) {
    return !(lon >= 72.004 && lon <= 137.8347 && lat >= 0.8293 && lat <= 55.8271);
  }

  function transformLat(x, y) {
    let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
    ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
    ret += ((20.0 * Math.sin(y * PI) + 40.0 * Math.sin((y / 3.0) * PI)) * 2.0) / 3.0;
    ret += ((160.0 * Math.sin((y / 12.0) * PI) + 320.0 * Math.sin((y * PI) / 30.0)) * 2.0) / 3.0;
    return ret;
  }

  function transformLon(x, y) {
    let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
    ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
    ret += ((20.0 * Math.sin(x * PI) + 40.0 * Math.sin((x / 3.0) * PI)) * 2.0) / 3.0;
    ret += ((150.0 * Math.sin((x / 12.0) * PI) + 300.0 * Math.sin((x / 30.0) * PI)) * 2.0) / 3.0;
    return ret;
  }

  function wgs84ToGcj02(lat, lon) {
    if (outOfChina(lat, lon)) return { lat, lon };
    let dLat = transformLat(lon - 105.0, lat - 35.0);
    let dLon = transformLon(lon - 105.0, lat - 35.0);
    const radLat = (lat / 180.0) * PI;
    let magic = Math.sin(radLat);
    magic = 1.0 - EARTH_EE * magic * magic;
    const sqrtMagic = Math.sqrt(magic);
    dLat = (dLat * 180.0) / (((EARTH_A * (1.0 - EARTH_EE)) / (magic * sqrtMagic)) * PI);
    dLon = (dLon * 180.0) / ((EARTH_A / sqrtMagic) * Math.cos(radLat) * PI);
    return { lat: lat + dLat, lon: lon + dLon };
  }

  function gcj02ToWgs84(lat, lon) {
    if (outOfChina(lat, lon)) return { lat, lon };
    let wLat = lat;
    let wLon = lon;
    for (let i = 0; i < 4; i += 1) {
      const g = wgs84ToGcj02(wLat, wLon);
      wLat += lat - g.lat;
      wLon += lon - g.lon;
    }
    return { lat: wLat, lon: wLon };
  }

  function bd09ToWgs84(lat, lon) {
    const x = lon - 0.0065;
    const y = lat - 0.006;
    const z = Math.sqrt(x * x + y * y) - 0.00002 * Math.sin(y * X_PI);
    const theta = Math.atan2(y, x) - 0.000003 * Math.cos(x * X_PI);
    return gcj02ToWgs84(z * Math.sin(theta), z * Math.cos(theta));
  }

  function normalizeToWgs84(lat, lon, system) {
    const la = Number(lat);
    const lo = Number(lon);
    if (!Number.isFinite(la) || la < -90 || la > 90 || !Number.isFinite(lo) || lo < -180 || lo > 180) {
      throw new Error("Tọa độ không hợp lệ.");
    }
    if (system === "gcj02") return gcj02ToWgs84(la, lo);
    if (system === "bd09") return bd09ToWgs84(la, lo);
    return { lat: la, lon: lo };
  }

  // ---------- App State ----------
  const state = {
    selectedLat: 21.028511,
    selectedLon: 105.804817,
    selectedLabel: "",
    activeTileKey: "google",
    activeTileLayer: null,
    editorTileLayer: null,
    targetMarker: null,
    liveMarker: null,
    mainRouteLine: null,
    routePaused: false,
    favorites: [],
    history: [],
    routes: [],
    favSortAsc: false,
    routeSortAsc: false,
    editingRouteId: null,
    editorPoints: [],
    editorMarkers: [],
    editorLine: null,
    adv: {
      execution_style: "point_to_point",
      loop: false,
      loop_mode: "continuous",
      stop_after_arrival_sec: 0,
      speed_mode: "constant",
      speed_kmh: 19.0,
    },
    currentLive: null,
  };

  // ---------- Tile Layers & Maps ----------
  const TILE_LAYERS = {
    google: {
      url: "https://mt{s}.google.com/vt/lyrs=m&hl=vi&x={x}&y={y}&z={z}",
      attr: "&copy; Google Maps",
      subdomains: ["0", "1", "2", "3"],
    },
    sat: {
      url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      attr: "&copy; Esri World Imagery",
    },
    google_sat: {
      url: "https://mt{s}.google.com/vt/lyrs=y&hl=vi&x={x}&y={y}&z={z}",
      attr: "&copy; Google Hybrid",
      subdomains: ["0", "1", "2", "3"],
    },
    carto: {
      url: "https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png",
      attr: "&copy; CARTO",
      subdomains: "abcd",
    },
  };

  const FALLBACK_CHAIN = ["google", "carto", "sat"];

  const map = L.map("map", { zoomControl: false }).setView([state.selectedLat, state.selectedLon], 15);
  const editorMap = L.map("editorMap", { zoomControl: false }).setView([state.selectedLat, state.selectedLon], 15);

  function buildTileLayer(key) {
    const cfg = TILE_LAYERS[key] || TILE_LAYERS.google;
    const opts = { maxZoom: 20, attribution: cfg.attr };
    if (cfg.subdomains) opts.subdomains = cfg.subdomains;
    return L.tileLayer(cfg.url, opts);
  }

  function setMapTileLayer(key, isFallback = false) {
    const chosenKey = TILE_LAYERS[key] ? key : "google";
    state.activeTileKey = chosenKey;
    if (state.activeTileLayer) map.removeLayer(state.activeTileLayer);

    const layer = buildTileLayer(chosenKey);
    let loadedCount = 0;
    let errCount = 0;
    let switched = false;
    layer.on("tileload", () => { loadedCount += 1; });
    layer.on("tileerror", () => {
      errCount += 1;
      if (!switched && loadedCount === 0 && errCount >= 4) {
        switched = true;
        const nextIdx = FALLBACK_CHAIN.indexOf(chosenKey) + 1;
        const nextKey = FALLBACK_CHAIN[nextIdx] || "carto";
        if (nextKey && nextKey !== chosenKey) {
          setMapTileLayer(nextKey, true);
          if (!isFallback) showToast(`Nguồn bản đồ ${chosenKey} lỗi, chuyển sang ${nextKey}.`);
        }
      }
    });
    state.activeTileLayer = layer.addTo(map);

    if (state.editorTileLayer) editorMap.removeLayer(state.editorTileLayer);
    state.editorTileLayer = buildTileLayer(chosenKey).addTo(editorMap);

    document.querySelectorAll("#mapStyleSegment .seg-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.layer === chosenKey);
    });
  }

  setMapTileLayer("google");

  state.targetMarker = L.marker([state.selectedLat, state.selectedLon], { draggable: true }).addTo(map);
  state.liveMarker = L.circleMarker([state.selectedLat, state.selectedLon], {
    radius: 8,
    color: "#00b8a9",
    fillColor: "#00b8a9",
    fillOpacity: 0.7,
    weight: 2,
  });
  state.mainRouteLine = L.polyline([], { color: "#007aff", weight: 4, opacity: 0.85 }).addTo(map);
  state.editorLine = L.polyline([], { color: "#007aff", weight: 4 }).addTo(editorMap);

  function showToast(msg, isError = false) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.toggle("error", isError);
    el.classList.remove("hidden");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => el.classList.add("hidden"), 3400);
  }

  function updateSelectedCard() {
    const coordStr = `${state.selectedLat.toFixed(6)}, ${state.selectedLon.toFixed(6)}`;
    $("selectedTitle").textContent = state.selectedLabel || coordStr;
    $("selectedCoords").textContent = coordStr;
    $("latInput").value = state.selectedLat.toFixed(6);
    $("lonInput").value = state.selectedLon.toFixed(6);
  }

  function setTarget(lat, lon, pan = false, label = "") {
    state.selectedLat = Number(lat);
    state.selectedLon = Number(lon);
    if (label) state.selectedLabel = label;
    else state.selectedLabel = "";
    state.targetMarker.setLatLng([state.selectedLat, state.selectedLon]);
    if (pan) map.panTo([state.selectedLat, state.selectedLon]);
    updateSelectedCard();
  }

  updateSelectedCard();

  state.targetMarker.on("dragend", () => {
    const pos = state.targetMarker.getLatLng();
    setTarget(pos.lat, pos.lng, false, "");
  });

  map.on("click", (e) => {
    setTarget(e.latlng.lat, e.latlng.lng, false, "");
  });

  // ---------- Coordinate Parsing ----------
  function parseDirectCoordsOrMapsUrl(text) {
    const s = String(text || "").trim();
    const pairMatch = s.match(/^(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/);
    if (pairMatch) {
      const lat = Number(pairMatch[1]);
      const lon = Number(pairMatch[2]);
      if (lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) return { lat, lon };
    }
    const gmapsAt = s.match(/@(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/);
    if (gmapsAt) return { lat: Number(gmapsAt[1]), lon: Number(gmapsAt[2]) };
    const gmaps3d4d = s.match(/!3d(-?\d{1,2}\.\d+)!4d(-?\d{1,3}\.\d+)/);
    if (gmaps3d4d) return { lat: Number(gmaps3d4d[1]), lon: Number(gmaps3d4d[2]) };
    const qMatch = s.match(/[?&](?:q|ll)=(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/);
    if (qMatch) return { lat: Number(qMatch[1]), lon: Number(qMatch[2]) };
    return null;
  }

  function parseMultipleCoords(text) {
    const lines = String(text || "").split(/[\r\n;]+/).map((x) => x.trim()).filter(Boolean);
    const out = [];
    for (const line of lines) {
      const pt = parseDirectCoordsOrMapsUrl(line);
      if (pt) out.push(pt);
    }
    return out;
  }

  // ---------- Popovers & Sheets Management ----------
  const POPOVER_MAP = [
    { card: "favoritesCard", btn: "openFavsBtn" },
    { card: "historyCard", btn: "openHistoryBtn" },
    { card: "routesCard", btn: "openRoutesBtn" },
  ];

  function closeAllPopovers() {
    POPOVER_MAP.forEach(({ card, btn }) => {
      $(card).classList.add("hidden");
      $(btn).classList.remove("active-fab");
    });
  }

  function togglePopover(cardId, btnId) {
    const cardEl = $(cardId);
    const willOpen = cardEl.classList.contains("hidden");
    closeAllPopovers();
    $("joystickPopover").classList.add("hidden");
    if (willOpen) {
      cardEl.classList.remove("hidden");
      $(btnId).classList.add("active-fab");
    }
  }

  $("openFavsBtn").onclick = () => togglePopover("favoritesCard", "openFavsBtn");
  $("openHistoryBtn").onclick = () => togglePopover("historyCard", "openHistoryBtn");
  $("openRoutesBtn").onclick = () => togglePopover("routesCard", "openRoutesBtn");
  $("closeFavsBtn").onclick = closeAllPopovers;
  $("closeHistoryBtn").onclick = closeAllPopovers;
  $("closeRoutesBtn").onclick = closeAllPopovers;

  $("toggleJoystickBtn").onclick = () => {
    closeAllPopovers();
    $("joystickPopover").classList.toggle("hidden");
  };

  function openQuickSettings() {
    closeAllPopovers();
    $("joystickPopover").classList.add("hidden");
    $("quickSettingsSheet").classList.remove("hidden");
  }

  $("openQuickSettingsBtn").onclick = openQuickSettings;
  $("coordTapArea").onclick = openQuickSettings;
  $("pinBadgeTap").onclick = openQuickSettings;
  $("simModePill").onclick = openQuickSettings;
  $("closeQuickSettingsBtn").onclick = () => $("quickSettingsSheet").classList.add("hidden");

  $("statusPill").onclick = () => {
    togglePopover("routesCard", "openRoutesBtn");
  };

  // ---------- Render Status ----------
  function renderStatus(s) {
    if (!s) return;
    const isActive = Boolean(s.active);
    const r = s.route || {};
    const routeActive = Boolean(r.active);

    const dot = $("statusDot");
    dot.classList.remove("simulating", "running");

    if (routeActive) {
      dot.classList.add("running");
      $("statusText").textContent = r.paused ? "Đang tạm dừng" : "Đang chạy tuyến";
      $("simModeText").textContent = "Đang chạy lộ trình";
    } else if (isActive) {
      dot.classList.add("simulating");
      $("statusText").textContent = "Đang giả lập";
      $("simModeText").textContent = "Vị trí giả lập";
    } else {
      $("statusText").textContent = "Sẵn sàng";
      $("simModeText").textContent = "Vị trí giả lập";
    }

    if (s.current) {
      const { lat, lon } = s.current;
      state.currentLive = { lat, lon };
      if (!map.hasLayer(state.liveMarker)) state.liveMarker.addTo(map);
      state.liveMarker.setLatLng([lat, lon]);
    } else {
      state.currentLive = null;
      if (map.hasLayer(state.liveMarker)) map.removeLayer(state.liveMarker);
    }

    const activePanel = $("activeRoutePanel");
    if (routeActive) {
      activePanel.classList.remove("hidden");
      state.routePaused = Boolean(r.paused);
      $("activeRouteName").textContent = r.name || "Lộ trình đang chạy";
      $("activeRouteBadge").textContent = state.routePaused ? "Tạm dừng" : "Đang chạy";
      const pct = Math.max(0, Math.min(100, Math.round((Number(r.progress) || 0) * 100)));
      $("activeRouteProgressBar").style.width = `${pct}%`;
      $("activeRouteWaypointText").textContent = `Điểm ${r.waypoint_index || 1} / ${r.total || 2}`;
      const kmh = Number(r.speed_kmh || (Number(r.speed_mps || 0) * 3.6)).toFixed(1);
      $("activeRouteSpeedText").textContent = `${kmh} km/h`;
      $("pauseRouteBtn").textContent = state.routePaused ? "▶ Tiếp tục" : "❚❚ Tạm dừng";
    } else {
      state.routePaused = false;
      activePanel.classList.add("hidden");
    }
  }

  async function refreshStatus() {
    try {
      const s = await nativeCall("status");
      renderStatus(s);
    } catch (_) {}
  }

  // ---------- Load & Render Saved Data ----------
  async function loadAllData() {
    try {
      const [favData, histData, routeData] = await Promise.all([
        nativeCall("listFavorites"),
        nativeCall("listHistory", { limit: 60 }),
        nativeCall("listRoutes"),
      ]);
      state.favorites = favData.favorites || [];
      state.history = histData.history || [];
      state.routes = routeData.routes || [];
      renderFavorites();
      renderHistory();
      renderRoutes();
    } catch (_) {}
  }

  function renderFavorites() {
    const q = ($("favSearchInput").value || "").trim().toLowerCase();
    let items = [...state.favorites];
    if (state.favSortAsc) items.reverse();
    if (q) {
      items = items.filter((f) =>
        `${f.name} ${f.note || ""} ${f.lat} ${f.lon}`.toLowerCase().includes(q)
      );
    }
    $("favCountBadge").textContent = `${state.favorites.length} / 200`;
    const ul = $("favoritesList");
    ul.innerHTML = "";
    if (!items.length) {
      const empty = document.createElement("li");
      empty.innerHTML = `<div class="list-item-body"><span class="list-item-sub">Chưa có điểm yêu thích nào.</span></div>`;
      ul.appendChild(empty);
      return;
    }

    items.forEach((f) => {
      const li = document.createElement("li");
      const icon = document.createElement("span");
      icon.className = "list-item-icon fav";
      icon.textContent = "★";

      const body = document.createElement("div");
      body.className = "list-item-body";
      const title = document.createElement("span");
      title.className = "list-item-title";
      title.textContent = f.name;
      const sub = document.createElement("span");
      sub.className = "list-item-sub";
      sub.textContent = `${Number(f.lat).toFixed(5)}, ${Number(f.lon).toFixed(5)}`;
      body.append(title, sub);
      if (f.note) {
        const noteEl = document.createElement("span");
        noteEl.className = "list-item-note";
        noteEl.textContent = f.note;
        body.appendChild(noteEl);
      }

      li.onclick = () => {
        setTarget(f.lat, f.lon, true, f.name);
        teleport(f.lat, f.lon, "wgs84", f.name, f.note || "");
        closeAllPopovers();
      };

      const more = document.createElement("button");
      more.className = "more-circle-btn";
      more.textContent = "•••";
      more.onclick = async (ev) => {
        ev.stopPropagation();
        const edited = prompt(`Sửa tên điểm (để trống = xóa "${f.name}"):`, f.name);
        if (edited === null) return;
        const clean = edited.trim();
        if (!clean) {
          if (confirm(`Xóa "${f.name}" khỏi Yêu thích?`)) {
            await nativeCall("deleteFavorite", { id: f.id });
            loadAllData();
          }
          return;
        }
        const nextNote = prompt("Ghi chú địa điểm:", f.note || "");
        await nativeCall("updateFavorite", {
          id: f.id,
          name: clean,
          note: nextNote === null ? (f.note || "") : nextNote,
        });
        loadAllData();
        showToast("Đã cập nhật Yêu thích.");
      };

      li.append(icon, body, more);
      ul.appendChild(li);
    });
  }

  function renderHistory() {
    const q = ($("histSearchInput").value || "").trim().toLowerCase();
    let items = [...state.history];
    if (q) {
      items = items.filter((h) =>
        `${h.label || ""} ${h.note || ""} ${h.lat} ${h.lon}`.toLowerCase().includes(q)
      );
    }
    $("histCountBadge").textContent = `${state.history.length} / 200`;
    const ul = $("historyList");
    ul.innerHTML = "";
    if (!items.length) {
      const empty = document.createElement("li");
      empty.innerHTML = `<div class="list-item-body"><span class="list-item-sub">Chưa có lịch sử vị trí.</span></div>`;
      ul.appendChild(empty);
      return;
    }

    items.forEach((h) => {
      const li = document.createElement("li");
      const icon = document.createElement("span");
      icon.className = "list-item-icon hist";
      icon.textContent = "◷";

      const body = document.createElement("div");
      body.className = "list-item-body";
      const title = document.createElement("span");
      title.className = "list-item-title";
      title.textContent = h.label || `${Number(h.lat).toFixed(5)}, ${Number(h.lon).toFixed(5)}`;
      const sub = document.createElement("span");
      sub.className = "list-item-sub";
      sub.textContent = `${Number(h.lat).toFixed(6)}, ${Number(h.lon).toFixed(6)}`;
      body.append(title, sub);
      if (h.note) {
        const noteEl = document.createElement("span");
        noteEl.className = "list-item-note";
        noteEl.textContent = `Ghi chú: ${h.note}`;
        body.appendChild(noteEl);
      }

      li.onclick = () => {
        setTarget(h.lat, h.lon, true, h.label || "");
        teleport(h.lat, h.lon, "wgs84", h.label || "", h.note || "");
        closeAllPopovers();
      };

      const actions = document.createElement("div");
      actions.className = "list-item-actions";

      const noteBtn = document.createElement("button");
      noteBtn.className = "mini-pill-btn";
      noteBtn.textContent = h.note ? "Sửa" : "Ghi chú";
      noteBtn.onclick = async (ev) => {
        ev.stopPropagation();
        const newNote = prompt("Ghi chú địa điểm:", h.note || "");
        if (newNote === null) return;
        await nativeCall("updateHistoryNote", { id: h.id, note: newNote });
        loadAllData();
        showToast("Đã cập nhật ghi chú lịch sử.");
      };

      const delBtn = document.createElement("button");
      delBtn.className = "mini-pill-btn danger";
      delBtn.textContent = "✕";
      delBtn.onclick = async (ev) => {
        ev.stopPropagation();
        await nativeCall("deleteHistory", { id: h.id });
        loadAllData();
      };

      actions.append(noteBtn, delBtn);
      li.append(icon, body, actions);
      ul.appendChild(li);
    });
  }

  function renderRoutes() {
    let items = [...state.routes];
    if (state.routeSortAsc) items.reverse();
    $("routeCountBadge").textContent = `${state.routes.length} / 50`;
    const ul = $("routesList");
    ul.innerHTML = "";
    if (!items.length) {
      const empty = document.createElement("li");
      empty.innerHTML = `<div class="list-item-body"><span class="list-item-sub">Chưa có lộ trình. Bấm "+ Tạo lộ trình" để tạo.</span></div>`;
      ul.appendChild(empty);
      return;
    }

    items.forEach((rt) => {
      const li = document.createElement("li");
      const icon = document.createElement("span");
      icon.className = "list-item-icon route";
      icon.textContent = "〰";

      const body = document.createElement("div");
      body.className = "list-item-body";
      const title = document.createElement("span");
      title.className = "list-item-title";
      title.textContent = rt.name;
      const sub = document.createElement("span");
      sub.className = "list-item-sub";
      const ptsCount = (rt.points || []).length;
      const kmh = Number(rt.speed_kmh || 19.0).toFixed(1);
      sub.textContent = `${ptsCount} điểm · ${kmh} km/h${rt.loop ? " · Lặp" : ""}`;
      body.append(title, sub);

      li.onclick = () => runSavedRoute(rt);

      const actions = document.createElement("div");
      actions.className = "list-item-actions";

      const editBtn = document.createElement("button");
      editBtn.className = "more-circle-btn";
      editBtn.textContent = "•••";
      editBtn.onclick = (ev) => {
        ev.stopPropagation();
        openRouteEditor(rt);
      };

      const delBtn = document.createElement("button");
      delBtn.className = "mini-pill-btn danger";
      delBtn.textContent = "✕";
      delBtn.onclick = async (ev) => {
        ev.stopPropagation();
        if (!confirm(`Xóa lộ trình "${rt.name}"?`)) return;
        await nativeCall("deleteRoute", { id: rt.id });
        loadAllData();
      };

      actions.append(editBtn, delBtn);
      li.append(icon, body, actions);
      ul.appendChild(li);
    });
  }

  async function runSavedRoute(rt) {
    const pts = rt.points || [];
    if (pts.length < 2) {
      showToast("Lộ trình cần ít nhất 2 điểm.", true);
      return;
    }
    try {
      state.mainRouteLine.setLatLngs(pts.map((p) => [p.lat, p.lon]));
      map.panTo([pts[0].lat, pts[0].lon]);
      const speedKmh = Number(rt.speed_kmh || 19.0);
      const s = await nativeCall("startRoute", {
        points: pts,
        speed_mps: speedKmh / 3.6,
        loop: Boolean(rt.loop),
        drift_meters: Number($("driftSlider").value),
        name: rt.name || "Lộ trình",
        execution_style: rt.execution_style || "point_to_point",
        loop_mode: rt.loop_mode || "continuous",
        stop_after_arrival_sec: Number(rt.stop_after_arrival_sec || 0),
        speed_mode: rt.speed_mode || "constant",
      });
      renderStatus(s);
      showToast(`Đang chạy: ${rt.name}`);
    } catch (err) {
      showToast(err.message, true);
    }
  }

  // ---------- Teleport / Nudge / Reset ----------
  async function teleport(lat, lon, coordSystem, label = "", note = null) {
    const finalNote = note !== null ? note : ($("locationNoteInput").value || "");
    try {
      const pt = normalizeToWgs84(lat, lon, coordSystem);
      const s = await nativeCall("setLocation", {
        lat: pt.lat,
        lon: pt.lon,
        drift_meters: Number($("driftSlider").value),
        drift_interval_s: 2.0,
        label: label || state.selectedLabel || "",
        note: finalNote,
      });
      setTarget(pt.lat, pt.lon, false, label || state.selectedLabel);
      renderStatus(s);
      loadAllData();
      showToast("Đã đặt vị trí giả lập.");
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function nudge(dxSign, dySign) {
    const step = Number($("stepMeters").value);
    try {
      const s = await nativeCall("nudge", { dx_meters: dxSign * step, dy_meters: dySign * step });
      renderStatus(s);
      if (s.current) setTarget(s.current.lat, s.current.lon, false, "");
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function resetRealGps() {
    try {
      const s = await nativeCall("clearLocation");
      renderStatus(s);
      showToast("Đã khôi phục GPS thật.");
    } catch (err) {
      showToast(err.message, true);
    }
  }

  $("setLocationBtn").onclick = () => {
    teleport(state.selectedLat, state.selectedLon, $("coordSystem").value, state.selectedLabel);
  };

  $("clearGpsBtn").onclick = resetRealGps;

  $("recenterBtn").onclick = () => {
    const pt = state.currentLive || { lat: state.selectedLat, lon: state.selectedLon };
    map.setView([pt.lat, pt.lon], Math.max(map.getZoom(), 15), { animate: true });
  };

  $("toggleFavBtn").onclick = async () => {
    const defaultName = state.selectedLabel || `Điểm ${state.selectedLat.toFixed(4)}, ${state.selectedLon.toFixed(4)}`;
    const name = prompt("Tên địa điểm yêu thích:", defaultName);
    if (!name || !name.trim()) return;
    try {
      const pt = normalizeToWgs84(state.selectedLat, state.selectedLon, $("coordSystem").value);
      await nativeCall("addFavorite", {
        name: name.trim(),
        lat: pt.lat,
        lon: pt.lon,
        note: $("locationNoteInput").value || "",
      });
      loadAllData();
      showToast("Đã lưu vào Yêu thích.");
    } catch (err) {
      showToast(err.message, true);
    }
  };

  document.querySelectorAll(".dir").forEach((btn) => {
    btn.onclick = () => nudge(Number(btn.dataset.dx), Number(btn.dataset.dy));
  });

  // ---------- Search Bar ----------
  let searchDebounce = null;
  async function performSearch(q) {
    const clean = (q || "").trim();
    if (clean.length < 2) {
      $("searchResults").classList.add("hidden");
      return;
    }
    const direct = parseDirectCoordsOrMapsUrl(clean);
    if (direct) {
      $("coordSystem").value = "wgs84";
      $("searchResults").classList.add("hidden");
      setTarget(direct.lat, direct.lon, true, "");
      showToast(`Đã chọn ${direct.lat.toFixed(6)}, ${direct.lon.toFixed(6)}`);
      return;
    }
    try {
      const resp = await fetch(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(clean)}&format=jsonv2&limit=6`);
      const items = await resp.json();
      const ul = $("searchResults");
      ul.innerHTML = "";
      if (!items || !items.length) {
        ul.classList.add("hidden");
        return;
      }
      ul.classList.remove("hidden");
      items.forEach((item) => {
        if (!item.lat || !item.lon) return;
        const li = document.createElement("li");
        li.textContent = item.display_name || `${item.lat}, ${item.lon}`;
        li.onclick = () => {
          $("coordSystem").value = "wgs84";
          const shortName = (item.display_name || "").split(",")[0].trim();
          setTarget(Number(item.lat), Number(item.lon), true, shortName);
          ul.classList.add("hidden");
        };
        ul.appendChild(li);
      });
    } catch (err) {
      showToast(`Lỗi tìm kiếm: ${err.message}`, true);
    }
  }

  $("searchInput").addEventListener("input", () => {
    const val = $("searchInput").value;
    $("clearSearchBtn").classList.toggle("hidden", !val);
    clearTimeout(searchDebounce);
    if (val.trim().length >= 3 && !parseDirectCoordsOrMapsUrl(val)) {
      searchDebounce = setTimeout(() => performSearch(val), 500);
    } else if (!val.trim()) {
      $("searchResults").classList.add("hidden");
    }
  });

  $("searchInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      clearTimeout(searchDebounce);
      performSearch($("searchInput").value);
    }
  });

  $("clearSearchBtn").onclick = () => {
    $("searchInput").value = "";
    $("clearSearchBtn").classList.add("hidden");
    $("searchResults").classList.add("hidden");
  };

  // ---------- Quick Settings Sheet ----------
  document.querySelectorAll("#mapStyleSegment .seg-btn").forEach((btn) => {
    btn.onclick = () => setMapTileLayer(btn.dataset.layer);
  });

  $("driftSlider").oninput = () => {
    $("driftVal").textContent = $("driftSlider").value;
  };

  $("applyQuickSettingsBtn").onclick = () => {
    const lat = Number($("latInput").value);
    const lon = Number($("lonInput").value);
    $("quickSettingsSheet").classList.add("hidden");
    teleport(lat, lon, $("coordSystem").value, state.selectedLabel);
  };

  // ---------- Route Playback Controls ----------
  $("pauseRouteBtn").onclick = async () => {
    try {
      const s = await nativeCall("pauseRoute", { paused: !state.routePaused });
      renderStatus(s);
    } catch (err) {
      showToast(err.message, true);
    }
  };

  $("stopRouteBtn").onclick = async () => {
    try {
      const s = await nativeCall("stopRoute");
      renderStatus(s);
    } catch (err) {
      showToast(err.message, true);
    }
  };

  // ---------- Route Editor & Advanced Settings ----------
  function renderEditorMap() {
    state.editorMarkers.forEach((m) => editorMap.removeLayer(m));
    state.editorMarkers = state.editorPoints.map((pt, idx) => {
      const icon = L.divIcon({
        className: "",
        html: `<div class="wp-badge ${idx % 2 === 1 ? "even" : ""}">${idx + 1}</div>`,
        iconSize: [24, 24],
        iconAnchor: [12, 12],
      });
      return L.marker([pt.lat, pt.lon], { icon }).addTo(editorMap);
    });
    state.editorLine.setLatLngs(state.editorPoints.map((p) => [p.lat, p.lon]));
    $("editorWpCount").textContent = String(state.editorPoints.length);
  }

  function syncAdvSettingsUI() {
    document.querySelectorAll("#execStyleSegment .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.style === state.adv.execution_style);
    });
    $("advLoopCheck").checked = Boolean(state.adv.loop);
    document.querySelectorAll("#loopModeSegment .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.loopmode === state.adv.loop_mode);
    });
    $("advDwellInput").value = String(state.adv.stop_after_arrival_sec || 0);
    document.querySelectorAll("#speedModeSegment .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.speedmode === state.adv.speed_mode);
    });
    $("advSpeedDisplay").textContent = `${Number(state.adv.speed_kmh).toFixed(1)} km/h`;

    const styleTxt = state.adv.execution_style === "orbit_each_point" ? "Xoay quanh điểm" : "Điểm tới điểm";
    const loopTxt = state.adv.loop ? (state.adv.loop_mode === "jump" ? "Lặp (nhảy)" : "Lặp liên tục") : "Không lặp";
    $("editorAdvSummary").textContent = `${styleTxt} · ${Number(state.adv.speed_kmh).toFixed(1)} km/h · ${loopTxt}`;
  }

  function openRouteEditor(existingRoute = null) {
    closeAllPopovers();
    if (existingRoute) {
      state.editingRouteId = existingRoute.id;
      $("routeEditorTitle").textContent = "Sửa lộ trình";
      $("editorRouteNameInput").value = existingRoute.name || "Lộ trình";
      state.editorPoints = (existingRoute.points || []).map((p) => ({ lat: p.lat, lon: p.lon }));
      state.adv = {
        execution_style: existingRoute.execution_style || "point_to_point",
        loop: Boolean(existingRoute.loop),
        loop_mode: existingRoute.loop_mode || "continuous",
        stop_after_arrival_sec: Number(existingRoute.stop_after_arrival_sec || 0),
        speed_mode: existingRoute.speed_mode || "constant",
        speed_kmh: Number(existingRoute.speed_kmh || 19.0),
      };
    } else {
      state.editingRouteId = null;
      $("routeEditorTitle").textContent = "Tạo lộ trình mới";
      $("editorRouteNameInput").value = `Lộ trình ${state.routes.length + 1}`;
      state.editorPoints = [];
      state.adv = {
        execution_style: "point_to_point",
        loop: false,
        loop_mode: "continuous",
        stop_after_arrival_sec: 0,
        speed_mode: "constant",
        speed_kmh: 19.0,
      };
    }

    syncAdvSettingsUI();
    $("routeEditorSheet").classList.remove("hidden");
    const center = state.editorPoints[0] || { lat: state.selectedLat, lon: state.selectedLon };
    setTimeout(() => {
      editorMap.invalidateSize();
      editorMap.setView([center.lat, center.lon], 15);
      renderEditorMap();
    }, 60);
  }

  editorMap.on("click", (e) => {
    state.editorPoints.push({ lat: e.latlng.lat, lon: e.latlng.lng });
    renderEditorMap();
  });

  $("createRouteBtn").onclick = () => openRouteEditor(null);
  $("cancelRouteEditorBtn").onclick = () => $("routeEditorSheet").classList.add("hidden");
  $("clearEditorWaypointsBtn").onclick = () => {
    state.editorPoints = [];
    renderEditorMap();
  };

  $("pasteCoordsBtn").onclick = async () => {
    try {
      const res = await nativeCall("readClipboard");
      const pts = parseMultipleCoords(res.text || "");
      if (!pts.length) {
        const manual = prompt("Dán tọa độ (vd: 21.0285, 105.8048 hoặc mỗi dòng 1 tọa độ):");
        if (!manual) return;
        const parsedManual = parseMultipleCoords(manual);
        if (!parsedManual.length) {
          showToast("Không nhận diện được tọa độ hợp lệ.", true);
          return;
        }
        state.editorPoints.push(...parsedManual);
      } else {
        state.editorPoints.push(...pts);
      }
      renderEditorMap();
      const last = state.editorPoints[state.editorPoints.length - 1];
      if (last) editorMap.panTo([last.lat, last.lon]);
      showToast(`Đã thêm ${state.editorPoints.length} điểm.`);
    } catch (err) {
      showToast(err.message, true);
    }
  };

  $("editorSearchInput").addEventListener("keydown", async (e) => {
    if (e.key !== "Enter") return;
    const q = $("editorSearchInput").value.trim();
    if (!q) return;
    const direct = parseDirectCoordsOrMapsUrl(q);
    if (direct) {
      state.editorPoints.push(direct);
      renderEditorMap();
      editorMap.panTo([direct.lat, direct.lon]);
      $("editorSearchInput").value = "";
      return;
    }
    try {
      const resp = await fetch(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=jsonv2&limit=1`);
      const items = await resp.json();
      if (items && items[0]) {
        const pt = { lat: Number(items[0].lat), lon: Number(items[0].lon) };
        state.editorPoints.push(pt);
        renderEditorMap();
        editorMap.panTo([pt.lat, pt.lon]);
        $("editorSearchInput").value = "";
      } else {
        showToast("Không tìm thấy địa điểm.", true);
      }
    } catch (err) {
      showToast(`Lỗi tìm kiếm: ${err.message}`, true);
    }
  });

  $("editorSnapOsrmBtn").onclick = async () => {
    if (state.editorPoints.length < 2) {
      showToast("Chấm ít nhất 2 điểm để bám đường.", true);
      return;
    }
    const kmh = Number(state.adv.speed_kmh || 19.0);
    const profile = kmh >= 25 ? "driving" : kmh >= 10 ? "bike" : "foot";
    try {
      const snapped = [];
      for (let i = 0; i < state.editorPoints.length - 1; i += 1) {
        const a = state.editorPoints[i];
        const b = state.editorPoints[i + 1];
        const resp = await fetch(
          `https://router.project-osrm.org/route/v1/${profile}/${a.lon},${a.lat};${b.lon},${b.lat}?overview=full&geometries=geojson`
        );
        const data = await resp.json();
        const coords = data.routes?.[0]?.geometry?.coordinates || [];
        coords.forEach((pt, idx) => {
          if (i > 0 && idx === 0) return;
          snapped.push({ lat: Number(pt[1]), lon: Number(pt[0]) });
        });
      }
      if (snapped.length >= 2) {
        state.editorPoints = snapped;
        renderEditorMap();
        showToast(`Đã bám đường (${snapped.length} điểm).`);
      }
    } catch (err) {
      showToast(`Lỗi OSRM: ${err.message}`, true);
    }
  };

  $("saveRouteBtn").onclick = async () => {
    if (state.editorPoints.length < 2) {
      showToast("Cần ít nhất 2 điểm để lưu lộ trình.", true);
      return;
    }
    try {
      const payload = {
        name: $("editorRouteNameInput").value.trim() || "Lộ trình mới",
        points: state.editorPoints,
        execution_style: state.adv.execution_style,
        loop: Boolean(state.adv.loop),
        loop_mode: state.adv.loop_mode,
        stop_after_arrival_sec: Number(state.adv.stop_after_arrival_sec || 0),
        speed_mode: state.adv.speed_mode,
        speed_kmh: Number(state.adv.speed_kmh || 19.0),
      };
      if (state.editingRouteId !== null) payload.id = state.editingRouteId;
      const res = await nativeCall("saveRoute", payload);
      $("routeEditorSheet").classList.add("hidden");
      await loadAllData();
      if (res.route) {
        await runSavedRoute(res.route);
      }
      togglePopover("routesCard", "openRoutesBtn");
    } catch (err) {
      showToast(err.message, true);
    }
  };

  // Advanced Settings events
  $("openAdvSettingsBtn").onclick = () => {
    syncAdvSettingsUI();
    $("advancedSettingsSheet").classList.remove("hidden");
  };

  $("doneAdvSettingsBtn").onclick = () => {
    state.adv.stop_after_arrival_sec = Math.max(0, Number($("advDwellInput").value) || 0);
    syncAdvSettingsUI();
    $("advancedSettingsSheet").classList.add("hidden");
  };

  document.querySelectorAll("#execStyleSegment .seg-btn").forEach((b) => {
    b.onclick = () => {
      state.adv.execution_style = b.dataset.style;
      syncAdvSettingsUI();
    };
  });

  $("advLoopCheck").onchange = () => {
    state.adv.loop = $("advLoopCheck").checked;
    syncAdvSettingsUI();
  };

  document.querySelectorAll("#loopModeSegment .seg-btn").forEach((b) => {
    b.onclick = () => {
      state.adv.loop_mode = b.dataset.loopmode;
      syncAdvSettingsUI();
    };
  });

  document.querySelectorAll("#speedModeSegment .seg-btn").forEach((b) => {
    b.onclick = () => {
      state.adv.speed_mode = b.dataset.speedmode;
      syncAdvSettingsUI();
    };
  });

  $("advSpeedPresetSelect").onchange = () => {
    const val = Number($("advSpeedPresetSelect").value);
    if (val > 0) {
      state.adv.speed_kmh = val;
      syncAdvSettingsUI();
    }
    $("advSpeedPresetSelect").value = "";
  };

  $("speedMinusBtn").onclick = () => {
    state.adv.speed_kmh = Math.max(1.0, Number((state.adv.speed_kmh - 1.0).toFixed(1)));
    syncAdvSettingsUI();
  };

  $("speedPlusBtn").onclick = () => {
    state.adv.speed_kmh = Math.min(200.0, Number((state.adv.speed_kmh + 1.0).toFixed(1)));
    syncAdvSettingsUI();
  };

  // ---------- Filter / Sort / Import / Export ----------
  $("favSearchInput").addEventListener("input", renderFavorites);
  $("histSearchInput").addEventListener("input", renderHistory);

  $("sortFavsBtn").onclick = () => {
    state.favSortAsc = !state.favSortAsc;
    renderFavorites();
  };

  $("sortRoutesBtn").onclick = () => {
    state.routeSortAsc = !state.routeSortAsc;
    renderRoutes();
  };

  $("exportFavsBtn").onclick = async () => {
    await nativeCall("copyToClipboard", { text: JSON.stringify(state.favorites, null, 2) });
    showToast("Đã chép JSON Yêu thích vào Clipboard.");
  };

  $("importFavsBtn").onclick = async () => {
    const raw = prompt("Dán JSON danh sách Yêu thích ([{name, lat, lon, note}]):");
    if (!raw) return;
    try {
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) throw new Error("JSON phải là mảng.");
      for (const item of arr) {
        if (item.name && Number.isFinite(Number(item.lat)) && Number.isFinite(Number(item.lon))) {
          await nativeCall("addFavorite", {
            name: String(item.name),
            lat: Number(item.lat),
            lon: Number(item.lon),
            note: String(item.note || ""),
          });
        }
      }
      loadAllData();
      showToast("Đã nhập Yêu thích.");
    } catch (err) {
      showToast(`Lỗi JSON: ${err.message}`, true);
    }
  };

  $("exportRoutesBtn").onclick = async () => {
    await nativeCall("copyToClipboard", { text: JSON.stringify(state.routes, null, 2) });
    showToast("Đã chép JSON Lộ trình vào Clipboard.");
  };

  $("importGpxBtn").onclick = () => $("gpxFileInput").click();
  $("importRoutesBtn").onclick = () => $("gpxFileInput").click();

  $("gpxFileInput").onchange = async () => {
    const file = $("gpxFileInput").files?.[0];
    $("gpxFileInput").value = "";
    if (!file) return;
    try {
      const text = await file.text();
      if (file.name.toLowerCase().endsWith(".json") || text.trim().startsWith("[")) {
        const arr = JSON.parse(text);
        if (!Array.isArray(arr)) throw new Error("JSON lộ trình không hợp lệ.");
        for (const rt of arr) {
          if (Array.isArray(rt.points) && rt.points.length >= 2) {
            await nativeCall("saveRoute", {
              name: rt.name || file.name,
              points: rt.points,
              execution_style: rt.execution_style || "point_to_point",
              loop: Boolean(rt.loop),
              loop_mode: rt.loop_mode || "continuous",
              stop_after_arrival_sec: Number(rt.stop_after_arrival_sec || 0),
              speed_mode: rt.speed_mode || "constant",
              speed_kmh: Number(rt.speed_kmh || 19.0),
            });
          }
        }
        await loadAllData();
        showToast("Đã nhập lộ trình JSON.");
        return;
      }

      const doc = new DOMParser().parseFromString(text, "application/xml");
      const pts = [];
      for (const tag of ["trkpt", "rtept", "wpt"]) {
        const nodes = doc.getElementsByTagNameNS("*", tag);
        const list = nodes.length ? nodes : doc.getElementsByTagName(tag);
        if (list.length) {
          for (const el of list) {
            const la = Number(el.getAttribute("lat"));
            const lo = Number(el.getAttribute("lon"));
            if (Number.isFinite(la) && Number.isFinite(lo)) pts.push({ lat: la, lon: lo });
          }
          break;
        }
      }
      if (pts.length === 1) {
        await teleport(pts[0].lat, pts[0].lon, "wgs84", file.name);
        return;
      }
      if (pts.length < 2) throw new Error("File GPX không đủ tọa độ.");

      const saved = await nativeCall("saveRoute", {
        name: file.name.replace(/\.gpx$/i, ""),
        points: pts,
        execution_style: "point_to_point",
        loop: false,
        loop_mode: "continuous",
        stop_after_arrival_sec: 0,
        speed_mode: "constant",
        speed_kmh: 19.0,
      });
      await loadAllData();
      if (saved.route) await runSavedRoute(saved.route);
    } catch (err) {
      showToast(err.message, true);
    }
  };

  loadAllData();
  refreshStatus();
})();
