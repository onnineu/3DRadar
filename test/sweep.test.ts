import assert from "node:assert/strict";
import { test } from "node:test";
import { distanceKm } from "../shared/geo.ts";
import type { Aircraft } from "../shared/protocol.ts";
import { CIRCLE_NM, Sweep } from "../server/sweep.ts";

const plane = (lat: number, lon: number, fix: number) => ({ lat, lon, fix, flags: 0 }) as Aircraft;

test("the circles leave no holes between 84 south and 84 north", () => {
  const s = new Sweep();
  for (let lat = -84; lat <= 84; lat += 1.7)
    for (let lon = -180; lon < 180; lon += 1.7) {
      const near = Math.min(...s.cells.map((c) => (Math.abs(c.lat - lat) > 6 ? 1e9 : distanceKm(c.lat, c.lon, lat, lon))));
      assert.ok(near <= CIRCLE_NM * 1.852, `${lat},${lon} is ${near.toFixed(0)} km from the nearest centre`);
    }
});

test("goes where the most aircraft have waited longest, and not back to what it cannot see", () => {
  const s = new Sweep();
  for (const c of s.cells) { c.found = 0; c.last = 1; }
  const now = 1e12;
  const europe = Array.from({ length: 50 }, () => plane(50, 8, now - 60_000)), pacific = [plane(20, -160, now - 200_000)];
  const first = s.next([...pacific, ...europe], [], now);
  assert.ok(distanceKm(first.lat, first.lon, 50, 8) < 470);
  // Nothing changed after the visit, so this network does not hear them: the lone aircraft is next.
  const second = s.next([...pacific, ...europe], [], now + 1250);
  assert.ok(distanceKm(second.lat, second.lon, 20, -160) < 470, `${second.lat},${second.lon}`);
});

test("someone watching a region gets it refreshed sooner", () => {
  const s = new Sweep();
  for (const c of s.cells) { c.found = 0; c.last = 1; }
  const now = 1e12;
  const list = [...Array.from({ length: 20 }, () => plane(50, 8, now - 60_000)), ...Array.from({ length: 10 }, () => plane(-34, 151, now - 60_000))];
  const c = s.next(list, [{ lat: -34, lon: 151, km: 900 }], now);
  assert.ok(c.lat < 0);
});
