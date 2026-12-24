import assert from "node:assert/strict";
import { test } from "node:test";
import { DEG, wrapPi } from "../shared/geo.ts";
import { View } from "../src/engine/view.ts";

const W = 1280, H = 800, DT = 1 / 60;
const make = (lon: number, lat: number, dist: number, bearing = 0, pitch = 0, flat = false) => {
  const v = new View() as View & Record<string, any>;
  v.resize(W, H);
  Object.assign(v, { lon: lon * DEG, lat: lat * DEG, dist, wantDist: dist, bearing, wantBearing: bearing, pitch, wantPitch: pitch });
  if (flat) Object.assign(v, { flatK: Math.cos(lat * DEG), morph: 1, wantMorph: 1 });
  v.step(DT);
  return v;
};
const scr = { x: 0, y: 0, depth: 0, visible: false };
/** Pixels between where a place is drawn and where it should be. */
const off = (v: View, at: [number, number], x: number, y: number) => { const s = v.project(at[0], at[1], 0, scr); return Math.hypot(s.x - x, s.y - y); };
/** Let the clock run, so that a push has a speed. */
const tick = async () => { const until = performance.now() + 4; while (performance.now() < until) await new Promise((r) => setTimeout(r, 1)); };

test("the place taken hold of stays under the cursor", () => {
  let worst = 0;
  for (const lat of [-52, -10, 0, 35, 61])
    for (const dist of [2.52, 0.9, 0.2, 0.01, 0.0008])
      for (const bearing of [0, 0.9, -2.4])
        for (const tilt of [0, 0.5])
          for (const flat of [false, true]) {
            const v = make(24, lat, dist, bearing, dist > 1 ? 0 : tilt, flat), x0 = W * 0.52, y0 = H * 0.55;
            const at = v.unproject(x0, y0)!;
            v.grab(x0, y0);
            for (let i = 1; i <= 30; i++) {
              const x = x0 + i * 3, y = y0 + Math.sin(i / 6) * 40;
              v.dragTo(x, y);
              v.step(DT);
              worst = Math.max(worst, off(v, at, x, y));
            }
          }
  assert.ok(worst < 0.6, `off by ${worst} px`);
});

test("north stays where it was while the globe is dragged about", () => {
  for (const bearing of [0, 0.7]) {
    const v = make(10, 45, 2.52, bearing);
    v.grab(W / 2, H / 2);
    for (let i = 1; i <= 40; i++) { v.dragTo(W / 2 + i * 5, H / 2 + i * 2); v.step(DT); }
    assert.ok(Math.abs(wrapPi(v.bearing - bearing)) < 0.02, `heading moved ${wrapPi(v.bearing - bearing)}`);
  }
});

test("a push keeps the globe spinning the same way, and a touch stops it", async () => {
  const v = make(0, 20, 2.52);
  v.grab(500, 400);
  for (let i = 1; i <= 12; i++) { v.dragTo(500 + i * 10, 400); v.step(DT); await tick(); }
  const last = v.lon;
  v.release();
  assert.ok(v.spinning);
  v.step(DT);
  const first = wrapPi(v.lon - last);
  assert.ok(first < 0, "a push to the right turns the globe west to east under the camera");
  let turned = 0, prev = v.lon, step = Infinity;
  for (let i = 0; i < 600; i++) { v.step(DT); const d = Math.abs(wrapPi(v.lon - prev)); assert.ok(d <= step + 1e-9, "it only ever slows down"); step = d; turned += d; prev = v.lon; }
  assert.ok(turned > 0.2, `turned ${turned}`);
  assert.ok(step < 1e-4, "it comes to rest");
  assert.ok(!v.spinning);

  v.grab(500, 400);
  for (let i = 1; i <= 12; i++) { v.dragTo(500 + i * 10, 400); v.step(DT); await tick(); }
  v.release();
  v.step(DT);
  v.grab(640, 400);
  const held = v.lon;
  for (let i = 0; i < 30; i++) v.step(DT);
  assert.ok(Math.abs(wrapPi(v.lon - held)) < 1e-6);
});

test("letting go of a still hand leaves the globe still", async () => {
  const v = make(0, 20, 2.52);
  v.grab(500, 400);
  for (let i = 1; i <= 8; i++) { v.dragTo(500 + i * 10, 400); v.step(DT); }
  await new Promise((r) => setTimeout(r, 130));
  v.release();
  const at = v.lon;
  for (let i = 0; i < 30; i++) v.step(DT);
  assert.equal(v.lon, at);
});

test("zooming in goes towards the place pointed at", () => {
  for (const flat of [false, true])
    for (const [lat, dist, tilt] of [[48, 2.2, 0], [60, 0.5, 0], [-20, 0.05, 0.8]]) {
      const v = make(12, lat, dist, 0.3, tilt, flat), x = W * 0.6, y = H * 0.58, at = v.unproject(x, y)!;
      let worst = 0;
      for (let i = 0; i < 90; i++) { if (i < 20 && i % 2 === 0) v.zoom(0.8, x, y); v.step(DT); worst = Math.max(worst, off(v, at, x, y)); }
      assert.ok(v.dist < dist * 0.2, `reached ${v.dist}`);
      assert.ok(worst < 1.5, `off by ${worst} px at ${lat}, ${dist}`);
    }
});

test("turning and tilting go around the place pointed at", () => {
  const v = make(25, 60, 0.05, 0, 0.6), x = W * 0.42, y = H * 0.62, at = v.unproject(x, y)!;
  v.grab(x, y, "turn");
  let worst = 0;
  for (let i = 0; i < 60; i++) { v.orbit(0.02, 0.004); v.step(DT); worst = Math.max(worst, off(v, at, x, y)); }
  for (let i = 0; i < 40; i++) v.step(DT);
  assert.ok(worst < 1.5, `off by ${worst} px`);
  assert.ok(Math.abs(v.bearing - 1.2) < 0.01);
});

test("two fingers keep their place while they spread and twist", () => {
  const v = make(25, 60, 0.4), at = v.unproject(600, 420)!;
  v.grab(600, 420);
  for (let i = 1; i <= 40; i++) { v.pinch(0.97, 0.01); v.dragTo(600 + i, 420 - i); v.step(DT); assert.ok(off(v, at, 600 + i, 420 - i) < 1.5); }
  assert.ok(Math.abs(v.bearing - 0.4) < 1e-3);
});

test("the globe can be pulled over a pole without a jump", () => {
  const v = make(20, 70, 2.52), dir = (x: View) => [Math.cos(x.lat) * Math.cos(x.lon), Math.cos(x.lat) * Math.sin(x.lon), Math.sin(x.lat)];
  let top = -9, jump = 0, was = dir(v);
  for (let k = 0; k < 4; k++) {
    v.grab(640, 300);
    for (let i = 1; i <= 50; i++) {
      v.dragTo(640, 300 + i * 4);
      v.step(DT);
      const now = dir(v);
      jump = Math.max(jump, Math.hypot(now[0] - was[0], now[1] - was[1], now[2] - was[2]));
      was = now;
      top = Math.max(top, v.lat / DEG);
    }
    v.release(); Object.assign(v, { vx: 0, vy: 0 });
  }
  assert.ok(top > 85, `highest latitude ${top}`);
  assert.ok(jump < 0.06, `jumped ${jump}`);
  assert.ok(v.lat / DEG < 80, "and down on the other side");
});

test("wild input never breaks the view", () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (const flat of [false, true]) {
    const v = make(0, 10, 2, 0, 0, flat);
    for (let i = 0; i < 20000; i++) {
      const r = rnd(), x = rnd() * W, y = rnd() * H;
      if (r < 0.05) v.grab(x, y, rnd() < 0.7 ? "drag" : "turn");
      else if (r < 0.5) v.dragTo(x, y);
      else if (r < 0.55) v.release();
      else if (r < 0.65) v.zoom(0.5 + rnd(), rnd() < 0.2 ? undefined : x, y);
      else if (r < 0.7) v.orbit(rnd() - 0.5, rnd() - 0.5);
      else if (r < 0.73) v.pinch(0.8 + rnd() * 0.4, rnd() - 0.5);
      else if (r < 0.75) v.steer(Math.round(rnd() * 2 - 1), Math.round(rnd() * 2 - 1));
      v.step(DT);
      assert.ok([v.lon, v.lat, v.dist, v.bearing, v.pitch].every(Number.isFinite), `broke at step ${i}`);
      assert.ok(Math.abs(v.lat) <= Math.PI / 2 + 1e-9 && v.dist > 0 && v.dist <= v.maxDist * 1.001);
    }
  }
});
