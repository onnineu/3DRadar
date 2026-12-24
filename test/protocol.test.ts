import assert from "node:assert/strict";
import { test } from "node:test";
import { FrameType, U16_NONE, decodeFrame, encodeFrame, icaoHex, type Frame } from "../shared/protocol.ts";

const frame: Frame = {
  type: FrameType.Delta, time: 1798123361051,
  positions: [
    { icao: 0x461f2a, lat: 60.31723, lon: 24.96331, fix: 1798123360200, alt: 35000, gs: 452.4, track: 271.3, vr: -1216, squawk: "2000", source: 1, flags: 0 },
    { icao: 0x1a1b2c3, lat: -89.9, lon: -179.99, fix: 1798123300000, alt: null, gs: null, track: null, vr: null, squawk: null, source: 0, flags: 17 },
    { icao: 1, lat: 0, lon: 180, fix: 1798123300000, alt: -75, gs: 0, track: 0, vr: 0, squawk: "0000", source: 3, flags: 1 },
  ],
  identities: [{ icao: 0x461f2a, callsign: "FIN5", reg: "OH-LWA", type: "A359", category: 0, icon: 1, origin: 12, dest: U16_NONE }],
  removed: [0xabcdef, 0x1000001],
};

test("a frame survives the wire", () => {
  const bytes = encodeFrame(frame);
  const { frame: got, bytes: n } = decodeFrame(bytes.buffer, 0);
  assert.equal(n, bytes.byteLength);
  assert.equal(got.time, frame.time);
  assert.deepEqual(got.removed, frame.removed);
  assert.deepEqual(got.identities, frame.identities);
  got.positions.forEach((p, i) => {
    const w = frame.positions[i];
    assert.equal(p.icao, w.icao);
    assert.ok(Math.abs(p.lat - w.lat) < 1e-5 && Math.abs(p.lon - w.lon) < 1e-4, `position ${p.lat},${p.lon}`);
    assert.ok(Math.abs(p.fix - w.fix) <= 100);
    assert.equal(p.squawk, w.squawk);
    assert.equal(p.flags, w.flags);
    for (const [k, tol] of [["alt", 25], ["gs", 0.2], ["track", 0.1], ["vr", 64]] as const) {
      if (w[k] === null) assert.equal(p[k], null, `${k} must stay unknown, not become zero`);
      else assert.ok(Math.abs(p[k]! - w[k]!) <= tol, `${k}: ${p[k]} vs ${w[k]}`);
    }
  });
});

test("frames can be read back to back, as in a recording", () => {
  const a = encodeFrame(frame), b = encodeFrame({ ...frame, time: frame.time + 60000, positions: frame.positions.slice(0, 1) });
  const all = new Uint8Array(a.length + b.length);
  all.set(a); all.set(b, a.length);
  const one = decodeFrame(all.buffer, 0), two = decodeFrame(all.buffer, one.bytes);
  assert.equal(two.frame.time, frame.time + 60000);
  assert.equal(two.frame.positions.length, 1);
  assert.equal(one.bytes + two.bytes, all.length);
});

test("addresses print as six hex digits", () => assert.equal(icaoHex(0x1000a0b), "000a0b"));
