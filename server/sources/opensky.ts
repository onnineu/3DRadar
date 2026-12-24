import { FLAG_EMERGENCY, FLAG_GEO_ALT, FLAG_GROUND, FLAG_MLAT, Source, type TrackPoint } from "../../shared/protocol.ts";
import { config } from "../config.ts";
import { HttpError, getJson, request } from "../http.ts";
import type { Observation } from "../store.ts";

type State = [string, string | null, string, number | null, number, number | null, number | null, number | null, boolean, number | null, number | null, number | null, unknown, number | null, string | null, boolean, number, number?];

/** OpenSky's integer categories mapped back to the ADS-B emitter codes the rest of the app uses. */
const EMITTER: Record<number, string> = { 2: "A1", 3: "A2", 4: "A3", 5: "A4", 6: "A5", 7: "A6", 8: "A7", 9: "B1", 10: "B2", 11: "B3", 12: "B4", 14: "B6", 15: "B7", 16: "C1", 17: "C2", 18: "C3", 19: "C4", 20: "C5" };
const M_FT = 3.280839895;

export function parseStates(body: { time: number; states: State[] | null }): Observation[] {
  const out: Observation[] = [];
  for (const s of body.states ?? []) {
    const [hex, callsign, , timePos, , lon, lat, baro, ground, vel, track, vr, , geo, squawk, , src, cat] = s;
    if (lat === null || lon === null || timePos === null) continue;
    const emitter = EMITTER[cat ?? 0] ?? "";
    if (emitter.startsWith("C")) continue;
    let flags = 0;
    if (ground) flags |= FLAG_GROUND;
    if (!ground && baro === null && geo !== null) flags |= FLAG_GEO_ALT;
    if (src === 2) flags |= FLAG_MLAT;
    if (squawk === "7500" || squawk === "7600" || squawk === "7700") flags |= FLAG_EMERGENCY;
    const alt = baro ?? geo;
    out.push({
      icao: parseInt(hex, 16), nonIcao: false, source: Source.OpenSky, fix: timePos * 1000, lat, lon,
      alt: ground ? 0 : alt === null ? null : alt * M_FT,
      gs: vel === null ? null : vel * 1.943844,
      track, vr: vr === null || ground ? null : vr * M_FT * 60,
      squawk: squawk && /^[0-7]{4}$/.test(squawk) ? squawk : null,
      flags, callsign: (callsign ?? "").trim().toUpperCase(), reg: "", type: "", emitter, military: false, privacy: false, extra: null,
    });
  }
  return out;
}

export class OpenSky {
  readonly authenticated = Boolean(config.opensky.clientId && config.opensky.clientSecret);
  remaining: number | null = null;
  private token: { value: string; expires: number } | null = null;
  private trackSpend = 0;
  private trackDay = "";

  /** Seconds between global snapshots that keep a day's credits from running out (a snapshot costs 4). */
  get periodMs() {
    return this.authenticated ? 90_000 : 900_000;
  }

  private async headers(): Promise<Record<string, string>> {
    if (!this.authenticated) return {};
    if (!this.token || Date.now() > this.token.expires) {
      const r = await getJson<{ access_token: string; expires_in?: number }>(config.opensky.auth, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "client_credentials", client_id: config.opensky.clientId, client_secret: config.opensky.clientSecret }),
      });
      this.token = { value: r.access_token, expires: Date.now() + ((r.expires_in ?? 1800) - 60) * 1000 };
    }
    return { authorization: `Bearer ${this.token.value}` };
  }

  async snapshot(atSeconds?: number): Promise<Observation[]> {
    const url = `${config.opensky.api}/states/all?extended=1${atSeconds ? `&time=${atSeconds}` : ""}`;
    try {
      const res = await request(url, { headers: await this.headers(), timeoutMs: 40000 });
      const left = Number(res.headers.get("x-rate-limit-remaining"));
      if (res.headers.has("x-rate-limit-remaining") && Number.isFinite(left)) this.remaining = left;
      return parseStates((await res.json()) as { time: number; states: State[] | null });
    } catch (e) {
      if (e instanceof HttpError && e.status === 401) this.token = null;
      throw e;
    }
  }

  /** Track of the flight in progress. Tracks have their own daily credit bucket, spent only on request. */
  async track(hex: string): Promise<TrackPoint[]> {
    const day = new Date().toISOString().slice(0, 10);
    if (day !== this.trackDay) { this.trackDay = day; this.trackSpend = 0; }
    if (this.trackSpend + 4 > (this.authenticated ? 4000 : 400)) throw new HttpError(429, "OpenSky track credits used up for today");
    this.trackSpend += 4;
    const r = await getJson<{ path: [number, number | null, number | null, number | null, number | null, boolean][] }>(`${config.opensky.api}/tracks/all?icao24=${hex}&time=0`, { headers: await this.headers() });
    return (r.path ?? []).filter((p) => p[1] !== null && p[2] !== null).map((p) => ({ t: p[0] * 1000, lat: p[1]!, lon: p[2]!, alt: p[3] === null ? null : p[3] * M_FT, ground: p[5] }));
  }
}
