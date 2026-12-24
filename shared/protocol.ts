/**
 * Binary wire format shared by the server, the browser and the history files.
 *
 * A frame is: header (32 B) | positions (28 B each) | identities (32 B each) | removed icaos (4 B each)
 * Everything is little-endian. Unknown values use the sentinels below, never a made-up number.
 */

export const MAGIC = 0x46523344; // "FR3D"
export const HEADER_BYTES = 32;
export const POS_BYTES = 28;
export const ID_BYTES = 32;

/** Fix times are stored as deciseconds since this instant (2026-01-01T00:00:00Z). */
export const FIX_EPOCH_MS = 1767225600000;

export const U16_NONE = 0xffff;
export const I16_NONE = -0x8000;
const ALT_OFFSET = 2000;

export const enum FrameType { Full = 0, Delta = 1 }

export const enum Category { Commercial = 0, Cargo = 1, Private = 2, Helicopter = 3, Military = 4, Other = 5 }
export const CATEGORY_LABEL = ["Commercial", "Cargo", "Private / GA", "Helicopter", "Military", "Other / unclassified"] as const;

export const enum Icon { Airliner = 0, Heavy = 1, FourEngine = 2, Turboprop = 3, BizJet = 4, Light = 5, Helicopter = 6, Fighter = 7, Glider = 8, Balloon = 9, Drone = 10, Vehicle = 11 }

/** Where the position came from. */
export const enum Source { OpenSky = 0, AdsbLol = 1, AirplanesLive = 2, AdsbFi = 3 }
export const SOURCE_LABEL = ["OpenSky Network", "adsb.lol", "airplanes.live", "adsb.fi"] as const;

export const FLAG_GROUND = 1;
export const FLAG_GEO_ALT = 2; // altitude is geometric because no barometric value was broadcast
export const FLAG_EMERGENCY = 4;
export const FLAG_MLAT = 8; // multilaterated / TIS-B rather than self-reported ADS-B
export const FLAG_NON_ICAO = 16; // "~" address
export const FLAG_PRIVACY = 32; // on the FAA LADD list or using a PIA address

export interface Aircraft {
  icao: number;
  lat: number;
  lon: number;
  /** Unix ms of the position fix. */
  fix: number;
  alt: number | null; // ft
  gs: number | null; // kt
  track: number | null; // degrees true
  vr: number | null; // ft/min
  squawk: string | null;
  source: Source;
  flags: number;
  callsign: string;
  reg: string;
  type: string;
  category: Category;
  icon: Icon;
  origin: number; // airport index, U16_NONE when unknown
  dest: number;
}

export type Position = Pick<Aircraft, "icao" | "lat" | "lon" | "fix" | "alt" | "gs" | "track" | "vr" | "squawk" | "source" | "flags">;
export type Identity = Pick<Aircraft, "icao" | "callsign" | "reg" | "type" | "category" | "icon" | "origin" | "dest">;

export interface Frame {
  type: FrameType;
  time: number;
  positions: Position[];
  identities: Identity[];
  removed: number[];
}

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

function writeAscii(dv: DataView, at: number, text: string, len: number) {
  for (let i = 0; i < len; i++) dv.setUint8(at + i, i < text.length ? text.charCodeAt(i) & 0x7f : 0);
}
function readAscii(dv: DataView, at: number, len: number): string {
  let s = "";
  for (let i = 0; i < len; i++) {
    const c = dv.getUint8(at + i);
    if (!c) break;
    s += String.fromCharCode(c);
  }
  return s;
}

export function encodeFrame(f: Frame): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(HEADER_BYTES + f.positions.length * POS_BYTES + f.identities.length * ID_BYTES + f.removed.length * 4);
  const dv = new DataView(buf);
  dv.setUint32(0, MAGIC, true);
  dv.setUint32(4, f.type, true);
  dv.setFloat64(8, f.time, true);
  dv.setUint32(16, f.positions.length, true);
  dv.setUint32(20, f.identities.length, true);
  dv.setUint32(24, f.removed.length, true);
  let o = HEADER_BYTES;
  for (const p of f.positions) {
    dv.setUint32(o, p.icao, true);
    dv.setInt32(o + 4, Math.round(p.lat * 1e6), true);
    dv.setInt32(o + 8, Math.round(p.lon * 1e6), true);
    dv.setUint32(o + 12, Math.max(0, Math.round((p.fix - FIX_EPOCH_MS) / 100)), true);
    dv.setUint16(o + 16, p.alt === null ? U16_NONE : clamp(Math.round(p.alt) + ALT_OFFSET, 0, U16_NONE - 1), true);
    dv.setUint16(o + 18, p.gs === null ? U16_NONE : clamp(Math.round(p.gs * 10), 0, U16_NONE - 1), true);
    dv.setUint16(o + 20, p.track === null ? U16_NONE : Math.round((((p.track % 360) + 360) % 360) * 100), true);
    dv.setInt16(o + 22, p.vr === null ? I16_NONE : clamp(Math.round(p.vr), I16_NONE + 1, 0x7fff), true);
    dv.setUint16(o + 24, p.squawk === null ? U16_NONE : parseInt(p.squawk, 10), true);
    dv.setUint8(o + 26, p.source);
    dv.setUint8(o + 27, p.flags);
    o += POS_BYTES;
  }
  for (const d of f.identities) {
    dv.setUint32(o, d.icao, true);
    writeAscii(dv, o + 4, d.callsign, 8);
    writeAscii(dv, o + 12, d.reg, 10);
    writeAscii(dv, o + 22, d.type, 4);
    dv.setUint8(o + 26, d.category);
    dv.setUint8(o + 27, d.icon);
    dv.setUint16(o + 28, d.origin, true);
    dv.setUint16(o + 30, d.dest, true);
    o += ID_BYTES;
  }
  for (const icao of f.removed) {
    dv.setUint32(o, icao, true);
    o += 4;
  }
  return new Uint8Array(buf);
}

export function decodeFrame(buf: ArrayBuffer, offset = 0): { frame: Frame; bytes: number } {
  const dv = new DataView(buf, offset);
  if (dv.getUint32(0, true) !== MAGIC) throw new Error("bad frame magic");
  const nPos = dv.getUint32(16, true);
  const nId = dv.getUint32(20, true);
  const nRemoved = dv.getUint32(24, true);
  const frame: Frame = { type: dv.getUint32(4, true), time: dv.getFloat64(8, true), positions: new Array(nPos), identities: new Array(nId), removed: new Array(nRemoved) };
  let o = HEADER_BYTES;
  for (let i = 0; i < nPos; i++, o += POS_BYTES) {
    const alt = dv.getUint16(o + 16, true);
    const gs = dv.getUint16(o + 18, true);
    const track = dv.getUint16(o + 20, true);
    const vr = dv.getInt16(o + 22, true);
    const sq = dv.getUint16(o + 24, true);
    frame.positions[i] = {
      icao: dv.getUint32(o, true),
      lat: dv.getInt32(o + 4, true) / 1e6,
      lon: dv.getInt32(o + 8, true) / 1e6,
      fix: dv.getUint32(o + 12, true) * 100 + FIX_EPOCH_MS,
      alt: alt === U16_NONE ? null : alt - ALT_OFFSET,
      gs: gs === U16_NONE ? null : gs / 10,
      track: track === U16_NONE ? null : track / 100,
      vr: vr === I16_NONE ? null : vr,
      squawk: sq === U16_NONE ? null : String(sq).padStart(4, "0"),
      source: dv.getUint8(o + 26),
      flags: dv.getUint8(o + 27),
    };
  }
  for (let i = 0; i < nId; i++, o += ID_BYTES) {
    frame.identities[i] = {
      icao: dv.getUint32(o, true),
      callsign: readAscii(dv, o + 4, 8),
      reg: readAscii(dv, o + 12, 10),
      type: readAscii(dv, o + 22, 4),
      category: dv.getUint8(o + 26),
      icon: dv.getUint8(o + 27),
      origin: dv.getUint16(o + 28, true),
      dest: dv.getUint16(o + 30, true),
    };
  }
  for (let i = 0; i < nRemoved; i++, o += 4) frame.removed[i] = dv.getUint32(o, true);
  return { frame, bytes: o };
}

export const icaoHex = (icao: number) => (icao & 0xffffff).toString(16).padStart(6, "0");

/* ---------- JSON messages and REST payloads ---------- */

export interface SourceStatus {
  id: string;
  label: string;
  state: "ok" | "degraded" | "down" | "limited" | "off" | "starting";
  detail: string;
  lastOk: number | null;
  aircraft: number;
  requests: number;
  errors: number;
  /** This network waits for an API key that can be entered in the app: any kind, or one that has been requested. */
  needsKey?: "any" | "requested";
}
export interface StatusMessage {
  type: "status";
  time: number;
  tracked: number;
  withRoute: number;
  /** Median and 95th-percentile age of position fixes, seconds. */
  medianAge: number | null;
  p95Age: number | null;
  lastUpdate: number | null;
  sources: SourceStatus[];
  history: { from: number | null; to: number | null; snapshots: number };
}

/** The hosted version has used up its hours; no more messages follow. */
export interface ClosedMessage { type: "closed"; hours: number; until: number }

export interface ClientView { type: "view"; lat: number; lon: number; radiusNm: number; active: boolean }
export interface ClientSelect { type: "select"; icao: number | null }
export type ClientMessage = ClientView | ClientSelect;

export interface HistoryIndex {
  now: number;
  retentionHours: number;
  intervalMs: number;
  chunks: { id: string; start: number; end: number; times: number[]; counts: number[]; open: boolean }[];
}

export interface TrackPoint { t: number; lat: number; lon: number; alt: number | null; ground: boolean }
export interface TrackResponse { icao: string; points: TrackPoint[]; sources: string[]; note: string | null }

export interface AircraftDetail {
  icao: string;
  registry: { reg: string; type: string; manufacturer: string; model: string; shape: string; wake: string; year: string; operator: string } | null;
  privacy: boolean;
  route: { chain: number[]; leg: number; plausible: boolean; source: string } | null;
  live: Record<string, number | string> | null;
}

export interface Metar { id: string; lat: number; lon: number; t: number; raw: string; cat: string; temp: number | null; dew: number | null; wdir: number | null; wspd: number | null; gust: number | null; vis: string; qnh: number | null; wx: string; clouds: string }
export interface Sigmet { id: string; hazard: string; qualifier: string; fir: string; from: number; to: number; base: number | null; top: number | null; raw: string; ring: number[] }
