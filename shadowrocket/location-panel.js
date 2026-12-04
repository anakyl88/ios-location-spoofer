/*
 * Shadowrocket http-request control panel served at https://loc.spoofer/
 * Stores active coordinates in $persistentStore under "ios_location_spoofer_config".
 */
(function () {
  "use strict";

  var STORE_KEY = "ios_location_spoofer_config";

  var DEFAULT_CONFIG = {
    enabled: true,
    latitude: 21.028511,
    longitude: 105.804817,
    horizontalAccuracy: 35,
    debug: false
  };

  function readConfig(store) {
    var cfg = {
      enabled: DEFAULT_CONFIG.enabled,
      latitude: DEFAULT_CONFIG.latitude,
      longitude: DEFAULT_CONFIG.longitude,
      horizontalAccuracy: DEFAULT_CONFIG.horizontalAccuracy,
      debug: DEFAULT_CONFIG.debug
    };
    if (store && typeof store.read === "function") {
      var raw = store.read(STORE_KEY);
      if (raw) {
        try {
          var parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object") {
            if (parsed.enabled !== undefined) cfg.enabled = Boolean(parsed.enabled);
            if (parsed.latitude !== undefined) cfg.latitude = Number(parsed.latitude);
            if (parsed.longitude !== undefined) cfg.longitude = Number(parsed.longitude);
            if (parsed.horizontalAccuracy !== undefined) cfg.horizontalAccuracy = Number(parsed.horizontalAccuracy);
            if (parsed.debug !== undefined) cfg.debug = Boolean(parsed.debug);
          }
        } catch (_err) {}
      }
    }
    return cfg;
  }

  function writeConfig(store, cfg) {
    if (store && typeof store.write === "function") {
      store.write(JSON.stringify(cfg), STORE_KEY);
    }
  }

  function parseQuery(url) {
    var qIndex = url.indexOf("?");
    var out = {};
    if (qIndex < 0) return out;
    var query = url.slice(qIndex + 1).split("&");
    for (var i = 0; i < query.length; i += 1) {
      var eq = query[i].indexOf("=");
      if (eq <= 0) continue;
      out[decodeURIComponent(query[i].slice(0, eq))] = decodeURIComponent(query[i].slice(eq + 1));
    }
    return out;
  }

  function extractPath(url) {
    var noProto = String(url || "").replace(/^https?:\/\/[^/]+/i, "");
    var qIndex = noProto.indexOf("?");
    var path = qIndex >= 0 ? noProto.slice(0, qIndex) : noProto;
    return path || "/";
  }

  function jsonResponse(status, obj) {
    return {
      status: status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      },
      body: JSON.stringify(obj)
    };
  }

  function buildPanelHtml() {
    return [
      "<!DOCTYPE html><html lang='vi'><head>",
      "<meta charset='utf-8'/>",
      "<meta name='viewport' content='width=device-width,initial-scale=1,maximum-scale=1'/>",
      "<title>Shadowrocket Location Picker</title>",
      "<link rel='stylesheet' href='https://unpkg.com/leaflet@1.9.4/dist/leaflet.css'/>",
      "<style>",
      "body{margin:0;font-family:-apple-system,sans-serif;background:#0b1120;color:#f1f5f9;display:flex;flex-direction:column;height:100dvh}",
      ".bar{padding:10px 12px;background:#111827;border-bottom:1px solid #334155;display:flex;flex-wrap:wrap;gap:8px;align-items:center}",
      "input,button{padding:8px 10px;border-radius:8px;border:1px solid #334155;background:#1e293b;color:#f1f5f9;font-size:13px}",
      "button.pri{background:#3b82f6;border-color:#3b82f6;font-weight:600}",
      "button.dng{background:#7f1d1d;border-color:#ef4444;font-weight:600}",
      "#map{flex:1;min-height:240px}",
      "#msg{font-size:12px;color:#94a3b8;width:100%}",
      "</style></head><body>",
      "<div class='bar'>",
      "<input id='lat' type='number' step='0.000001' style='width:120px'/>",
      "<input id='lon' type='number' step='0.000001' style='width:120px'/>",
      "<button class='pri' onclick='savePos()'>Đặt vị trí</button>",
      "<button class='dng' onclick='resetPos()'>Tắt Fake</button>",
      "<div id='msg'>Đang tải cấu hình...</div>",
      "</div><div id='map'></div>",
      "<script src='https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'></script>",
      "<script>",
      "var map=L.map('map').setView([21.028511,105.804817],14);",
      "L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19}).addTo(map);",
      "var marker=L.marker([21.028511,105.804817],{draggable:true}).addTo(map);",
      "function setUI(la,lo){document.getElementById('lat').value=Number(la).toFixed(6);document.getElementById('lon').value=Number(lo).toFixed(6);marker.setLatLng([la,lo]);}",
      "map.on('click',function(e){setUI(e.latlng.lat,e.latlng.lng);});",
      "marker.on('dragend',function(){var p=marker.getLatLng();setUI(p.lat,p.lng);});",
      "fetch('/api/status').then(function(r){return r.json()}).then(function(d){setUI(d.config.latitude,d.config.longitude);map.panTo([d.config.latitude,d.config.longitude]);document.getElementById('msg').textContent=(d.config.enabled?'Đang BẬT':'Đang TẮT')+' · '+d.config.latitude.toFixed(6)+', '+d.config.longitude.toFixed(6);});",
      "function savePos(){var la=document.getElementById('lat').value,lo=document.getElementById('lon').value;fetch('/api/set',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({latitude:Number(la),longitude:Number(lo),enabled:true})}).then(function(r){return r.json()}).then(function(d){document.getElementById('msg').textContent='Đã lưu: '+d.config.latitude.toFixed(6)+', '+d.config.longitude.toFixed(6)+' (Bật/tắt Location Services để áp dụng)';});}",
      "function resetPos(){fetch('/api/reset',{method:'POST'}).then(function(){document.getElementById('msg').textContent='Đã tắt fake GPS.';});}",
      "</script></body></html>"
    ].join("");
  }

  function handleRequest(url, method, body, store) {
    var path = extractPath(url);
    var upperMethod = String(method || "GET").toUpperCase();

    if (path === "/api/status") {
      return jsonResponse(200, { ok: true, config: readConfig(store) });
    }

    if (path === "/api/set") {
      var params = parseQuery(url);
      if (upperMethod === "POST" && body) {
        try {
          var parsedBody = typeof body === "string" ? JSON.parse(body) : body;
          for (var k in parsedBody) {
            if (Object.prototype.hasOwnProperty.call(parsedBody, k)) params[k] = parsedBody[k];
          }
        } catch (_err) {
          return jsonResponse(400, { ok: false, error: "invalid JSON" });
        }
      }
      var lat = Number(params.latitude !== undefined ? params.latitude : params.lat);
      var lon = Number(params.longitude !== undefined ? params.longitude : params.lon);
      if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
        return jsonResponse(400, { ok: false, error: "invalid coordinates" });
      }
      var cfg = readConfig(store);
      cfg.latitude = lat;
      cfg.longitude = lon;
      cfg.enabled = params.enabled !== undefined ? (params.enabled !== false && String(params.enabled) !== "0" && String(params.enabled).toLowerCase() !== "false") : true;
      writeConfig(store, cfg);
      return jsonResponse(200, { ok: true, config: cfg });
    }

    if (path === "/api/reset") {
      var cur = readConfig(store);
      cur.enabled = false;
      writeConfig(store, cur);
      return jsonResponse(200, { ok: true, config: cur });
    }

    return {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store"
      },
      body: buildPanelHtml()
    };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      STORE_KEY: STORE_KEY,
      handleRequest: handleRequest
    };
  } else if (typeof $request !== "undefined") {
    var storeRef = typeof $persistentStore !== "undefined" ? $persistentStore : null;
    var resp = handleRequest($request.url, $request.method, $request.body, storeRef);
    $done({ response: resp });
  }
}());

