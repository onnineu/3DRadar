import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "fr3d-"));
after(() => rmSync(dir, { recursive: true, force: true }));

await import("../server/reference-node.ts");
const { History } = await import("../server/history.ts");
const { fileArchive } = await import("../server/archive-files.ts");
const { Store } = await import("../server/store.ts");
const { parseReadsb } = await import("../server/sources/readsb.ts");
const { Player } = await import("../src/net/playback.ts");
const { get, setPlayback } = await import("../src/state.ts");

test("what was live can be recorded, restarted and played back, gaps included", async () => {
  const start = Date.now() - 60 * 60_000;
  const store = new Store(), history = new History(store, fileArchive(dir));
  const minutes = [0, 1, 2, 3, 12, 13, 40, 41]; // a gap of 9 and one of 27 minutes
  const base = Math.ceil(start / 600_000) * 600_000;
  for (const m of minutes) {
    const now = base + m * 60_000;
    store.aircraft.clear();
    store.ingest(parseReadsb({ now: Date.now(), ac: [{ hex: "461f2a", flight: "FIN5", t: "A359", lat: 60, lon: 20 - m / 10, alt_baro: 36000, gs: 480, track: 270, seen_pos: 1 }] }, 1));
    for (const a of store.aircraft.values()) a.fix = now - 1000;
    await history.record(now);
  }
  await history.flush();
  const reopened = new History(new Store(), fileArchive(dir));
  const index = reopened.index();
  assert.equal(index.chunks.flatMap((c) => c.times).length, minutes.length);

  const { gunzipSync } = await import("node:zlib");
  globalThis.fetch = (async (url: string) => {
    if (url === "/api/history") return Response.json(index);
    return new Response(new Uint8Array(gunzipSync((await reopened.chunk(url.split("/").at(-1)!))!.body)));
  }) as typeof fetch;

  const seen: [number, boolean][] = [];
  const player = new Player((a, b) => { seen.push([a.positions.get(0x461f2a)!.lon, b !== null]); assert.equal(a.identity(0x461f2a)?.callsign, "FIN5"); });
  await player.refresh();
  setPlayback({ on: true, playing: true, speed: 60, gap: false });
  await player.seek(base + 1.5 * 60_000);
  assert.ok(Math.abs(seen.at(-1)![0] - 19.9) < 1e-3 && seen.at(-1)![1], "between minute 1 and 2");
  await player.seek(base + 5 * 60_000);
  assert.equal(seen.at(-1)![1], false, "nothing is interpolated across an outage");
  assert.equal(get().playback.gap, true);
  player.step(16);
  assert.ok(player.time >= base + 12 * 60_000, "playback jumps over the outage");
  await player.seek(base + 999 * 60_000);
  assert.equal(player.time, base + 41 * 60_000, "clamped to what exists");
});
