import { U16_NONE } from "../shared/protocol.ts";
import { bearing, legMisfit } from "../shared/geo.ts";

/*
 * Lookup tables, filled in once by the host: reference-node.ts reads them from disk,
 * cloud/worker.ts from its static files.
 */

type AirportRow = [string, string, string, string, string, number, number, number, number];
export let airports: AirportRow[] = [];
export let airlines: Record<string, [string, string]> = {};
export let types: Record<string, [string, string, string, string]> = {};
export const airportIndex = new Map<string, number>();
const iataToIcao = new Map<string, string>();

/** Sorted text blob searched in place: hundreds of thousands of rows without a Map of small strings. */
class SortedLines {
  private buf: Buffer;
  private starts: Uint32Array;
  constructor(text: Buffer, private sep: number) {
    this.buf = text;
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

let routeTable: SortedLines | null = null;
let registryTable: SortedLines | null = null;
let registryRow: ((hex: string) => Promise<string | null>) | null = null;
let fleetOrder: string[] | null = null;

export interface ReferenceData {
  airports: AirportRow[];
  airlines: typeof airlines;
  types: typeof types;
  /** Uncompressed "CALLSIGN ICAO-ICAO" lines, sorted. */
  routes: Buffer;
  /** Uncompressed registry lines, sorted. Hosts short of memory leave it out and give `registryRow` instead. */
  registry?: Buffer;
  registryRow?: (hex: string) => Promise<string | null>;
  /** Aircraft types by fleet size; counted from the registry when missing. */
  fleetOrder?: string[];
}

export function setReference(d: ReferenceData) {
  airports = d.airports;
  airlines = d.airlines;
  types = d.types;
  airportIndex.clear();
  airports.forEach((a, i) => airportIndex.set(a[0], i));
  iataToIcao.clear();
  for (const [icao, [, iata]] of Object.entries(airlines)) if (iata && !iataToIcao.has(iata)) iataToIcao.set(iata, icao);
  routeTable = new SortedLines(d.routes, 32);
  registryTable = d.registry ? new SortedLines(d.registry, 59) : null;
  registryRow = d.registryRow ?? null;
  fleetOrder = d.fleetOrder ?? null;
}

export const datasetSizes = () => ({ routes: routeTable?.size ?? 0, registry: registryTable?.size ?? 0 });

export const typesByFleetSize = () => (fleetOrder ??= registryTable ? [...registryTable.count(2)].sort((a, b) => b[1] - a[1]).map(([t]) => t) : []);

export interface RegistryEntry { reg: string; type: string; military: boolean; privacy: boolean; year: string; operator: string }

/** Immediate lookup for incoming positions. Null when the table is not held in memory; the feeds carry type and registration too. */
export function lookupRegistry(hex: string): RegistryEntry | null {
  return parseRow(registryTable?.find(hex.toUpperCase()) ?? null);
}

/** Lookup for one aircraft someone asked about, from wherever the host keeps the registry. */
export async function findRegistry(hex: string): Promise<RegistryEntry | null> {
  return registryTable ? lookupRegistry(hex) : parseRow((await registryRow?.(hex.toUpperCase())) ?? null);
}

function parseRow(row: string | null): RegistryEntry | null {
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
  const row = key ? (routeTable?.find(key) ?? null) : null;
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
