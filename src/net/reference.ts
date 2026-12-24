import { useSyncExternalStore } from "react";
import { file } from "./edition.ts";
import { normalizeText } from "./text.ts";

export interface Airport { idx: number; icao: string; iata: string; name: string; city: string; country: string; lat: number; lon: number; elev: number; size: number; hay: string }
export interface AircraftType { maker: string; model: string; shape: string; wake: string }
/** [leLat, leLon, heLat, heLon, length ft, width ft, leIdent, heIdent, surface] */
export type Runway = [number, number, number, number, number, number, string, string, string];

/** Static reference tables, loaded once. */
export const ref = {
  airports: [] as Airport[],
  byCode: new Map<string, Airport>(),
  countries: {} as Record<string, string>,
  airlines: {} as Record<string, [string, string]>,
  iataAirline: new Map<string, string[]>(),
  types: {} as Record<string, AircraftType>,
  runways: null as Record<string, Runway[]> | null,
  ready: false,
};

const listeners = new Set<() => void>();
export const useReference = () => useSyncExternalStore((f) => (listeners.add(f), () => listeners.delete(f)), () => ref.ready);

const json = async <T,>(name: string): Promise<T> => {
  const r = await fetch(file(`ref/${name}`));
  if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`);
  return r.json();
};

export async function loadReference() {
  const [a, l, t] = await Promise.all([
    json<{ countries: Record<string, string>; airports: [string, string, string, string, string, number, number, number, number][] }>("airports.json"),
    json<Record<string, [string, string]>>("airlines.json"),
    json<Record<string, [string, string, string, string]>>("types.json"),
  ]);
  ref.countries = a.countries;
  ref.airports = a.airports.map(([icao, iata, name, city, country, lat, lon, elev, size], idx) => ({ idx, icao, iata, name, city, country, lat, lon, elev, size, hay: normalizeText(`${name} ${city} ${a.countries[country] ?? ""}`) }));
  for (const p of ref.airports) {
    ref.byCode.set(p.icao, p);
    if (p.iata && !ref.byCode.has(p.iata)) ref.byCode.set(p.iata, p);
  }
  ref.airlines = l;
  for (const [icao, [, iata]] of Object.entries(l)) if (iata) ref.iataAirline.set(iata, [...(ref.iataAirline.get(iata) ?? []), icao]);
  ref.types = Object.fromEntries(Object.entries(t).map(([k, [maker, model, shape, wake]]) => [k, { maker, model, shape, wake }]));
  ref.ready = true;
  listeners.forEach((f) => f());
}

let runwayLoad: Promise<void> | null = null;
export const loadRunways = () => (runwayLoad ??= json<Record<string, Runway[]>>("runways.json").then((r) => { ref.runways = r; }, () => { runwayLoad = null; }));

export const airportCode = (a: Airport) => a.iata || a.icao;

/** Airline of an ICAO-style callsign such as FIN5AB, or null for registrations and the like. */
export function airlineOf(callsign: string): { icao: string; name: string; iata: string } | null {
  if (!/^[A-Z]{3}\d/.test(callsign)) return null;
  const a = ref.airlines[callsign.slice(0, 3)];
  return a ? { icao: callsign.slice(0, 3), name: a[0], iata: a[1] } : null;
}

/**
 * Commercial flight number implied by a callsign: FIN5 is AY5. Callsigns ending in letters (FIN5AB) are
 * ATC-only identifiers with no fixed relation to the ticketed number, so those return null.
 */
export function flightNumber(callsign: string): string | null {
  const a = airlineOf(callsign);
  const m = /^[A-Z]{3}0*(\d{1,4})$/.exec(callsign);
  return a?.iata && m ? `${a.iata}${m[1]}` : null;
}

export const typeName = (code: string) => { const t = ref.types[code]; return t ? `${t.maker} ${t.model}`.trim() : ""; };
