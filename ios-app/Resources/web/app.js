(() => {
  const $ = (id) => document.getElementById(id);

  // ---------- Native Swift WKWebView Bridge ----------
  let nextReqId = 1;
  const pending = new Map();

  window.__nativeResolve = (id, result, errMsg) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (errMsg) {
      entry.reject(new Error(errMsg));
    } else {
      entry.resolve(result);
    }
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

  // ---------- Leaflet Map & Tile Layers ----------
  const state = {
    drawMode: false,
    waypoints: [],
    routePaused: false,
    targetMarker: null,
    liveMarker: null,
    routeLine: null,
    waypointMarkers: [],
    activeTileLayer: null,
  };

  const TILE_LAYERS = {
    google: {
      url: "https://mt{s}.google.com/vt/lyrs=m&hl=vi&x={x}&y={y}&z={z}",
      attr: "&copy; Google Maps",
      subdomains: ["0", "1", "2", "3"],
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
    osm: {
      url: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
      attr: "&copy; OpenStreetMap",
      subdomains: "abc",
    },
    sat: {
      url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      attr: "&copy; Esri World Imagery",
    },
    dark: {
      url: "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png",
      attr: "&copy; CARTO",
      subdomains: "abcd",
    },
  };

  const FALLBACK_CHAIN = ["google", "carto", "sat", "dark"];
  const map = L.map("map").setView([21.028511, 105.804817], 14);

  function setTileLayer(key, isFallback = false) {
    const chosenKey = TILE_LAYERS[key] ? key : "google";
    const cfg = TILE_LAYERS[chosenKey];
    if (state.activeTileLayer) map.removeLayer(state.activeTileLayer);
    const opts = { maxZoom: 20, attribution: cfg.attr };
    if (cfg.subdomains) opts.subdomains = cfg.subdomains;

    const layer = L.tileLayer(cfg.url, opts);
    let loadedCount = 0;
    let errCount = 0;
    let switched = false;
    layer.on("tileload", () => { loadedCount += 1; });
    layer.on("tileerror", () => {
      errCount += 1;
      if (!switched && loadedCount === 0 && errCount >= 4) {
        switched = true;
        const nextIdx = FALLBACK_CHAIN.indexOf(chosenKey) + 1;
        const nextKey = FALLBACK_CHAIN[nextIdx] || (chosenKey === "osm" ? "google" : null);
        if (nextKey && nextKey !== chosenKey) {
          $("tileLayerSelect").value = nextKey;
          setTileLayer(nextKey, true);
          if (!isFallback) {
            showToast(`Nguồn bản đồ ${chosenKey} lỗi, tự chuyển sang ${nextKey}.`);
          }
        }
      }
    });
    state.activeTileLayer = layer.addTo(map);
  }
  setTileLayer("google");

  state.targetMarker = L.marker([21.028511, 105.804817], { draggable: true }).addTo(map);
  state.liveMarker = L.circleMarker([21.028511, 105.804817], {
    radius: 8,
    color: "#22c55e",
    fillColor: "#22c55e",
    fillOpacity: 0.55,
  });
  state.routeLine = L.polyline([], { color: "#3b82f6", weight: 4 }).addTo(map);

  function showToast(msg, isError = false) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.toggle("error", isError);
    el.classList.remove("hidden");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => el.classList.add("hidden"), 4000);
  }

  function setTarget(lat, lon, pan = false) {
    $("latInput").value = Number(lat).toFixed(6);
    $("lonInput").value = Number(lon).toFixed(6);
    state.targetMarker.setLatLng([lat, lon]);
    if (pan) map.panTo([lat, lon]);
  }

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

  state.targetMarker.on("dragend", () => {
    const pos = state.targetMarker.getLatLng();
    setTarget(pos.lat, pos.lng);
  });

  map.on("click", (e) => {
    if (state.drawMode) {
      state.waypoints.push({ lat: e.latlng.lat, lon: e.latlng.lng });
      renderWaypoints();
    } else {
      setTarget(e.latlng.lat, e.latlng.lng);
    }
  });

  function renderWaypoints() {
    state.waypointMarkers.forEach((m) => map.removeLayer(m));
    state.waypointMarkers = state.waypoints.map((pt, idx) =>
      L.circleMarker([pt.lat, pt.lon], {
        radius: 5,
        color: "#60a5fa",
        fillColor: "#3b82f6",
        fillOpacity: 0.9,
      })
        .bindTooltip(`#${idx + 1}`)
        .addTo(map)
    );
    state.routeLine.setLatLngs(state.waypoints.map((p) => [p.lat, p.lon]));
    $("wpCount").textContent = String(state.waypoints.length);
  }

  function renderStatus(s) {
    if (!s) return;
    const isActive = Boolean(s.active);
    $("statusDot").classList.toggle("online", isActive);
    $("engineBadge").textContent = isActive ? "Đang giả lập GPS" : "Sẵn sàng (LocSim)";

    if (s.current) {
      const { lat, lon } = s.current;
      $("currentPosBanner").textContent = `GPS giả lập: ${lat.toFixed(6)}, ${lon.toFixed(6)}`;
      if (!map.hasLayer(state.liveMarker)) state.liveMarker.addTo(map);
      state.liveMarker.setLatLng([lat, lon]);
    } else {
      $("currentPosBanner").textContent = "Chưa giả lập GPS";
      if (map.hasLayer(state.liveMarker)) map.removeLayer(state.liveMarker);
    }

    if (s.route && s.route.active) {
      state.routePaused = Boolean(s.route.paused);
      $("pauseRouteBtn").textContent = state.routePaused ? "Tiếp tục" : "Tạm dừng";
      $("routeStatusText").textContent = `Đang chạy điểm ${s.route.index}/${s.route.total} · ${s.route.speed_mps} m/s`;
    } else {
      state.routePaused = false;
      $("pauseRouteBtn").textContent = "Tạm dừng";
      $("routeStatusText").textContent = "Chưa chạy lộ trình.";
    }
  }

  async function refreshStatus() {
    try {
      const s = await nativeCall("status");
      renderStatus(s);
    } catch (_) {}
  }

  async function loadSaved() {
    try {
      const [favData, histData] = await Promise.all([
        nativeCall("listFavorites"),
        nativeCall("listHistory", { limit: 50 }),
      ]);

      const favList = $("favoritesList");
      favList.innerHTML = "";
      (favData.favorites || []).forEach((f) => {
        const li = document.createElement("li");
        const span = document.createElement("span");
        span.textContent = `${f.name} (${f.lat.toFixed(5)}, ${f.lon.toFixed(5)})`;
        span.onclick = () => {
          setTarget(f.lat, f.lon, true);
          teleport(f.lat, f.lon, "wgs84", f.name, f.note || "");
        };
        const del = document.createElement("button");
        del.className = "btn danger";
        del.textContent = "X";
        del.onclick = async (ev) => {
          ev.stopPropagation();
          await nativeCall("deleteFavorite", { id: f.id });
          loadSaved();
        };
        li.append(span, del);
        favList.appendChild(li);
      });

      const histList = $("historyList");
      histList.innerHTML = "";
      (histData.history || []).forEach((h) => {
        const li = document.createElement("li");
        const main = document.createElement("div");
        main.className = "item-main";
        const title = document.createElement("span");
        title.className = "item-title";
        const label = h.label ? `${h.label} · ` : "";
        title.textContent = `${label}${h.lat.toFixed(5)}, ${h.lon.toFixed(5)}`;
        main.appendChild(title);
        if (h.note) {
          const noteEl = document.createElement("span");
          noteEl.className = "item-note";
          noteEl.textContent = `Ghi chú: ${h.note}`;
          main.appendChild(noteEl);
        }
        li.onclick = () => {
          setTarget(h.lat, h.lon, true);
          teleport(h.lat, h.lon, "wgs84", h.label || "", h.note || "");
        };

        const actions = document.createElement("div");
        actions.className = "item-actions";

        const editBtn = document.createElement("button");
        editBtn.className = "btn secondary";
        editBtn.textContent = h.note ? "Sửa" : "Ghi chú";
        editBtn.onclick = async (ev) => {
          ev.stopPropagation();
          const newNote = prompt("Ghi chú địa điểm:", h.note || "");
          if (newNote === null) return;
          try {
            await nativeCall("updateHistoryNote", { id: h.id, note: newNote });
            loadSaved();
            showToast("Đã cập nhật ghi chú lịch sử.");
          } catch (err) {
            showToast(err.message, true);
          }
        };

        const delBtn = document.createElement("button");
        delBtn.className = "btn danger";
        delBtn.textContent = "X";
        delBtn.onclick = async (ev) => {
          ev.stopPropagation();
          await nativeCall("deleteHistory", { id: h.id });
          loadSaved();
        };

        actions.append(editBtn, delBtn);
        li.append(main, actions);
        histList.appendChild(li);
      });
    } catch (_) {}
  }

  async function teleport(lat, lon, coordSystem, label = "", note = null) {
    const finalNote = note !== null ? note : ($("locationNoteInput")?.value || "");
    try {
      const pt = normalizeToWgs84(lat, lon, coordSystem);
      const s = await nativeCall("setLocation", {
        lat: pt.lat,
        lon: pt.lon,
        drift_meters: Number($("driftSlider").value),
        drift_interval_s: 2.0,
        label,
        note: finalNote,
      });
      renderStatus(s);
      loadSaved();
      showToast("Đã giả lập vị trí GPS.");
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function nudge(dxSign, dySign) {
    const step = Number($("stepMeters").value);
    try {
      const s = await nativeCall("nudge", { dx_meters: dxSign * step, dy_meters: dySign * step });
      renderStatus(s);
      if (s.current) setTarget(s.current.lat, s.current.lon, false);
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function resetRealGps() {
    try {
      const s = await nativeCall("clearLocation");
      renderStatus(s);
      showToast("Đã reset về GPS thật.");
    } catch (err) {
      showToast(err.message, true);
    }
  }

  document.querySelectorAll(".tab").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-body").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      $(`tab-${btn.dataset.tab}`).classList.add("active");
    };
  });

  $("tileLayerSelect").onchange = () => setTileLayer($("tileLayerSelect").value);
  $("driftSlider").oninput = () => { $("driftVal").textContent = $("driftSlider").value; };
  $("teleportBtn").onclick = () => teleport($("latInput").value, $("lonInput").value, $("coordSystem").value);
  $("clearGpsBtn").onclick = resetRealGps;
  $("topResetBtn").onclick = resetRealGps;

  $("saveFavBtn").onclick = async () => {
    const name = prompt("Tên địa điểm:");
    if (!name) return;
    try {
      const pt = normalizeToWgs84($("latInput").value, $("lonInput").value, $("coordSystem").value);
      await nativeCall("addFavorite", {
        name,
        lat: pt.lat,
        lon: pt.lon,
        note: $("locationNoteInput")?.value || "",
      });
      loadSaved();
      showToast("Đã lưu Favorite.");
    } catch (err) {
      showToast(err.message, true);
    }
  };

  $("searchBtn").onclick = async () => {
    const q = $("searchInput").value.trim();
    if (q.length < 2) return;
    const direct = parseDirectCoordsOrMapsUrl(q);
    if (direct) {
      $("coordSystem").value = "wgs84";
      $("searchResults").classList.add("hidden");
      setTarget(direct.lat, direct.lon, true);
      showToast(`Đã nhận tọa độ ${direct.lat.toFixed(6)}, ${direct.lon.toFixed(6)}.`);
      return;
    }
    try {
      const resp = await fetch(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=jsonv2&limit=6`);
      const items = await resp.json();
      const ul = $("searchResults");
      ul.innerHTML = "";
      ul.classList.remove("hidden");
      (items || []).forEach((item) => {
        if (!item.lat || !item.lon) return;
        const li = document.createElement("li");
        li.textContent = item.display_name || `${item.lat}, ${item.lon}`;
        li.onclick = () => {
          $("coordSystem").value = "wgs84";
          setTarget(Number(item.lat), Number(item.lon), true);
          ul.classList.add("hidden");
        };
        ul.appendChild(li);
      });
    } catch (err) {
      showToast(`Lỗi tìm kiếm: ${err.message}`, true);
    }
  };

  document.querySelectorAll(".dir").forEach((btn) => {
    btn.onclick = () => nudge(Number(btn.dataset.dx), Number(btn.dataset.dy));
  });

  $("toggleDrawBtn").onclick = () => {
    state.drawMode = !state.drawMode;
    $("toggleDrawBtn").textContent = `Vẽ điểm: ${state.drawMode ? "BẬT" : "TẮT"}`;
  };

  $("clearWaypointsBtn").onclick = () => {
    state.waypoints = [];
    renderWaypoints();
  };

  $("snapOsrmBtn").onclick = async () => {
    if (state.waypoints.length < 2) {
      showToast("Chấm ít nhất 2 điểm để bám đường phố.", true);
      return;
    }
    const speed = Number($("speedInput").value);
    const profile = speed >= 8 ? "driving" : speed >= 3 ? "bike" : "foot";
    try {
      const snapped = [];
      for (let i = 0; i < state.waypoints.length - 1; i += 1) {
        const a = state.waypoints[i];
        const b = state.waypoints[i + 1];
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
        state.waypoints = snapped;
        renderWaypoints();
        showToast(`Đã bám đường phố (${snapped.length} điểm).`);
      }
    } catch (err) {
      showToast(`Lỗi OSRM: ${err.message}`, true);
    }
  };

  document.querySelectorAll(".speed-preset").forEach((b) => {
    b.onclick = () => { $("speedInput").value = b.dataset.speed; };
  });

  $("startRouteBtn").onclick = async () => {
    if (state.waypoints.length < 2) {
      showToast("Cần ít nhất 2 điểm để chạy lộ trình.", true);
      return;
    }
    try {
      const s = await nativeCall("startRoute", {
        points: state.waypoints,
        speed_mps: Number($("speedInput").value),
        loop: $("loopRouteCheck").checked,
        drift_meters: Number($("driftSlider").value),
      });
      renderStatus(s);
      showToast("Bắt đầu chạy lộ trình.");
    } catch (err) {
      showToast(err.message, true);
    }
  };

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

  $("uploadGpxBtn").onclick = async () => {
    const file = $("gpxFileInput").files?.[0];
    if (!file) {
      showToast("Chưa chọn file GPX.", true);
      return;
    }
    try {
      const text = await file.text();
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
      if (!pts.length) throw new Error("Không tìm thấy tọa độ trong file GPX.");
      state.waypoints = pts;
      renderWaypoints();
      map.panTo([pts[0].lat, pts[0].lon]);
      if (pts.length === 1) {
        await teleport(pts[0].lat, pts[0].lon, "wgs84", file.name);
      } else {
        const s = await nativeCall("startRoute", {
          points: pts,
          speed_mps: Number($("speedInput").value),
          loop: $("loopRouteCheck").checked,
          drift_meters: Number($("driftSlider").value),
        });
        renderStatus(s);
      }
      showToast("Đã nạp và chạy GPX.");
    } catch (err) {
      showToast(err.message, true);
    }
  };

  loadSaved();
  refreshStatus();
})();
