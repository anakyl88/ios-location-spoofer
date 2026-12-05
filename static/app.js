(() => {
  const $ = (id) => document.getElementById(id);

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
    layer.on("tileload", () => {
      loadedCount += 1;
    });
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
            showToast(`Nguồn bản đồ ${chosenKey} không tải được, tự chuyển sang ${nextKey}.`);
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
    showToast._timer = setTimeout(() => el.classList.add("hidden"), 4800);
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.detail || `HTTP ${res.status}`);
    }
    return data;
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
    const online = Boolean(s.connected);
    $("statusDot").classList.toggle("online", online);
    $("connectBtn").classList.toggle("hidden", online);
    $("disconnectBtn").classList.toggle("hidden", !online);
    $("disconnectKeepBtn").classList.toggle("hidden", !online);

    if (online && s.device) {
      $("engineBadge").textContent = `${s.device.name} · iOS ${s.device.ios_version} · ${s.engine}`;
    } else {
      $("engineBadge").textContent = "Disconnected";
    }

    if (s.current) {
      const { lat, lon } = s.current;
      $("currentPosBanner").textContent = `GPS đang giả lập: ${lat.toFixed(6)}, ${lon.toFixed(6)}`;
      if (!map.hasLayer(state.liveMarker)) state.liveMarker.addTo(map);
      state.liveMarker.setLatLng([lat, lon]);
    } else {
      $("currentPosBanner").textContent = online ? "Đã kết nối (chưa giả lập)" : "Chưa kết nối thiết bị";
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

  function setPill(el, text, cls) {
    el.textContent = text;
    el.className = `pill ${cls}`;
  }

  function renderDevicesDropdown(devices) {
    const sel = $("deviceSelect");
    const prev = sel.value;
    sel.innerHTML = `<option value="">Auto (First USB/LAN)</option>`;
    (devices || []).forEach((d) => {
      const opt = document.createElement("option");
      opt.value = d.udid;
      const label = d.name ? `${d.name} (iOS ${d.ios_version || "?"})` : d.udid;
      opt.textContent = `${label} [${(d.connection_types || []).join("/")}]`;
      sel.appendChild(opt);
    });
    if (prev && Array.from(sel.options).some((o) => o.value === prev)) {
      sel.value = prev;
    }
  }

  async function refreshDiagnostics() {
    try {
      const udid = $("deviceSelect").value || "";
      const q = udid ? `?udid=${encodeURIComponent(udid)}` : "";
      const d = await api(`/api/diagnostics${q}`);
      renderDevicesDropdown(d.devices || []);

      if (d.usbmuxd_ok) {
        setPill($("pillDriver"), "1. Driver Apple: OK", "ok");
        $("installDriverBtn").classList.add("hidden");
      } else {
        setPill($("pillDriver"), "1. Driver Apple: Thiếu usbmuxd", "err");
        $("installDriverBtn").classList.remove("hidden");
      }

      if (!d.device_connected) {
        setPill($("pillUsb"), "2. iPhone USB: Chưa cắm", "warn");
        setPill($("pillDevMode"), "3. Developer Mode: Chờ iPhone", "");
        $("devModeBtn").classList.add("hidden");
      } else if (!d.paired) {
        setPill($("pillUsb"), "2. iPhone USB: Chưa nhấn Trust", "warn");
        setPill($("pillDevMode"), "3. Developer Mode: Chờ Trust", "");
        $("devModeBtn").classList.add("hidden");
      } else {
        const label = d.device?.name ? `${d.device.name} (iOS ${d.device.ios_version || "?"})` : "Đã kết nối";
        setPill($("pillUsb"), `2. iPhone USB: ${label}`, "ok");
        if (d.developer_mode === true) {
          setPill($("pillDevMode"), "3. Developer Mode: Đã BẬT", "ok");
          $("devModeBtn").classList.add("hidden");
        } else if (d.developer_mode === false) {
          setPill($("pillDevMode"), "3. Developer Mode: Đang TẮT", "err");
          $("devModeBtn").classList.remove("hidden");
        } else {
          setPill($("pillDevMode"), "3. Developer Mode: Chưa rõ", "warn");
          $("devModeBtn").classList.remove("hidden");
        }
      }
      $("diagHint").textContent = d.hint || "";
    } catch (_) {}
  }

  async function refreshStatus() {
    try {
      const s = await api("/api/status");
      renderStatus(s);
    } catch (_) {}
  }

  async function loadSaved() {
    try {
      const [favData, histData] = await Promise.all([api("/api/favorites"), api("/api/history")]);
      const favList = $("favoritesList");
      favList.innerHTML = "";
      (favData.favorites || []).forEach((f) => {
        const li = document.createElement("li");
        const span = document.createElement("span");
        span.textContent = `${f.name} (${f.lat.toFixed(5)}, ${f.lon.toFixed(5)})`;
        span.onclick = () => {
          setTarget(f.lat, f.lon, true);
          teleport(f.lat, f.lon, "wgs84", f.name);
        };
        const del = document.createElement("button");
        del.className = "btn danger";
        del.textContent = "X";
        del.onclick = async (ev) => {
          ev.stopPropagation();
          await api(`/api/favorites/${f.id}`, { method: "DELETE" });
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
            await api(`/api/history/${h.id}`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ note: newNote }),
            });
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
          try {
            await api(`/api/history/${h.id}`, { method: "DELETE" });
            loadSaved();
          } catch (err) {
            showToast(err.message, true);
          }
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
      const s = await api("/api/location", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lat: Number(lat),
          lon: Number(lon),
          coord_system: coordSystem,
          drift_meters: Number($("driftSlider").value),
          label,
          note: finalNote,
        }),
      });
      renderStatus(s);
      loadSaved();
      showToast("Đã cập nhật vị trí GPS.");
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function nudge(dxSign, dySign) {
    const step = Number($("stepMeters").value);
    try {
      const s = await api("/api/location/nudge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dx_meters: dxSign * step, dy_meters: dySign * step }),
      });
      renderStatus(s);
      if (s.current) setTarget(s.current.lat, s.current.lon, false);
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
  $("refreshDevicesBtn").onclick = refreshDiagnostics;

  $("installDriverBtn").onclick = async () => {
    try {
      const res = await api("/api/driver/install", { method: "POST" });
      if (res.started) {
        showToast(res.message);
      } else if (res.url) {
        window.open(res.url, "_blank");
        showToast(res.message);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  };

  $("devModeBtn").onclick = async () => {
    $("devModeBtn").disabled = true;
    try {
      const res = await api("/api/developer-mode", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ udid: $("deviceSelect").value || null, auto_enable: true }),
      });
      showToast(res.message);
      refreshDiagnostics();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      $("devModeBtn").disabled = false;
    }
  };

  $("connectBtn").onclick = async () => {
    $("connectBtn").disabled = true;
    $("connectBtn").textContent = "Connecting...";
    try {
      const s = await api("/api/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          udid: $("deviceSelect").value || null,
          mode: $("modeSelect").value,
        }),
      });
      renderStatus(s);
      showToast("Kết nối thành công.");
      refreshDiagnostics();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      $("connectBtn").disabled = false;
      $("connectBtn").textContent = "Connect";
    }
  };

  $("disconnectKeepBtn").onclick = async () => {
    try {
      const s = await api("/api/disconnect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clear: false }),
      });
      renderStatus(s);
      showToast("Đã ngắt kết nối (giữ vị trí trên iOS 15-16).");
    } catch (err) {
      showToast(err.message, true);
    }
  };

  $("disconnectBtn").onclick = async () => {
    try {
      const s = await api("/api/disconnect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clear: true }),
      });
      renderStatus(s);
      showToast("Đã ngắt kết nối và khôi phục GPS.");
    } catch (err) {
      showToast(err.message, true);
    }
  };

  $("driftSlider").oninput = () => {
    $("driftVal").textContent = $("driftSlider").value;
  };

  $("teleportBtn").onclick = () => {
    teleport($("latInput").value, $("lonInput").value, $("coordSystem").value);
  };

  $("clearGpsBtn").onclick = async () => {
    try {
      const s = await api("/api/location/clear", { method: "POST" });
      renderStatus(s);
      showToast("Đã reset về GPS thật.");
    } catch (err) {
      showToast(err.message, true);
    }
  };

  $("saveFavBtn").onclick = async () => {
    const name = prompt("Tên địa điểm:");
    if (!name) return;
    try {
      await api("/api/favorites", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          lat: Number($("latInput").value),
          lon: Number($("lonInput").value),
          coord_system: $("coordSystem").value,
        }),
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
      const data = await api(`/api/search?q=${encodeURIComponent(q)}`);
      const ul = $("searchResults");
      ul.innerHTML = "";
      ul.classList.remove("hidden");
      (data.results || []).forEach((item) => {
        const li = document.createElement("li");
        li.textContent = item.display_name;
        li.onclick = () => {
          $("coordSystem").value = "wgs84";
          setTarget(item.lat, item.lon, true);
          ul.classList.add("hidden");
        };
        ul.appendChild(li);
      });
    } catch (err) {
      showToast(err.message, true);
    }
  };

  document.querySelectorAll(".dir").forEach((btn) => {
    btn.onclick = () => nudge(Number(btn.dataset.dx), Number(btn.dataset.dy));
  });

  document.addEventListener("keydown", (ev) => {
    if (["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement?.tagName)) return;
    const keyMap = {
      ArrowUp: [0, 1],
      KeyW: [0, 1],
      ArrowDown: [0, -1],
      KeyS: [0, -1],
      ArrowLeft: [-1, 0],
      KeyA: [-1, 0],
      ArrowRight: [1, 0],
      KeyD: [1, 0],
    };
    const delta = keyMap[ev.code];
    if (delta) {
      ev.preventDefault();
      nudge(delta[0], delta[1]);
    }
  });

  $("toggleDrawBtn").onclick = () => {
    state.drawMode = !state.drawMode;
    $("toggleDrawBtn").textContent = `Vẽ điểm trên bản đồ: ${state.drawMode ? "BẬT" : "TẮT"}`;
  };

  $("clearWaypointsBtn").onclick = () => {
    state.waypoints = [];
    renderWaypoints();
  };

  $("snapOsrmBtn").onclick = async () => {
    if (state.waypoints.length < 2) {
      showToast("Chấm ít nhất 2 điểm (đầu & cuối) để bám đường phố.", true);
      return;
    }
    const speed = Number($("speedInput").value);
    const profile = speed >= 8 ? "driving" : speed >= 3 ? "bike" : "foot";
    try {
      const snapped = [];
      for (let i = 0; i < state.waypoints.length - 1; i += 1) {
        const a = state.waypoints[i];
        const b = state.waypoints[i + 1];
        const res = await api(
          `/api/route/osrm?start_lat=${a.lat}&start_lon=${a.lon}&end_lat=${b.lat}&end_lon=${b.lon}&profile=${profile}`
        );
        const pts = res.points || [];
        pts.forEach((pt, idx) => {
          if (i > 0 && idx === 0) return;
          snapped.push(pt);
        });
      }
      if (snapped.length >= 2) {
        state.waypoints = snapped;
        renderWaypoints();
        showToast(`Đã bám đường phố (${snapped.length} điểm).`);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  };

  document.querySelectorAll(".speed-preset").forEach((b) => {
    b.onclick = () => {
      $("speedInput").value = b.dataset.speed;
    };
  });

  $("startRouteBtn").onclick = async () => {
    if (state.waypoints.length < 2) {
      showToast("Cần ít nhất 2 điểm để chạy lộ trình.", true);
      return;
    }
    try {
      const s = await api("/api/route/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          points: state.waypoints,
          coord_system: "wgs84",
          speed_mps: Number($("speedInput").value),
          loop: $("loopRouteCheck").checked,
          drift_meters: Number($("driftSlider").value),
        }),
      });
      renderStatus(s);
      showToast("Bắt đầu chạy lộ trình.");
    } catch (err) {
      showToast(err.message, true);
    }
  };

  $("pauseRouteBtn").onclick = async () => {
    try {
      const s = await api("/api/route/pause", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paused: !state.routePaused }),
      });
      renderStatus(s);
    } catch (err) {
      showToast(err.message, true);
    }
  };

  $("stopRouteBtn").onclick = async () => {
    try {
      const s = await api("/api/route/stop", { method: "POST" });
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
    const fd = new FormData();
    fd.append("file", file);
    fd.append("speed_mps", $("speedInput").value);
    fd.append("loop", String($("loopRouteCheck").checked));
    fd.append("drift_meters", $("driftSlider").value);
    try {
      const data = await api("/api/route/gpx", { method: "POST", body: fd });
      if (data.waypoints) {
        state.waypoints = data.waypoints.map((p) => ({ lat: p.lat, lon: p.lon }));
        renderWaypoints();
        if (state.waypoints.length) map.panTo([state.waypoints[0].lat, state.waypoints[0].lon]);
      }
      renderStatus(data);
      showToast("Đã nạp và chạy GPX.");
    } catch (err) {
      showToast(err.message, true);
    }
  };

  refreshDiagnostics();
  loadSaved();
  refreshStatus();
  setInterval(refreshStatus, 1500);
  setInterval(refreshDiagnostics, 4000);
})();
