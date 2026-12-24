import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { U16_NONE } from "../shared/protocol.ts";
import { bearing, legMisfit } from "../shared/geo.ts";
import { ROOT } from "./config.ts";

const json = (n: string) => JSON.parse(readFileSync(join(ROOT, "public/ref", n), "utf8"));

type AirportRow = [string, string, string, string, string, number, number, number, number];
export const airports: AirportRow[] = json("airports.json").airports;
export const airlines: Record<string, [string, string]> = json("airlines.json");
export const types: Record<string, [string, string, string, string]> = json("types.json");

export const airportIndex = new Map<string, number>();
airports.forEach((a, i) => airportIndex.set(a[0], i));

const iataToIcao = new Map<string, string>();
for (const [icao, [, iata]] of Object.entries(airlines)) if (iata && !iataToIcao.has(iata)) iataToIcao.set(iata, icao);

/** Sorted text blob searched in place: hundreds of thousands of rows without a Map of small strings. */
class SortedLines {
  private buf: Buffer;
  private starts: Uint32Array;
  constructor(file: string, private sep: number) {
    this.buf = gunzipSync(readFileSync(join(ROOT, "data", file)));
    let n = 1;
    for (const b of this.buf) if (b === 10) n++;
    this.starts = new Uint32Array(n + 1);
    let k = 1;
    for (let i = 0; i < this.buf.length; i++) if (this.buf[i] === 10) this.starts[k++] = i + 1;
    this.starts[n] = this.buf.length + 1;
  }
  get size() { return this.starts.length - 1; }
  /** Tally one column. Only used once, at start-up. */
  count(column: number): Map<string, number> {
    const out = new Map<string, number>();
    for (let i = 0; i < this.size; i++) {
      let s = this.starts[i];
      const e = this.starts[i + 1] - 1;
      for (let c = 0; c < column && s > 0; c++) s = this.buf.indexOf(this.sep, s) + 1;
      const v = this.buf.toString("latin1", s, Math.min(e, this.buf.indexOf(this.sep, s)));
      if (v) out.set(v, (out.get(v) ?? 0) + 1);
    }
    return out;
  }
  find(key: string): string | null {
    let lo = 0, hi = this.size - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const s = this.starts[mid], e = this.starts[mid + 1] - 1;
      const sep = this.buf.indexOf(this.sep, s);
      const k = this.buf.toString("latin1", s, sep < 0 || sep > e ? e : sep);
      if (k === key) return this.buf.toString("utf8", s, e);
      if (k < key) lo = mid + 1;
      else hi = mid - 1;
    }
    return null;
  }
}

const routeTable = new SortedLines("routes.txt.gz", 32);
const registryTable = new SortedLines("registry.csv.gz", 59);
export const datasetSizes = { routes: routeTable.size, registry: registryTable.size };

export const typesByFleetSize = () => [...registryTable.count(2)].sort((a, b) => b[1] - a[1]).map(([t]) => t);

export interface RegistryEntry { reg: string; type: string; military: boolean; privacy: boolean; year: string; operator: string }

export function lookupRegistry(hex: string): RegistryEntry | null {
  const row = registryTable.find(hex.toUpperCase());
  if (!row) return null;
  const [, reg, type, flags, year, operator] = row.split(";");
  // tar1090-db flag positions: military, interesting, PIA, LADD.
  return { reg, type, military: flags[0] === "1", privacy: flags[2] === "1" || flags[3] === "1", year, operator };
}

/** Same normalisation the route database uses: IATA prefix to ICAO, leading zeros dropped. */
export function normaliseCallsign(cs: string): string | null {
  const m = /^([A-Z]{3}|[A-Z]{2}|[A-Z][0-9]|[0-9][A-Z])(\d[A-Z0-9]*)$/.exec(cs);
  if (!m) return null;
  const code = m[1].length === 2 ? iataToIcao.get(m[1]) : m[1];
  if (!code) return null;
  let number = m[2].replace(/^0+/, "");
  if (!/^\d/.test(number)) number = "0" + number;
  return code + number;
}

export interface Route { chain: number[]; leg: number; plausible: boolean }

const routeCache = new Map<string, number[] | null>();
export function routeChain(callsign: string): number[] | null {
  const hit = routeCache.get(callsign);
  if (hit !== undefined) return hit;
  const key = normaliseCallsign(callsign);
  const row = key ? routeTable.find(key) : null;
  const chain = row ? row.slice(row.indexOf(" ") + 1).split("-").map((c) => airportIndex.get(c) ?? U16_NONE) : null;
  const ok = chain && chain.length > 1 && !chain.includes(U16_NONE) ? chain : null;
  if (routeCache.size > 60000) routeCache.clear();
  routeCache.set(callsign, ok);
  return ok;
}

/** Pick the leg the aircraft is most likely flying, and say whether the match is believable at all. */
export function resolveRoute(callsign: string, lat: number, lon: number, track: number | null): Route | null {
  const chain = routeChain(callsign);
  if (!chain) return null;
  let leg = 0, best = Infinity;
  for (let i = 0; i < chain.length - 1; i++) {
    const a = airports[chain[i]], b = airports[chain[i + 1]];
    let cost = legMisfit(lat, lon, a[5], a[6], b[5], b[6]);
    if (track !== null) {
      // Heading breaks ties between out-and-back legs; it cannot rescue a bad position match.
      const off = Math.abs(((bearing(lat, lon, b[5], b[6]) - track + 540) % 360) - 180);
      cost += off / 400;
    }
    if (cost < best) { best = cost; leg = i; }
  }
  const a = airports[chain[leg]], b = airports[chain[leg + 1]];
  return { chain, leg, plausible: legMisfit(lat, lon, a[5], a[6], b[5], b[6]) < 1 };
}
