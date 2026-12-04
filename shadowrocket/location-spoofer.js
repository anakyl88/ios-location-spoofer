/*
 * Shadowrocket / iOS 12+ compatible Apple /clls/wloc location spoofer.
 * No BigInt syntax so JavaScriptCore on older iOS versions parses cleanly.
 */
(function () {
  "use strict";

  var STORE_KEY = "ios_location_spoofer_config";

  var DEFAULT_CONFIG = {
    enabled: true,
    latitude: 21.028511,
    longitude: 105.804817,
    horizontalAccuracy: 35,
    failOpen: true,
    debug: false
  };

  var APPLE_WLOC_PREFIX = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00]);
  var APPLE_WLOC_MARKER = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x00, 0x00]);
  var CELL_FIELDS = { 22: true, 24: true };
  var REPLACED_LOC_FIELDS = { 1: true, 2: true, 3: true };

  function concatBytes(parts) {
    var total = 0;
    var i;
    for (i = 0; i < parts.length; i += 1) {
      total += parts[i].length;
    }
    var out = new Uint8Array(total);
    var offset = 0;
    for (i = 0; i < parts.length; i += 1) {
      out.set(parts[i], offset);
      offset += parts[i].length;
    }
    return out;
  }

  function findBytes(haystack, needle) {
    if (!haystack || !needle || needle.length === 0 || haystack.length < needle.length) {
      return -1;
    }
    var limit = haystack.length - needle.length;
    for (var i = 0; i <= limit; i += 1) {
      var matched = true;
      for (var j = 0; j < needle.length; j += 1) {
        if (haystack[i + j] !== needle[j]) {
          matched = false;
          break;
        }
      }
      if (matched) return i;
    }
    return -1;
  }

  function readUInt16BE(bytes, offset) {
    return ((bytes[offset] << 8) | bytes[offset + 1]) >>> 0;
  }

  function writeUInt16BE(value) {
    return new Uint8Array([(value >>> 8) & 0xff, value & 0xff]);
  }

  function numberToInt64Parts(value) {
    var n = Math.trunc(Number(value));
    if (n >= 0) {
      return {
        lo: n >>> 0,
        hi: Math.floor(n / 4294967296) >>> 0
      };
    }
    var abs = -n;
    var lo = (~(abs >>> 0) + 1) >>> 0;
    var carry = lo === 0 ? 1 : 0;
    var absHi = Math.floor(abs / 4294967296) >>> 0;
    var hi = (~absHi + carry) >>> 0;
    return { lo: lo, hi: hi };
  }

  function int64PartsToNumber(hi, lo) {
    hi = hi >>> 0;
    lo = lo >>> 0;
    if ((hi & 0x80000000) !== 0) {
      var invLo = (~lo + 1) >>> 0;
      var carry = invLo === 0 ? 1 : 0;
      var invHi = (~hi + carry) >>> 0;
      return -(invHi * 4294967296 + invLo);
    }
    return hi * 4294967296 + lo;
  }

  function encodeVarintSignedInt64(value) {
    var parts = numberToInt64Parts(value);
    var lo = parts.lo;
    var hi = parts.hi;
    var out = [];
    while (hi !== 0 || lo >= 0x80) {
      out.push((lo & 0x7f) | 0x80);
      lo = ((lo >>> 7) | ((hi & 0x7f) << 25)) >>> 0;
      hi = hi >>> 7;
    }
    out.push(lo & 0x7f);
    return new Uint8Array(out);
  }

  function encodeVarintUnsigned(value) {
    var n = Math.max(0, Math.trunc(Number(value)));
    var out = [];
    while (n >= 0x80) {
      out.push((n % 128) | 0x80);
      n = Math.floor(n / 128);
    }
    out.push(n);
    return new Uint8Array(out);
  }

  function decodeVarint(bytes, offset) {
    var lo = 0;
    var hi = 0;
    var shift = 0;
    var pos = offset;
    while (pos < bytes.length) {
      var b = bytes[pos];
      pos += 1;
      var low7 = b & 0x7f;
      if (shift < 28) {
        lo = (lo | (low7 << shift)) >>> 0;
      } else if (shift === 28) {
        lo = (lo | ((low7 & 0x0f) << 28)) >>> 0;
        hi = (hi | (low7 >>> 4)) >>> 0;
      } else if (shift < 63) {
        hi = (hi | (low7 << (shift - 32))) >>> 0;
      } else {
        hi = (hi | ((low7 & 0x01) << 31)) >>> 0;
      }
      if ((b & 0x80) === 0) {
        return {
          hi: hi,
          lo: lo,
          signedValue: int64PartsToNumber(hi, lo),
          unsignedValue: (hi * 4294967296) + lo,
          nextOffset: pos
        };
      }
      shift += 7;
      if (shift > 63) {
        throw new Error("varint overflow");
      }
    }
    throw new Error("truncated varint");
  }

  function makeVarintField(fieldNumber, value) {
    var tag = encodeVarintUnsigned((fieldNumber << 3) | 0);
    var body = encodeVarintSignedInt64(value);
    return concatBytes([tag, body]);
  }

  function makeLengthDelimitedField(fieldNumber, valueBytes) {
    var tag = encodeVarintUnsigned((fieldNumber << 3) | 2);
    var len = encodeVarintUnsigned(valueBytes.length);
    return concatBytes([tag, len, valueBytes]);
  }

  function parseFields(bytes) {
    var fields = [];
    var pos = 0;
    while (pos < bytes.length) {
      var tagRes = decodeVarint(bytes, pos);
      pos = tagRes.nextOffset;
      var tag = tagRes.unsignedValue;
      var fieldNumber = Math.floor(tag / 8);
      var wireType = tag & 0x07;
      if (fieldNumber <= 0) {
        throw new Error("invalid protobuf field number");
      }
      var rawStart = pos;
      if (wireType === 0) {
        var valRes = decodeVarint(bytes, pos);
        pos = valRes.nextOffset;
        fields.push({
          fieldNumber: fieldNumber,
          wireType: 0,
          signedValue: valRes.signedValue,
          rawBytes: bytes.subarray(rawStart, pos)
        });
      } else if (wireType === 1) {
        if (pos + 8 > bytes.length) throw new Error("truncated 64-bit field");
        pos += 8;
        fields.push({ fieldNumber: fieldNumber, wireType: 1, rawBytes: bytes.subarray(rawStart, pos) });
      } else if (wireType === 2) {
        var lenRes = decodeVarint(bytes, pos);
        pos = lenRes.nextOffset;
        var len = lenRes.unsignedValue;
        if (pos + len > bytes.length) throw new Error("truncated length-delimited field");
        var valueBytes = bytes.subarray(pos, pos + len);
        pos += len;
        fields.push({ fieldNumber: fieldNumber, wireType: 2, valueBytes: valueBytes });
      } else if (wireType === 5) {
        if (pos + 4 > bytes.length) throw new Error("truncated 32-bit field");
        pos += 4;
        fields.push({ fieldNumber: fieldNumber, wireType: 5, rawBytes: bytes.subarray(rawStart, pos) });
      } else {
        throw new Error("unsupported wireType " + wireType);
      }
    }
    return fields;
  }

  function serializeField(field) {
    var tag = encodeVarintUnsigned((field.fieldNumber << 3) | field.wireType);
    if (field.wireType === 2) {
      return concatBytes([tag, encodeVarintUnsigned(field.valueBytes.length), field.valueBytes]);
    }
    return concatBytes([tag, field.rawBytes]);
  }

  function coordToInt(deg) {
    return Math.round(Number(deg) * 100000000);
  }

  function patchLocationBytes(locBytes, config) {
    var fields = parseFields(locBytes);
    var out = [];
    for (var i = 0; i < fields.length; i += 1) {
      if (!REPLACED_LOC_FIELDS[fields[i].fieldNumber]) {
        out.push(serializeField(fields[i]));
      }
    }
    out.push(makeVarintField(1, coordToInt(config.latitude)));
    out.push(makeVarintField(2, coordToInt(config.longitude)));
    out.push(makeVarintField(3, config.horizontalAccuracy));
    return concatBytes(out);
  }

  function patchSubmessageWithLocation(entryBytes, locFieldNumber, config) {
    var fields = parseFields(entryBytes);
    var out = [];
    var patched = false;
    for (var i = 0; i < fields.length; i += 1) {
      var f = fields[i];
      if (f.fieldNumber === locFieldNumber && f.wireType === 2) {
        out.push(makeLengthDelimitedField(locFieldNumber, patchLocationBytes(f.valueBytes, config)));
        patched = true;
      } else {
        out.push(serializeField(f));
      }
    }
    if (!patched) {
      return { bytes: entryBytes, patched: false };
    }
    return { bytes: concatBytes(out), patched: true };
  }

  function patchAppleWLocPayload(payloadBytes, config) {
    var fields = parseFields(payloadBytes);
    var out = [];
    var wifiCount = 0;
    var cellCount = 0;
    for (var i = 0; i < fields.length; i += 1) {
      var f = fields[i];
      if (f.fieldNumber === 2 && f.wireType === 2) {
        var wRes = patchSubmessageWithLocation(f.valueBytes, 2, config);
        out.push(makeLengthDelimitedField(2, wRes.bytes));
        if (wRes.patched) wifiCount += 1;
      } else if (CELL_FIELDS[f.fieldNumber] && f.wireType === 2) {
        // CellTower may store Location in field 6 (standard) or field 2 (variant).
        var cRes = patchSubmessageWithLocation(f.valueBytes, 6, config);
        if (!cRes.patched) {
          cRes = patchSubmessageWithLocation(f.valueBytes, 2, config);
        }
        out.push(makeLengthDelimitedField(f.fieldNumber, cRes.bytes));
        if (cRes.patched) cellCount += 1;
      } else {
        out.push(serializeField(f));
      }
    }
    return {
      payload: concatBytes(out),
      wifiCount: wifiCount,
      cellCount: cellCount
    };
  }

  function tryParseArpc(bytes) {
    if (bytes.length < 12) return null;
    try {
      var pos = 0;
      var ver = readUInt16BE(bytes, pos); pos += 2;
      var len1 = readUInt16BE(bytes, pos); pos += 2;
      if (pos + len1 + 2 > bytes.length) return null;
      pos += len1;
      var len2 = readUInt16BE(bytes, pos); pos += 2;
      if (pos + len2 + 2 > bytes.length) return null;
      pos += len2;
      if (pos + 6 > bytes.length) return null;
      var rpcId = readUInt16BE(bytes, pos); pos += 2;
      var payloadLen = ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0;
      pos += 4;
      if (pos + payloadLen !== bytes.length) return null;
      return {
        ver: ver,
        rpcId: rpcId,
        headerBytes: bytes.subarray(0, pos - 4),
        payload: bytes.subarray(pos)
      };
    } catch (_err) {
      return null;
    }
  }

  function extractAppleWLocPayload(responseBytes) {
    var markerIdx = findBytes(responseBytes, APPLE_WLOC_MARKER);
    if (markerIdx >= 0 && markerIdx + APPLE_WLOC_MARKER.length + 2 <= responseBytes.length) {
      var lenOffset = markerIdx + APPLE_WLOC_MARKER.length;
      var len = readUInt16BE(responseBytes, lenOffset);
      var payloadStart = lenOffset + 2;
      if (payloadStart + len <= responseBytes.length) {
        return {
          kind: "marker",
          prefix: responseBytes.subarray(0, lenOffset),
          suffix: responseBytes.subarray(payloadStart + len),
          payload: responseBytes.subarray(payloadStart, payloadStart + len)
        };
      }
    }
    var arpc = tryParseArpc(responseBytes);
    if (arpc) {
      return {
        kind: "arpc",
        headerBytes: arpc.headerBytes,
        payload: arpc.payload
      };
    }
    return {
      kind: "bare",
      payload: responseBytes
    };
  }

  function spoofAppleResponse(responseBytes, rawConfig) {
    var config = normalizeConfig(rawConfig);
    var extracted = extractAppleWLocPayload(responseBytes);
    var patched = patchAppleWLocPayload(extracted.payload, config);
    var finalBytes;
    if (extracted.kind === "marker") {
      finalBytes = concatBytes([
        extracted.prefix,
        writeUInt16BE(patched.payload.length),
        patched.payload,
        extracted.suffix
      ]);
    } else if (extracted.kind === "arpc") {
      var l = patched.payload.length;
      var len4 = new Uint8Array([(l >>> 24) & 0xff, (l >>> 16) & 0xff, (l >>> 8) & 0xff, l & 0xff]);
      finalBytes = concatBytes([extracted.headerBytes, len4, patched.payload]);
    } else {
      finalBytes = concatBytes([
        APPLE_WLOC_PREFIX,
        writeUInt16BE(patched.payload.length),
        patched.payload
      ]);
    }
    return {
      kind: extracted.kind,
      response: finalBytes,
      payload: patched.payload,
      wifiCount: patched.wifiCount,
      cellCount: patched.cellCount
    };
  }

  function parseArgumentString(argStr) {
    var out = {};
    if (!argStr || typeof argStr !== "string") return out;
    var parts = argStr.split("&");
    for (var i = 0; i < parts.length; i += 1) {
      var idx = parts[i].indexOf("=");
      if (idx <= 0) continue;
      var k = decodeURIComponent(parts[i].slice(0, idx).trim());
      var v = decodeURIComponent(parts[i].slice(idx + 1).trim());
      out[k] = v;
    }
    return out;
  }

  function normalizeConfig(input) {
    var cfg = {};
    var k;
    for (k in DEFAULT_CONFIG) {
      if (Object.prototype.hasOwnProperty.call(DEFAULT_CONFIG, k)) cfg[k] = DEFAULT_CONFIG[k];
    }
    input = input || {};
    for (k in input) {
      if (Object.prototype.hasOwnProperty.call(input, k) && input[k] !== undefined && input[k] !== "") {
        cfg[k] = input[k];
      }
    }
    cfg.enabled = cfg.enabled !== false && String(cfg.enabled).toLowerCase() !== "false" && String(cfg.enabled) !== "0";
    cfg.latitude = Number(cfg.latitude);
    cfg.longitude = Number(cfg.longitude);
    cfg.horizontalAccuracy = Math.max(1, Math.trunc(Number(cfg.horizontalAccuracy)));
    cfg.failOpen = cfg.failOpen !== false;
    cfg.debug = cfg.debug === true || String(cfg.debug).toLowerCase() === "true";
    if (!Number.isFinite(cfg.latitude) || cfg.latitude < -90 || cfg.latitude > 90) {
      throw new Error("invalid latitude");
    }
    if (!Number.isFinite(cfg.longitude) || cfg.longitude < -180 || cfg.longitude > 180) {
      throw new Error("invalid longitude");
    }
    return cfg;
  }

  function loadEffectiveConfig() {
    var merged = {};
    if (typeof $argument === "string") {
      var parsedArgs = parseArgumentString($argument);
      for (var k in parsedArgs) {
        if (Object.prototype.hasOwnProperty.call(parsedArgs, k)) merged[k] = parsedArgs[k];
      }
    }
    if (typeof $persistentStore !== "undefined" && $persistentStore && typeof $persistentStore.read === "function") {
      var raw = $persistentStore.read(STORE_KEY);
      if (raw) {
        try {
          var saved = JSON.parse(raw);
          if (saved && typeof saved === "object") {
            for (var s in saved) {
              if (Object.prototype.hasOwnProperty.call(saved, s)) merged[s] = saved[s];
            }
          }
        } catch (_err) {
          // ignore malformed stored JSON
        }
      }
    }
    return normalizeConfig(merged);
  }

  function messageToBytes(msg) {
    if (!msg) return null;
    if (msg.bodyBytes) {
      if (msg.bodyBytes instanceof Uint8Array) return msg.bodyBytes;
      return new Uint8Array(msg.bodyBytes);
    }
    if (typeof msg.body === "string") {
      var out = new Uint8Array(msg.body.length);
      for (var i = 0; i < msg.body.length; i += 1) {
        out[i] = msg.body.charCodeAt(i) & 0xff;
      }
      return out;
    }
    if (msg.body instanceof Uint8Array) return msg.body;
    return null;
  }

  function bytesToBinaryString(bytes) {
    var chunks = [];
    for (var i = 0; i < bytes.length; i += 4096) {
      var slice = bytes.subarray(i, Math.min(bytes.length, i + 4096));
      chunks.push(String.fromCharCode.apply(null, slice));
    }
    return chunks.join("");
  }

  function runShadowrocket() {
    var config;
    try {
      config = loadEffectiveConfig();
      if (!config.enabled) {
        $done({});
        return;
      }
      if (typeof $response === "undefined") {
        $done({});
        return;
      }
      var inputBytes = messageToBytes($response);
      if (!inputBytes || inputBytes.length < 2) {
        $done({});
        return;
      }
      var result = spoofAppleResponse(inputBytes, config);
      if (config.debug) {
        console.log("[ios-location-spoofer] kind=" + result.kind + " wifi=" + result.wifiCount + " cell=" + result.cellCount + " target=" + config.latitude + "," + config.longitude);
      }
      if ($response.bodyBytes !== undefined) {
        $done({ bodyBytes: result.response });
      } else {
        $done({ body: bytesToBinaryString(result.response) });
      }
    } catch (err) {
      if (config && config.debug) {
        console.log("[ios-location-spoofer] error: " + err.message);
      }
      $done({});
    }
  }

  var api = {
    STORE_KEY: STORE_KEY,
    DEFAULT_CONFIG: DEFAULT_CONFIG,
    APPLE_WLOC_PREFIX: APPLE_WLOC_PREFIX,
    APPLE_WLOC_MARKER: APPLE_WLOC_MARKER,
    coordToInt: coordToInt,
    encodeVarintSignedInt64: encodeVarintSignedInt64,
    decodeVarint: decodeVarint,
    parseFields: parseFields,
    makeVarintField: makeVarintField,
    makeLengthDelimitedField: makeLengthDelimitedField,
    patchAppleWLocPayload: patchAppleWLocPayload,
    extractAppleWLocPayload: extractAppleWLocPayload,
    spoofAppleResponse: spoofAppleResponse,
    parseArgumentString: parseArgumentString,
    normalizeConfig: normalizeConfig
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    runShadowrocket();
  }
}());

