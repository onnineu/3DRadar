import { FLAG_EMERGENCY, FLAG_GEO_ALT, FLAG_GROUND, FLAG_MLAT, type Source } from "../../shared/protocol.ts";
import type { Observation } from "../store.ts";

/** Fields worth showing in the detail panel, straight from the aircraft's own broadcast. */
const EXTRA = [
  "ias", "tas", "mach", "true_heading", "mag_heading", "roll", "track_rate", "nav_altitude_mcp", "nav_altitude_fms", "nav_heading", "nav_qnh",
  "alt_geom", "geom_rate", "wd", "ws", "oat", "tat", "emergency", "nic", "nac_p", "sil", "rssi", "messages", "version",
] as const;

export interface ReadsbResponse { ac?: ReadsbAircraft[]; aircraft?: ReadsbAircraft[]; now?: number }
export type ReadsbAircraft = Record<string, unknown> & { hex: string };

const n = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const s = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** Shared by adsb.lol, airplanes.live and adsb.fi: all speak the ADSBexchange v2 dialect. */
export function parseReadsb(body: ReadsbResponse, source: Source): Observation[] {
  const list = body.ac ?? body.aircraft ?? [];
  let now = n(body.now) ?? Date.now();
  if (now < 1e11) now *= 1000; // some deployments report seconds
  const out: Observation[] = [];
  for (const a of list) {
    const lat = n(a.lat), lon = n(a.lon), seen = n(a.seen_pos);
    if (lat === null || lon === null || seen === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    const emitter = s(a.category);
    const type = s(a.t).toUpperCase().slice(0, 4);
    // Airport vehicles, towers and test beacons also broadcast ADS-B; they are not aircraft.
    if (emitter.startsWith("C") || type === "TWR" || type === "GND" || type === "SERV") continue;
    const nonIcao = a.hex.startsWith("~");
    const icao = parseInt(a.hex.replace("~", ""), 16);
    if (!Number.isFinite(icao)) continue;
    const ground = a.alt_baro === "ground";
    const baro = n(a.alt_baro);
    const kind = s(a.type);
    const db = n(a.dbFlags) ?? 0;
    const emergency = s(a.emergency);
    const squawk = /^[0-7]{4}$/.test(s(a.squawk)) ? s(a.squawk) : null;
    let flags = 0;
    if (ground) flags |= FLAG_GROUND;
    if (!ground && baro === null && n(a.alt_geom) !== null) flags |= FLAG_GEO_ALT;
    if ((emergency && emergency !== "none") || squawk === "7500" || squawk === "7600" || squawk === "7700") flags |= FLAG_EMERGENCY;
    if (kind === "mlat" || kind.startsWith("tisb") || (Array.isArray(a.mlat) && a.mlat.includes("lat"))) flags |= FLAG_MLAT;
    const extra: Record<string, number | string> = {};
    for (const k of EXTRA) {
      const v = a[k];
      if (typeof v === "number" || (typeof v === "string" && v && v !== "none")) extra[k] = v;
    }
    if (Array.isArray(a.nav_modes) && a.nav_modes.length) extra.nav_modes = a.nav_modes.join(", ");
    if (kind) extra.signal = kind;
    out.push({
      icao: nonIcao ? icao | 0x1000000 : icao, nonIcao, source,
      fix: now - seen * 1000, lat, lon,
      alt: ground ? 0 : (baro ?? n(a.alt_geom)),
      gs: n(a.gs),
      track: n(a.track) ?? (ground ? n(a.true_heading) : null),
      vr: ground ? null : (n(a.baro_rate) ?? n(a.geom_rate)),
      squawk, flags, callsign: s(a.flight).toUpperCase().slice(0, 8), reg: s(a.r).slice(0, 10), type, emitter,
      military: (db & 1) !== 0, privacy: (db & 12) !== 0, extra,
    });
  }
  return out;
}
