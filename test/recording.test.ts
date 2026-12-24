import assert from "node:assert/strict";
import { test } from "node:test";
import { pack, unpack } from "../shared/recording.ts";

test("a recorded column comes back as it was, gaps included", () => {
  for (const v of [[5, 5, 5], [null, null], [null, 0], [612345, 612399, 612399, 612001], [100, null, 90, null, null, 95], [null, 7, 7], [-3, 0, 3]]) assert.deepEqual(unpack(pack(v), v.length), v);
  assert.equal(pack([1200, 1200, 1200]), 1200);
});

test("a page answers from its own files what the server would", async () => {
  const t0 = Date.UTC(2026, 11, 24, 20), times = [0, 60, 120].map((s) => t0 + s * 1000), row = (at: number, callsign: string, dest: number) => [0x461e1e, at, callsign, "OH-LXA", "A320", 0, 0, 7, dest, "2001", "Finnair", 0, 0];
  const files: Record<string, unknown> = {
    "index.json": { times, counts: [1, 2, 1], parts: [2, 1], source: "adsb.lol", cloudsAt: null, tiles: [] },
    "aircraft.json": [row(0, "FIN1", 8), row(2, "FIN2", -1), [0x1000001, 0, "", "", "", 5, 0, -1, -1, "", "", 0, 0]],
    "positions-1.json": [[0x461e1e, 0, 2, pack([601234, 602234]), pack([-249000, -249500]), pack([40, 44]), 250, pack([359, 1]), pack([null, -8]), pack([5, 9]), 2000, 0], [0x1000001, 1, 1, 10000, 20000, null, null, null, null, 30, null, 17]],
    "positions-2.json": [[0x461e1e, 0, 1, 603234, -250000, 48, 250, 1, 0, 2, 21, 0]],
  };
  const real = globalThis.fetch;
  globalThis.fetch = (async (u: string) => Response.json(files[u.split("/").at(-1)!])) as unknown as typeof fetch;
  try {
    const { answer } = await import("../src/net/recording.ts"), { decodeFrame, U16_NONE } = await import("../shared/protocol.ts");
    const index = await (await answer("/api/history")).json();
    assert.deepEqual(index.chunks.map((c: { times: number[] }) => c.times), [times.slice(0, 2), times.slice(2)]);
    const buf = await (await answer("/api/history/0")).arrayBuffer(), a = decodeFrame(buf), b = decodeFrame(buf, a.bytes);
    assert.equal(a.frame.time, times[0]);
    assert.deepEqual(a.frame.positions, [{ icao: 0x461e1e, lat: 60.1234, lon: -24.9, fix: times[0] - 5000, alt: 1000, gs: 250, track: 359, vr: null, squawk: "2000", source: 1, flags: 0 }]);
    assert.deepEqual(b.frame.positions.map((p) => [p.lat, p.alt, p.vr, p.flags]), [[60.2234, 1100, -512, 0], [1, null, null, 17]]);
    assert.equal(b.frame.identities.length, 1, "an identity is sent once per file");
    const later = decodeFrame(await (await answer("/api/history/1")).arrayBuffer()).frame.identities[0];
    assert.deepEqual([later.callsign, later.dest], ["FIN2", U16_NONE]);
    const track = await (await answer("/api/aircraft/461e1e/track")).json();
    assert.deepEqual(track.points.map((p: { t: number }) => p.t), [times[0] - 5000, times[1] - 9000, times[2] - 2000]);
    assert.equal((await answer("/api/weather/radar")).status, 404);
  } finally { globalThis.fetch = real; }
});
