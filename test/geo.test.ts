import assert from "node:assert/strict";
import { test } from "node:test";
import { bearing, distanceKm, interpolate, legMisfit, subsolar } from "../shared/geo.ts";

const HEL = [60.3172, 24.9633] as const, JFK = [40.6398, -73.7789] as const, NRT = [35.7647, 140.3863] as const, SFO = [37.619, -122.375] as const;

test("great-circle distance and bearing", () => {
  assert.ok(Math.abs(distanceKm(...HEL, ...JFK) - 6600) < 30);
  assert.ok(Math.abs(bearing(0, 0, 0, 10) - 90) < 1e-9);
  assert.ok(Math.abs(bearing(0, 0, -10, 0) - 180) < 1e-9);
});

test("interpolation crosses the antimeridian the short way", () => {
  const [lat, lon] = interpolate(...NRT, ...SFO, 0.5);
  assert.ok(lat > 45 && Math.abs(lon) > 150, `${lat},${lon}`);
  const half = distanceKm(...NRT, lat, lon);
  assert.ok(Math.abs(half * 2 - distanceKm(...NRT, ...SFO)) < 1);
});

test("the sun is overhead where it should be", () => {
  const [lat, lon] = subsolar(Date.UTC(2026, 5, 21, 12));
  assert.ok(Math.abs(lat - 23.44) < 0.05 && Math.abs(lon) < 1.5, `${lat},${lon}`);
  assert.ok(Math.abs(subsolar(Date.UTC(2026, 11, 21, 0))[0] + 23.44) < 0.05);
});

test("a route is only believed when the aircraft is near it", () => {
  assert.ok(legMisfit(...interpolate(...HEL, ...JFK, 0.4), ...HEL, ...JFK) < 1);
  assert.ok(legMisfit(-33, 151, ...HEL, ...JFK) >= 1);
});
