// Builds dist-page/: the app as plain files with a recording inside, for places where a page may not contact any
// server. Everything comes from a running copy of the app, so let that record for as long as the page should last:
//   npm run build:page -- http://localhost:8080
// To put changed code around the recording that is already in dist-page/:
//   npm run build:page -- --keep
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build, type Plugin } from "vite";
import "../server/reference-node.ts";
import { lookupRegistry, resolveRoute } from "../server/reference.ts";
import { Category, FLAG_PRIVACY, Source, U16_NONE, decodeFrame, icaoHex, type HistoryIndex, type Identity, type Position } from "../shared/protocol.ts";
import { UNIT, pack, type AircraftRow, type PositionRow, type RecordingIndex } from "../shared/recording.ts";

const PART = 5, MAX_FILE = 30e6;
const root = join(import.meta.dirname, ".."), out = join(root, "dist-page"), cache = join(root, "data/tile-cache/page");
const from = process.argv[2] ?? "http://localhost:8080";
if (from === "--keep") {
  if (!existsSync(join(out, "recording/index.json"))) throw new Error("dist-page/ has no recording to keep");
  rmSync(join(out, "assets"), { recursive: true, force: true });
  await buildApp();
  process.exit();
}
const ask = async (path: string) => { const r = await fetch(from + path); if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`); return r; };
const rows = (list: unknown[]) => `[\n${list.map((x) => JSON.stringify(x)).join(",\n")}\n]\n`;

/* ---------- The recording ---------- */

interface Snap { time: number; positions: Map<number, Position> }
const snaps: Snap[] = [], aircraft: AircraftRow[] = [], known = new Map<number, string>();

function describe(d: Identity, at: number, p: Position | undefined) {
  const key = `${d.callsign}|${d.reg}|${d.type}|${d.category}|${d.icon}|${d.origin}|${d.dest}`;
  if (known.get(d.icao) === key) return;
  known.set(d.icao, key);
  const reg = d.icao < 0x1000000 ? lookupRegistry(icaoHex(d.icao)) : null;
  const privacy = Boolean((p && p.flags & FLAG_PRIVACY) || reg?.privacy);
  const chain = p && d.callsign ? resolveRoute(d.callsign, p.lat, p.lon, p.track)?.chain : null;
  const airport = (i: number) => (i === U16_NONE ? -1 : i);
  // Owners of private or privacy-listed aircraft are left out, as in the app itself.
  aircraft.push([d.icao, at, d.callsign, d.reg, d.type, d.category, d.icon, airport(d.origin), airport(d.dest), reg?.year ?? "", privacy || d.category === Category.Private ? "" : (reg?.operator ?? ""), privacy ? 1 : 0, chain && chain.length > 2 ? chain : 0]);
}

for (const c of ((await (await ask("/api/history")).json()) as HistoryIndex).chunks) {
  const buf = await (await ask(`/api/history/${c.id}`)).arrayBuffer();
  for (let o = 0; o < buf.byteLength; ) {
    const { frame, bytes } = decodeFrame(buf, o);
    o += bytes;
    // Only adsb.lol's licence lets a recording be passed on.
    const positions = new Map(frame.positions.filter((p) => p.source === Source.AdsbLol).map((p) => [p.icao, p]));
    if (!positions.size) continue;
    for (const d of frame.identities) if (positions.has(d.icao)) describe(d, snaps.length, positions.get(d.icao));
    snaps.push({ time: frame.time, positions });
  }
}
if (snaps.length < 2) throw new Error(`${from} has recorded ${snaps.length} snapshots with adsb.lol positions; at least two are needed`);

const files = new Map<string, string | Uint8Array>();
const parts: number[] = [];
for (let s = 0; s < snaps.length; s += PART) {
  const group = snaps.slice(s, s + PART), list: PositionRow[] = [];
  for (const icao of new Set(group.flatMap((g) => [...g.positions.keys()]))) {
    const first = group.findIndex((g) => g.positions.has(icao)), last = group.findLastIndex((g) => g.positions.has(icao));
    const seen = group.slice(first, last + 1), col = (f: (p: Position, t: number) => number | null) => pack(seen.map((g) => { const p = g.positions.get(icao); return p ? f(p, g.time) : null; }));
    const whole = (v: number | null, step = 1) => (v === null ? null : Math.round(v / step));
    list.push([icao, first, seen.length,
      col((p) => whole(p.lat, UNIT.degree)), col((p) => whole(p.lon, UNIT.degree)), col((p) => whole(p.alt, UNIT.alt)), col((p) => whole(p.gs)), col((p) => whole(p.track)),
      col((p) => whole(p.vr, UNIT.climb)), col((p, t) => whole(t - p.fix, 1000)), col((p) => (p.squawk === null ? null : +p.squawk)), col((p) => p.flags)]);
  }
  parts.push(group.length);
  files.set(`recording/positions-${parts.length}.json`, rows(list));
}
files.set("recording/aircraft.json", rows(aircraft));

/* ---------- Weather and clouds of the same time ---------- */

const optional = async <T>(what: string, load: () => Promise<T>) => { try { return await load(); } catch (e) { console.warn(`without ${what}: ${(e as Error).message}`); return null; } };
const metars = await optional("weather reports", async () => (await ask("/api/weather/metars")).json() as Promise<{ at: number; metars: unknown[] }>);
if (metars) files.set("recording/metars.json", JSON.stringify(metars));
const sigmets = await optional("hazard areas", async () => (await ask("/api/weather/sigmets")).text());
if (sigmets) files.set("recording/sigmets.json", sigmets);
const cloudsAt = await optional("satellite clouds", async () => {
  files.set("recording/clouds.jpg", new Uint8Array(await (await ask("/api/clouds.jpg")).arrayBuffer()));
  return Date.now();
});

/* ---------- Map pictures: NASA Blue Marble, sharper where most of the traffic is ---------- */

const EDGE = Math.PI * 6378137, tiles: { z: number; x: number; y: number }[] = [];
for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) tiles.push({ z: 3, x, y });
// Columns and rows of 11.25 degrees: Europe, North America, the Middle East to East Asia.
for (const [x0, x1, y0, y1] of [[15, 18, 7, 12], [4, 10, 10, 13], [19, 28, 10, 13]]) for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) tiles.push({ z: 5, x, y });
mkdirSync(cache, { recursive: true });
const queue = [...tiles];
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let t = queue.shift(); t; t = queue.shift()) {
    const name = `${t.z}-${t.x}-${t.y}.jpg`, path = join(cache, name), side = (2 * EDGE) / 2 ** t.z, west = t.x * side - EDGE, north = EDGE - t.y * side;
    if (!existsSync(path)) {
      const r = await fetch(`https://gibs.earthdata.nasa.gov/wms/epsg3857/best/wms.cgi?SERVICE=WMS&REQUEST=GetMap&VERSION=1.3.0&LAYERS=BlueMarble_ShadedRelief_Bathymetry&STYLES=&CRS=EPSG:3857&BBOX=${west},${north - side},${west + side},${north}&WIDTH=1024&HEIGHT=1024&FORMAT=image/jpeg`, { signal: AbortSignal.timeout(60_000) });
      if (!r.ok || !r.headers.get("content-type")?.startsWith("image/")) throw new Error(`map picture ${name}: HTTP ${r.status}`);
      writeFileSync(path, new Uint8Array(await r.arrayBuffer()));
    }
    files.set(`tiles/${name}`, readFileSync(path));
  }
}));

files.set("recording/index.json", JSON.stringify({
  times: snaps.map((s) => s.time), counts: snaps.map((s) => s.positions.size), parts, source: "adsb.lol",
  cloudsAt, tiles: tiles.map((t) => `${t.z}/${t.x}/${t.y}`),
} satisfies RecordingIndex));

/* ---------- The app ---------- */

async function buildApp() {
  const about = "A 3D globe with real aircraft on it, in the manner of a flight radar. It plays back a recording of positions that thousands of aircraft broadcast over about an hour; it is not live. Turn and zoom the globe, or unroll it into a flat map, search for a flight, airline or airport, open an aircraft to see its route, height and speed, follow it, switch map layers, and move along the timeline. Dark night-sky look with glowing city lights.";
  const page: Plugin = {
    name: "page",
    enforce: "pre",
    // Fonts travel inside the style sheet, in one format.
    transform: (code, id) => (id.includes("@fontsource") ? code.replace(/,\s*url\([^)]*\.woff\)\s*format\(['"]woff['"]\)/g, "") : undefined),
    transformIndexHtml: { order: "pre", handler: (html) => html.replace(", viewport-fit=cover", "").replace("Live aircraft positions worldwide", "Recorded aircraft positions").replace("</title>", `</title>\n    <meta name="claude:search" content="${about}" />`) },
  };
  process.env.VITE_RECORDING = "1";
  await build({ root, base: "./", logLevel: "warn", plugins: [page], build: { outDir: out, emptyOutDir: false, assetsInlineLimit: (path) => path.endsWith(".woff2") } });
}

rmSync(out, { recursive: true, force: true });
await buildApp();
for (const [name, body] of files) {
  if (body.length > MAX_FILE) throw new Error(`${name} is too large`);
  mkdirSync(join(out, name, ".."), { recursive: true });
  writeFileSync(join(out, name), body);
}
const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`, size = (p: string) => [...files].filter(([n]) => n.startsWith(p)).reduce((s, [, b]) => s + b.length, 0);
console.log(`dist-page: ${snaps.length} snapshots from ${new Date(snaps[0].time).toISOString()} to ${new Date(snaps.at(-1)!.time).toISOString()}, ${aircraft.length} aircraft rows; recording ${mb(size("recording/"))}, map ${mb(size("tiles/"))}`);
