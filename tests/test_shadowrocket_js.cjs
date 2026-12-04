"use strict";

const assert = require("node:assert/strict");
const wloc = require("../shadowrocket/location-spoofer.js");
const panel = require("../shadowrocket/location-panel.js");

function concat(parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// 1. Test signed 64-bit varint encode/decode including negative longitudes.
for (const deg of [21.028511, -122.00902, 0.0, -33.86882]) {
  const intVal = wloc.coordToInt(deg);
  const enc = wloc.encodeVarintSignedInt64(intVal);
  const dec = wloc.decodeVarint(enc, 0);
  assert.equal(dec.nextOffset, enc.length);
  assert.equal(dec.signedValue, intVal, `round-trip failed for ${deg}`);
}

// 2. Test Apple WLOC marker-wrapped payload patching (Wi-Fi field 2 + CellTower field 22).
const oldLoc = concat([
  wloc.makeVarintField(1, wloc.coordToInt(37.3349)),
  wloc.makeVarintField(2, wloc.coordToInt(-122.00902)),
  wloc.makeVarintField(3, 120),
  wloc.makeVarintField(4, 3)
]);
const wifiEntry = concat([
  wloc.makeLengthDelimitedField(1, new Uint8Array([0x61, 0x62, 0x63])),
  wloc.makeLengthDelimitedField(2, oldLoc)
]);
const cellEntry = concat([
  wloc.makeVarintField(1, 452),
  wloc.makeLengthDelimitedField(6, oldLoc)
]);
const payload = concat([
  wloc.makeLengthDelimitedField(2, wifiEntry),
  wloc.makeLengthDelimitedField(22, cellEntry)
]);
const markerLen = new Uint8Array([(payload.length >> 8) & 0xff, payload.length & 0xff]);
const syntheticResponse = concat([
  new Uint8Array([0x00, 0x01]),
  wloc.APPLE_WLOC_MARKER,
  markerLen,
  payload
]);

const spoofed = wloc.spoofAppleResponse(syntheticResponse, {
  latitude: 21.028511,
  longitude: 105.804817,
  horizontalAccuracy: 35
});

assert.equal(spoofed.kind, "marker");
assert.equal(spoofed.wifiCount, 1);
assert.equal(spoofed.cellCount, 1);

const extracted = wloc.extractAppleWLocPayload(spoofed.response);
const rootFields = wloc.parseFields(extracted.payload);
assert.equal(rootFields.length, 2);

const patchedWifiFields = wloc.parseFields(rootFields[0].valueBytes);
const wifiLocFields = wloc.parseFields(patchedWifiFields.find((f) => f.fieldNumber === 2).valueBytes);
assert.equal(wifiLocFields.find((f) => f.fieldNumber === 1).signedValue, wloc.coordToInt(21.028511));
assert.equal(wifiLocFields.find((f) => f.fieldNumber === 2).signedValue, wloc.coordToInt(105.804817));
assert.equal(wifiLocFields.find((f) => f.fieldNumber === 3).signedValue, 35);
assert.equal(wifiLocFields.find((f) => f.fieldNumber === 4).signedValue, 3);

const patchedCellFields = wloc.parseFields(rootFields[1].valueBytes);
const cellLocFields = wloc.parseFields(patchedCellFields.find((f) => f.fieldNumber === 6).valueBytes);
assert.equal(cellLocFields.find((f) => f.fieldNumber === 1).signedValue, wloc.coordToInt(21.028511));
assert.equal(cellLocFields.find((f) => f.fieldNumber === 2).signedValue, wloc.coordToInt(105.804817));

// 3. Test Shadowrocket panel http-request router.
const memStore = new Map();
const fakeStore = {
  read: (k) => memStore.get(k) || null,
  write: (v, k) => memStore.set(k, v)
};

const htmlResp = panel.handleRequest("https://loc.spoofer/", "GET", "", fakeStore);
assert.equal(htmlResp.status, 200);
assert.match(htmlResp.body, /Shadowrocket Location Picker/);

const setResp = panel.handleRequest(
  "https://loc.spoofer/api/set",
  "POST",
  JSON.stringify({ latitude: 35.681236, longitude: 139.767125, enabled: true }),
  fakeStore
);
assert.equal(setResp.status, 200);
const setJson = JSON.parse(setResp.body);
assert.equal(setJson.ok, true);
assert.equal(setJson.config.latitude, 35.681236);

const statusResp = panel.handleRequest("https://loc.spoofer/api/status", "GET", "", fakeStore);
const statusJson = JSON.parse(statusResp.body);
assert.equal(statusJson.config.longitude, 139.767125);
assert.equal(statusJson.config.enabled, true);

const resetResp = panel.handleRequest("https://loc.spoofer/api/reset", "POST", "", fakeStore);
assert.equal(JSON.parse(resetResp.body).config.enabled, false);

console.log("ALL SHADOWROCKET JS TESTS PASSED");

