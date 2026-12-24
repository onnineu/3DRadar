/** The files of a page with a recording inside: written by scripts/build-page.ts, read by src/net/recording.ts. */

export interface RecordingIndex {
  /** Unix ms of every snapshot, and how many aircraft it holds. */
  times: number[];
  counts: number[];
  /** Consecutive snapshots per positions file. */
  parts: number[];
  source: string;
  /** The satellite picture of the clouds, if there is one, and when it was fetched. */
  cloudsAt: number | null;
  /** Map pictures present, as z/x/y. */
  tiles: string[];
}

/**
 * One row per aircraft and flight: address, snapshot from which the row applies, callsign, registration,
 * type, category, icon, origin and destination (airport numbers, -1 unknown), build year, operator,
 * 1 when privacy-listed, all stops of the route when there are more than two.
 */
export type AircraftRow = [icao: number, from: number, callsign: string, reg: string, type: string, category: number, icon: number, origin: number, dest: number, year: string, operator: string, privacy: 0 | 1, stops: number[] | 0];

/**
 * One aircraft in one positions file: address, first snapshot in that file, then a column each for
 * latitude and longitude, altitude, speed (kt), track (degrees), climb, age of the fix (s), squawk and
 * flags. See UNIT for the steps and `pack` for how a column is written.
 */
export type PositionRow = [icao: number, first: number, count: number, ...columns: Column[]];
export type Column = number | null | (number | null)[];

/** Steps of the columns that are not in whole units. Transponders send height and climb in these steps too. */
export const UNIT = { degree: 1e-4, alt: 25, climb: 64 };

/** The first value, then the change from the last known value to each next one. A single value stands for a column that never changes. */
export function pack(values: (number | null)[]): Column {
  if (values.every((v) => v === values[0])) return values[0];
  let last = 0;
  return values.map((v) => { if (v === null) return null; const d = v - last; last = v; return d; });
}

export function unpack(c: Column, count: number): (number | null)[] {
  if (!Array.isArray(c)) return new Array(count).fill(c);
  let last = 0;
  return c.map((d) => (d === null ? null : (last += d)));
}
