import { FrameType, SOURCE_LABEL, Source, U16_NONE, encodeFrame, icaoHex, type AircraftDetail, type HistoryIndex, type Identity, type Metar, type Position, type Sigmet, type TrackPoint, type TrackResponse } from "../../shared/protocol.ts";
import { UNIT, unpack, type AircraftRow, type PositionRow, type RecordingIndex } from "../../shared/recording.ts";
import { set } from "../state.ts";
import { breathe } from "./breathe.ts";
import { file } from "./edition.ts";
import { ref } from "./reference.ts";

/**
 * Stands in for the server in a page with a recording inside: the same requests, answered from the
 * page's own files. Positions are the recorded fixes, unchanged.
 */

const read = async <T,>(name: string): Promise<T> => {
  const r = await fetch(file(`recording/${name}`));
  if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`);
  return r.json();
};
/** Loads once; a failed attempt can be repeated. */
const once = <T,>(load: () => Promise<T>) => {
  let p: Promise<T> | null = null;
  return () => (p ??= load().catch((e) => { p = null; throw e; }));
};

export const recordingIndex = once(async () => {
  const index = await read<RecordingIndex>("index.json");
  set({ recording: index });
  return index;
});
const aircraft = once(async () => {
  const rows = new Map<number, AircraftRow[]>();
  for (const r of await read<AircraftRow[]>("aircraft.json")) { const l = rows.get(r[0]); if (l) l.push(r); else rows.set(r[0], [r]); }
  return rows;
});
const metars = once(() => read<{ at: number; metars: Metar[] }>("metars.json"));
const sigmets = once(() => read<{ at: number; sigmets: Sigmet[] }>("sigmets.json"));

const parts = new Map<number, () => Promise<PositionRow[]>>();
const part = (k: number) => {
  let p = parts.get(k);
  if (!p) parts.set(k, (p = once(() => read<PositionRow[]>(`positions-${k + 1}.json`))));
  return p();
};
const firstOf = (index: RecordingIndex, k: number) => index.parts.slice(0, k).reduce((s, n) => s + n, 0);

/** Fetches the rest of the recording one file at a time, so moving along the timeline does not wait. */
export async function preload() {
  const index = await recordingIndex();
  for (let k = 0; k < index.parts.length; k++) { await part(k).catch(() => {}); await breathe(); }
}

function positions([icao, , count, ...columns]: PositionRow, times: number[]): (Position | null)[] {
  const [lat, lon, alt, gs, track, vr, age, squawk, flags] = columns.map((c) => unpack(c, count)), scaled = (v: number | null, step: number) => (v === null ? null : v * step);
  return times.map((t, i) => lat[i] === null ? null : {
    icao, lat: lat[i]! * UNIT.degree, lon: lon[i]! * UNIT.degree, fix: t - age[i]! * 1000, alt: scaled(alt[i], UNIT.alt), gs: gs[i], track: track[i], vr: scaled(vr[i], UNIT.climb),
    squawk: squawk[i] === null ? null : String(squawk[i]).padStart(4, "0"), source: Source.AdsbLol, flags: flags[i]!,
  });
}

/** The row that applies at a snapshot: aircraft change callsign and route between flights. */
const rowAt = (rows: AircraftRow[] | undefined, i: number) => rows?.findLast((r) => r[1] <= i) ?? rows?.[0];

async function chunk(k: number): Promise<Uint8Array<ArrayBuffer>> {
  const index = await recordingIndex();
  const [rows, ids] = await Promise.all([part(k), aircraft()]);
  const first = firstOf(index, k), times = index.times.slice(first, first + index.parts[k]);
  const frames = times.map(() => ({ positions: [] as Position[], identities: [] as Identity[] }));
  let n = 0;
  for (const r of rows) {
    if (n++ % 64 === 0) await breathe();
    let shown: AircraftRow | undefined;
    positions(r, times.slice(r[1], r[1] + r[2])).forEach((p, n) => {
      if (!p) return;
      const i = r[1] + n, d = rowAt(ids.get(r[0]), first + i);
      frames[i].positions.push(p);
      if (!d || d === shown) return;
      shown = d;
      frames[i].identities.push({ icao: d[0], callsign: d[2], reg: d[3], type: d[4], category: d[5], icon: d[6], origin: d[7] < 0 ? U16_NONE : d[7], dest: d[8] < 0 ? U16_NONE : d[8] });
    });
  }
  const encoded: Uint8Array[] = [];
  for (const [i, f] of frames.entries()) { encoded.push(encodeFrame({ type: FrameType.Full, time: times[i], ...f, removed: [] })); await breathe(); }
  const out = new Uint8Array(encoded.reduce((s, e) => s + e.length, 0));
  let o = 0;
  for (const e of encoded) { out.set(e, o); o += e.length; }
  return out;
}

async function detail(icao: number, callsign: string | null): Promise<AircraftDetail | null> {
  const rows = (await aircraft()).get(icao);
  const d = rows?.findLast((r) => r[2] === callsign) ?? rows?.at(-1);
  if (!d) return null;
  const t = ref.types[d[4]];
  return {
    icao: icaoHex(icao),
    registry: { reg: d[3], type: d[4], manufacturer: t?.maker ?? "", model: t?.model ?? "", shape: t?.shape ?? "", wake: t?.wake ?? "", year: d[9], operator: d[10] },
    privacy: d[11] === 1,
    route: d[12] ? { chain: d[12], leg: 0, plausible: true, source: "VRS standing data" } : null,
    live: null,
  };
}

/** Every recorded position of the aircraft's current flight. */
async function track(icao: number): Promise<TrackResponse> {
  const index = await recordingIndex();
  const points: TrackPoint[] = [];
  const all = await Promise.all(index.parts.map((_, k) => part(k)));
  all.forEach((rows, k) => {
    const r = rows.find((x) => x[0] === icao), first = firstOf(index, k);
    if (!r) return;
    for (const p of positions(r, index.times.slice(first + r[1], first + r[1] + r[2])))
      if (p && p.fix > (points.at(-1)?.t ?? 0)) points.push({ t: p.fix, lat: p.lat, lon: p.lon, alt: p.alt, ground: Boolean(p.flags & 1) });
  });
  return { icao: icaoHex(icao), points, sources: [`${SOURCE_LABEL[Source.AdsbLol]} recording`], note: null };
}

export async function answer(path: string): Promise<Response> {
  const url = new URL(path, "http://page");
  const [, , a, b, c] = url.pathname.split("/");
  if (a === "history" && !b) {
    const { times, counts, parts } = await recordingIndex();
    let o = 0;
    const chunks = parts.map((n, k) => { const at = o; o += n; return { id: String(k), start: times[at], end: times[o - 1], times: times.slice(at, o), counts: counts.slice(at, o), open: false }; });
    return Response.json({ now: Date.now(), retentionHours: 24, intervalMs: times[1] - times[0], chunks } satisfies HistoryIndex);
  }
  if (a === "history") return new Response(await chunk(+b));
  if (a === "aircraft") {
    const hex = decodeURIComponent(b), icao = parseInt(hex.replace("~", ""), 16) + (hex.startsWith("~") ? 0x1000000 : 0);
    return Response.json(c ? await track(icao) : await detail(icao, url.searchParams.get("callsign")));
  }
  if (a === "weather" && b === "metars") return Response.json(await metars());
  if (a === "weather" && b === "sigmets") return Response.json(await sigmets());
  if (a === "weather" && b === "airport") return Response.json({ metar: (await metars()).metars.find((m) => m.id === c) ?? null, taf: "" });
  return Response.json({ error: "not part of this recording" }, { status: 404 });
}
