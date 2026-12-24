import { gunzipSync } from "node:zlib";
import type { Metar, Sigmet } from "../shared/protocol.ts";
import { cached, getJson, request } from "./http.ts";

const AWC = process.env.AWC_API ?? "https://aviationweather.gov";

function csvLine(line: string): string[] {
  const out: string[] = [];
  let cell = "", quoted = false;
  for (const c of line) {
    if (c === '"') quoted = !quoted;
    else if (c === "," && !quoted) { out.push(cell); cell = ""; }
    else cell += c;
  }
  out.push(cell);
  return out;
}

const num = (v: string | undefined) => (v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** All current METARs, from the bulk file aviationweather.gov publishes for exactly this purpose. */
export const metars = cached<Metar[]>(4 * 60_000, async () => {
  const res = await request(`${AWC}/data/cache/metars.cache.csv.gz`, { timeoutMs: 30000 });
  const raw = Buffer.from(await res.arrayBuffer());
  return parseMetars((raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw).toString("utf8"));
});

export function parseMetars(text: string): Metar[] {
  const lines = text.split(/\r?\n/);
  const h = lines.findIndex((l) => l.startsWith("raw_text,"));
  if (h < 0) throw new Error("METAR file has no header row");
  const head = csvLine(lines[h]);
  const col = (n: string) => head.indexOf(n);
  const ix = {
    raw: col("raw_text"), id: col("station_id"), t: col("observation_time"), lat: col("latitude"), lon: col("longitude"), temp: col("temp_c"), dew: col("dewpoint_c"),
    wdir: col("wind_dir_degrees"), wspd: col("wind_speed_kt"), gust: col("wind_gust_kt"), vis: col("visibility_statute_mi"), alt: col("altim_in_hg"), wx: col("wx_string"), cat: col("flight_category"),
  };
  const skyCols = head.flatMap((n, i) => (n === "sky_cover" ? [i] : []));
  const out: Metar[] = [];
  for (const line of lines.slice(h + 1)) {
    if (!line) continue;
    const f = csvLine(line);
    const lat = num(f[ix.lat]), lon = num(f[ix.lon]);
    if (lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue; // -99.99 marks an unlocated station
    const inHg = num(f[ix.alt]);
    out.push({
      id: f[ix.id], lat, lon, t: Date.parse(f[ix.t]) || 0, raw: f[ix.raw], cat: f[ix.cat] || "", temp: num(f[ix.temp]), dew: num(f[ix.dew]), wdir: num(f[ix.wdir]), wspd: num(f[ix.wspd]),
      gust: num(f[ix.gust]), vis: f[ix.vis] || "", qnh: inHg === null ? null : Math.round(inHg * 33.8639), wx: f[ix.wx] || "",
      clouds: skyCols.map((c) => (f[c] ? f[c] + (f[c + 1] ? " " + f[c + 1] + " ft" : "") : "")).filter(Boolean).join(", "),
    });
  }
  return out;
}

interface RawSigmet {
  isigmetId?: number; airSigmetId?: number; seriesId?: string; icaoId?: string; firId?: string; firName?: string; hazard?: string; qualifier?: string; severity?: number;
  validTimeFrom?: number; validTimeTo?: number; base?: number | null; top?: number | null; altitudeLow1?: number | null; altitudeHi1?: number | null; altitudeHi2?: number | null;
  coords?: { lat: number | string; lon: number | string }[] | { lat: number | string; lon: number | string }[][]; rawSigmet?: string; rawAirSigmet?: string;
}

export function parseSigmets(list: RawSigmet[]): Sigmet[] {
  const now = Date.now() / 1000;
  const out: Sigmet[] = [];
  for (const s of list) {
    if (!s.coords?.length || (s.validTimeTo && s.validTimeTo < now)) continue;
    const rings = (Array.isArray(s.coords[0]) ? s.coords : [s.coords]) as { lat: number | string; lon: number | string }[][];
    for (const r of rings) {
      const ring = r.flatMap((c) => [Number(c.lon), Number(c.lat)]);
      if (ring.length < 6 || ring.some((v) => !Number.isFinite(v))) continue;
      out.push({
        id: String(s.isigmetId ?? s.airSigmetId ?? s.seriesId ?? out.length), hazard: s.hazard ?? "", qualifier: s.qualifier ?? "", fir: s.firName ?? s.firId ?? s.icaoId ?? "",
        from: (s.validTimeFrom ?? 0) * 1000, to: (s.validTimeTo ?? 0) * 1000, base: s.base ?? s.altitudeLow1 ?? null, top: s.top ?? s.altitudeHi1 ?? s.altitudeHi2 ?? null, raw: s.rawSigmet ?? s.rawAirSigmet ?? "", ring,
      });
    }
  }
  return out;
}

export const sigmets = cached<Sigmet[]>(5 * 60_000, async () => {
  const get = (p: string) => request(`${AWC}/api/data/${p}?format=json`).then(async (r) => (r.status === 204 ? [] : ((await r.json()) as RawSigmet[])));
  const parts = await Promise.allSettled([get("isigmet"), get("airsigmet")]);
  const ok = parts.flatMap((p) => (p.status === "fulfilled" ? [p.value] : []));
  if (!ok.length) throw (parts[0] as PromiseRejectedResult).reason;
  return parseSigmets(ok.flat());
});

export async function taf(icao: string): Promise<string> {
  const r = await request(`${AWC}/api/data/taf?ids=${icao}&format=raw`);
  return r.status === 204 ? "" : (await r.text()).trim();
}

interface RainViewer { host: string; radar: { past: { time: number; path: string }[] } }
export const radar = cached<{ time: number; path: string; host: string } | null>(3 * 60_000, async () => {
  const r = await getJson<RainViewer>("https://api.rainviewer.com/public/weather-maps.json");
  const f = r.radar.past.at(-1);
  return f ? { ...f, host: r.host } : null;
});

/** Near-real-time global cloud mosaic, rebuilt by its author every three hours from EUMETSAT imagery. */
export const clouds = cached<{ body: Buffer; modified: string | null }>(60 * 60_000, async () => {
  const res = await request("https://clouds.matteason.co.uk/images/4096x2048/clouds.jpg", { timeoutMs: 60000 });
  return { body: Buffer.from(await res.arrayBuffer()), modified: res.headers.get("last-modified") };
});
