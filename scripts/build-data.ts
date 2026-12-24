/**
 * Compiles public aviation datasets into the compact files the app ships with.
 *
 *   npm run data                 download everything and rebuild
 *   npm run data -- --src <dir>  use already-downloaded sources in <dir>
 *
 * Nothing here is live data. Live positions come only from the sources in server/sources.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { gunzipSync, gzipSync } from "node:zlib";
import { feature, mesh } from "topojson-client";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REF = join(ROOT, "public/ref");
const DATA = join(ROOT, "data");
const require = createRequire(import.meta.url);
const RAW = "https://raw.githubusercontent.com";

const SOURCES: Record<string, string> = {
  "airports.csv": `${RAW}/davidmegginson/ourairports-data/main/airports.csv`,
  "runways.csv": `${RAW}/davidmegginson/ourairports-data/main/runways.csv`,
  "countries.csv": `${RAW}/davidmegginson/ourairports-data/main/countries.csv`,
  "aircraft.csv.gz": `${RAW}/wiedehopf/tar1090-db/csv/aircraft.csv.gz`,
  "types2.js": `${RAW}/wiedehopf/tar1090-db/master/db/icao_aircraft_types2.js`,
  "fir.geojson": `${RAW}/vatsimnetwork/vatspy-data-project/master/Boundaries.geojson`,
  "VATSpy.dat": `${RAW}/vatsimnetwork/vatspy-data-project/master/VATSpy.dat`,
};

async function sourceDir(): Promise<string> {
  const flag = process.argv.indexOf("--src");
  const dir = flag > 0 ? process.argv[flag + 1] : mkdtempSync(join(tmpdir(), "fr3d-"));
  mkdirSync(dir, { recursive: true });
  for (const [name, url] of Object.entries(SOURCES)) {
    if (existsSync(join(dir, name))) continue;
    process.stdout.write(`fetch ${name}\n`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    writeFileSync(join(dir, name), Buffer.from(await res.arrayBuffer()));
  }
  if (!existsSync(join(dir, "vrs")))
    execFileSync("git", ["clone", "-q", "--depth", "1", "https://github.com/vradarserver/standing-data", join(dir, "vrs")]);
  return dir;
}

function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  text = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (c !== "\r") cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const head = rows.shift()!;
  return rows.filter((r) => r.length > 1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else yield p;
  }
}

const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;

/** Douglas–Peucker on lon/lat degrees. */
function simplify(pts: number[][], tol: number): number[][] {
  if (pts.length < 4) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  // Closed rings: split at the farthest point so the base segment is not degenerate.
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const [ax, ay] = pts[a];
    const [bx, by] = pts[b];
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    let best = -1, idx = -1;
    for (let i = a + 1; i < b; i++) {
      const px = pts[i][0] - ax, py = pts[i][1] - ay;
      const t = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
      const d = (px - t * dx) ** 2 + (py - t * dy) ** 2;
      if (d > best) { best = d; idx = i; }
    }
    if (best > tol * tol) { keep[idx] = 1; stack.push([a, idx], [idx, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

/** Organisations only: the public registers also list private individuals, whose names we do not ship. */
const ORG = /\b(INC|LLC|L\.L\.C|CORP|CORPORATION|LTD|LIMITED|CO|COMPANY|LP|LLP|PLC|GMBH|AG|SA|S\.A|BV|AB|AS|OY|PTY|BANK|AIRLINES?|AIRWAYS?|AVIATION|AIR|AIRCRAFT|AERO|HELICOPTERS?|FLIGHT|FLYING|CLUB|UNIVERSITY|COLLEGE|DEPT|DEPARTMENT|STATE|COUNTY|CITY|POLICE|SHERIFF|ARMY|NAVY|FORCE|GUARD|GOVERNMENT|FEDERAL|NATIONAL|EXPRESS|CARGO|LEASING|HOLDINGS?|SERVICES?|GROUP|PARTNERS|ENTERPRISES|HOSPITAL|MEDICAL|RESCUE|PATROL)\b/;
const orgOnly = (name: string) => {
  const n = name.trim();
  return n && !/CANCELLED|NOT ASSIGNED|FAMILY/.test(n.toUpperCase()) && ORG.test(n.toUpperCase()) ? n : "";
};
const titleCase = (s: string) =>
  s === s.toUpperCase()
    ? s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace(/\b(Llc|Inc|Usa|Na|Lp|Llp|Plc|Ii|Iii|Ups|Us)\b/g, (m) => (m === "Inc" ? m : m.toUpperCase()))
    : s;

async function main() {
  const src = await sourceDir();
  mkdirSync(REF, { recursive: true });
  mkdirSync(DATA, { recursive: true });
  const read = (n: string) => readFileSync(join(src, n), "utf8");
  const put = (dir: string, name: string, body: string | Buffer) => {
    writeFileSync(join(dir, name), body);
    console.log(`${name.padEnd(22)} ${(Buffer.byteLength(body as string) / 1024).toFixed(0)} KB`);
  };

  // Routes (VRS standing data, CC0): callsign -> airport chain.
  const routes = new Map<string, string>();
  const used = new Set<string>();
  for (const file of walk(join(src, "vrs/routes/schema-01"))) {
    if (!file.endsWith(".csv")) continue;
    for (const line of readFileSync(file, "utf8").replace(/^\uFEFF/, "").split("\n").slice(1)) {
      const f = line.trim().split(",");
      if (f.length < 5 || !f[4]) continue;
      routes.set(f[0], f[4]);
      for (const a of f[4].split("-")) used.add(a);
    }
  }

  // Airports (OurAirports, public domain).
  const countries = Object.fromEntries(parseCsv(read("countries.csv")).map((c) => [c.code, c.name]));
  const vrsAirports = new Map(
    [...walk(join(src, "vrs/airports/schema-01"))].filter((f) => f.endsWith(".csv")).flatMap((f) => parseCsv(readFileSync(f, "utf8"))).map((a) => [a.Code, a]),
  );
  const SIZE: Record<string, number> = { large_airport: 3, medium_airport: 2, small_airport: 1, seaplane_base: 1 };
  type Airport = [string, string, string, string, string, number, number, number, number];
  const airports: Airport[] = [];
  const refToIdx = new Map<string, number>();
  const known = new Set<string>();
  const seen = parseCsv(read("airports.csv")).filter((a) => SIZE[a.type] && a.latitude_deg);
  for (const a of seen) {
    const code = a.icao_code || a.gps_code || a.ident;
    const size = SIZE[a.type];
    const wanted = size >= 2 || a.scheduled_service === "yes" || a.iata_code || used.has(code) || used.has(a.iata_code);
    if (!wanted || known.has(code)) continue;
    known.add(code);
    airports.push([code, a.iata_code, a.name, a.municipality, a.iso_country, round(+a.latitude_deg, 5), round(+a.longitude_deg, 5), Math.round(+a.elevation_ft || 0), size]);
  }
  const iatas = new Set(airports.map((a) => a[1]).filter(Boolean));
  for (const code of used) {
    if (known.has(code) || iatas.has(code)) continue;
    const v = vrsAirports.get(code);
    if (!v || !v.Latitude) continue;
    known.add(code);
    airports.push([code, v.IATA || "", v.Name, v.Location || "", v.CountryISO2 || "", round(+v.Latitude, 5), round(+v.Longitude, 5), Math.round(+v.AltitudeFeet || 0), 1]);
  }
  airports.sort((a, b) => b[8] - a[8] || (a[0] < b[0] ? -1 : 1));
  airports.forEach((a, i) => refToIdx.set(a[0], i));
  put(REF, "airports.json", JSON.stringify({ countries, airports }));

  // Runways for airports we ship.
  const identToCode = new Map(seen.map((a) => [a.ident, a.icao_code || a.gps_code || a.ident]));
  const runways: Record<number, (number | string)[][]> = {};
  for (const r of parseCsv(read("runways.csv"))) {
    const idx = refToIdx.get(identToCode.get(r.airport_ident) ?? "");
    if (idx === undefined || r.closed === "1" || !r.le_latitude_deg || !r.he_latitude_deg) continue;
    (runways[idx] ??= []).push([
      round(+r.le_latitude_deg, 5), round(+r.le_longitude_deg, 5), round(+r.he_latitude_deg, 5), round(+r.he_longitude_deg, 5),
      Math.round(+r.length_ft || 0), Math.round(+r.width_ft || 100), r.le_ident, r.he_ident, r.surface.slice(0, 12),
    ]);
  }
  put(REF, "runways.json", JSON.stringify(runways));

  // Airlines.
  const airlines: Record<string, [string, string]> = {};
  for (const a of parseCsv(readFileSync(join(src, "vrs/airlines/schema-01/airlines.csv"), "utf8")))
    if (a.ICAO) airlines[a.ICAO] = [a.Name.replace(/&amp;/g, "&"), a.IATA];
  put(REF, "airlines.json", JSON.stringify(airlines));

  // Aircraft type designators, with manufacturer and model split where VRS provides them.
  const models = new Map<string, [string, string]>();
  for (const file of walk(join(src, "vrs/model-type/schema-01"))) {
    if (!file.endsWith(".csv")) continue;
    for (const m of parseCsv(readFileSync(file, "utf8")))
      if (m.ICAO && (!models.has(m.ICAO) || m.IsActive === "1") && !models.has(m.ICAO)) models.set(m.ICAO, [m.Manufacturer, m.Model]);
  }
  const desc: Record<string, [string, string, string]> = JSON.parse(gunzipSync(readFileSync(join(src, "types2.js"))).toString("utf8"));
  const CASE: Record<string, string> = { ATR: "ATR", AIRBUS: "Airbus", BOEING: "Boeing", EMBRAER: "Embraer" };
  const types: Record<string, [string, string, string, string]> = {};
  for (const [code, [full, shape, wake]] of Object.entries(desc)) {
    const m = models.get(code);
    const [first, ...rest] = full.split(" ");
    const fromDesc: [string, string] = [CASE[first] ?? titleCase(first), rest.join(" ")];
    const maker = m && full.toUpperCase().startsWith(m[0].toUpperCase()) ? m[0] : fromDesc[0];
    const model = m && full.toUpperCase().startsWith(m[0].toUpperCase()) ? full.slice(m[0].length).trim() : fromDesc[1];
    types[code] = [maker, model.replace(/^-/, "").replace(/\bA-(\d{3})/, "A$1"), shape, wake];
  }
  put(REF, "types.json", JSON.stringify(types));

  // FIR boundaries (VATSpy project, CC BY-SA 4.0). Sub-sectors ("EGTT-N") are dropped.
  const firNames = new Map<string, string>();
  const dat = read("VATSpy.dat");
  for (const line of dat.slice(dat.indexOf("[FIRs]"), dat.indexOf("[UIRs]")).split("\n")) {
    const f = line.trim().split("|");
    if (f.length >= 4 && !line.startsWith(";") && !firNames.has(f[3])) firNames.set(f[3], f[1]);
  }
  const firs: { id: string; name: string; oceanic: boolean; label: [number, number]; rings: number[][] }[] = [];
  for (const f of JSON.parse(read("fir.geojson")).features) {
    if (f.properties.id.includes("-")) continue;
    const rings: number[][] = [];
    for (const poly of f.geometry.coordinates)
      for (const ring of poly) {
        const s = simplify(ring, 0.02);
        if (s.length > 3) rings.push(s.flatMap((p) => [round(p[0], 3), round(p[1], 3)]));
      }
    firs.push({ id: f.properties.id, name: firNames.get(f.properties.id) ?? f.properties.id, oceanic: f.properties.oceanic === "1", label: [+f.properties.label_lon, +f.properties.label_lat], rings });
  }
  put(REF, "fir.json", JSON.stringify(firs));

  // Coastlines and borders (Natural Earth via world-atlas, public domain).
  const flat = (lines: number[][][], tol: number) =>
    lines.map((l) => simplify(l, tol).flatMap((p) => [round(p[0], 3), round(p[1], 3)])).filter((l) => l.length >= 4);
  const land = JSON.parse(readFileSync(require.resolve("world-atlas/land-50m.json"), "utf8"));
  const world = JSON.parse(readFileSync(require.resolve("world-atlas/countries-50m.json"), "utf8"));
  const coast = mesh(land, land.objects.land).coordinates as number[][][];
  const borders = mesh(world, world.objects.countries, (a, b) => a !== b).coordinates as number[][][];
  void feature;
  put(REF, "lines.json", JSON.stringify({ coast: flat(coast, 0.03), borders: flat(borders, 0.03) }));

  // Routes keyed by callsign, only chains whose airports we can place on the map.
  const byIata = new Map(airports.filter((a) => a[1]).map((a) => [a[1], a[0]]));
  const lines: string[] = [];
  for (const [cs, chain] of routes) {
    const codes = chain.split("-").map((c) => (known.has(c) ? c : byIata.get(c)));
    if (codes.length > 1 && codes.every(Boolean)) lines.push(`${cs} ${codes.join("-")}`);
  }
  lines.sort();
  put(DATA, "routes.txt.gz", gzipSync(lines.join("\n"), { level: 9 }));
  console.log(`  ${lines.length} of ${routes.size} routes kept`);

  // Aircraft registry, sorted by hex so the server can binary-search it without building a huge Map.
  const operators = new Map<string, string>();
  for (const file of walk(join(src, "vrs/aircraft/schema-01"))) {
    if (!file.endsWith(".csv")) continue;
    for (const a of parseCsv(readFileSync(file, "utf8"))) if (a.Operator && a.IsPrivateOperator !== "1") operators.set(a.ICAO.toUpperCase(), a.Operator);
  }
  const registry: string[] = [];
  for (const line of gunzipSync(readFileSync(join(src, "aircraft.csv.gz"))).toString("utf8").split("\n")) {
    const f = line.split(";");
    if (f.length < 7 || !/^[0-9A-F]{6}$/.test(f[0])) continue;
    const op = operators.get(f[0]) ?? titleCase(orgOnly(f[6]));
    registry.push([f[0], f[1], f[2], f[3].replace(/0+$/, ""), f[5], op].join(";"));
  }
  registry.sort();
  put(DATA, "registry.csv.gz", gzipSync(registry.join("\n"), { level: 9 }));
  console.log(`  ${registry.length} aircraft, ${airports.length} airports, ${Object.keys(airlines).length} airlines, ${firs.length} FIRs`);
}

main().catch((e) => { console.error(e); process.exit(1); });
