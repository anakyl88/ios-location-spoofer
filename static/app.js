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
  };

  const map = L.map("map").setView([21.028511, 105.804817], 14);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "&copy; OpenStreetMap",
  }).addTo(map);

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
    showToast._timer = setTimeout(() => el.classList.add("hidden"), 4200);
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

  async function refreshStatus() {
    try {
      const s = await api("/api/status");
      renderStatus(s);
    } catch (_) {
      // ignore transient poll errors
    }
  }

  async function loadDevices() {
    try {
      const data = await api("/api/devices");
      const sel = $("deviceSelect");
      sel.innerHTML = `<option value="">Auto (First USB/LAN)</option>`;
      (data.devices || []).forEach((d) => {
        const opt = document.createElement("option");
        opt.value = d.udid;
        const label = d.name ? `${d.name} (iOS ${d.ios_version || "?"})` : d.udid;
        opt.textContent = `${label} [${(d.connection_types || []).join("/")}]`;
        sel.appendChild(opt);
      });
    } catch (err) {
      showToast(err.message, true);
    }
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
        const label = h.label ? `${h.label} · ` : "";
        li.textContent = `${label}${h.lat.toFixed(5)}, ${h.lon.toFixed(5)}`;
        li.onclick = () => {
          setTarget(h.lat, h.lon, true);
          teleport(h.lat, h.lon, "wgs84", h.label || "");
        };
        histList.appendChild(li);
      });
    } catch (_) {}
  }

  async function teleport(lat, lon, coordSystem, label = "") {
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

  // Tabs
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-body").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      $(`tab-${btn.dataset.tab}`).classList.add("active");
    };
  });

  $("refreshDevicesBtn").onclick = loadDevices;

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
    } catch (err) {
      showToast(err.message, true);
    } finally {
      $("connectBtn").disabled = false;
      $("connectBtn").textContent = "Connect";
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

  loadDevices();
  loadSaved();
  refreshStatus();
  setInterval(refreshStatus, 1500);
})();

