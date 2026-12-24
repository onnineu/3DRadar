import {
  encodeFrame, FrameType, FLAG_PRIVACY, Category, U16_NONE, icaoHex,
  type AircraftDetail, type ClientMessage, type StatusMessage, type TrackPoint, type TrackResponse,
} from "../shared/protocol.ts";
import { classify } from "./classify.ts";
import { config } from "./config.ts";
import { History, type Archive } from "./history.ts";
import { HttpError } from "./http.ts";
import { findRegistry, lookupRegistry, resolveRoute, types } from "./reference.ts";
import { Scheduler } from "./scheduler.ts";
import { Store } from "./store.ts";
import { metars, radar, sigmets, taf } from "./weather.ts";

/** One connected browser, whatever carries the connection. */
export interface Peer { send(data: string | Uint8Array): void; backlog(): number }

const json = (body: unknown, cache = "no-store") => Response.json(body, { headers: { "cache-control": cache } });

/**
 * The application itself: live store, polling, recording, the JSON API and the live feed.
 * server/index.ts runs it on Node, cloud/worker.ts on Cloudflare.
 */
export class Service {
  readonly store = new Store();
  readonly scheduler = new Scheduler(this.store);
  readonly history: History;
  private peers = new Map<Peer, { synced: boolean }>();
  private sentRev = 0;
  private timers: ReturnType<typeof setInterval>[] = [];
  private tracks = new Map<string, { at: number; points: TrackPoint[]; error: string | null }>();

  constructor(archive: Archive) { this.history = new History(this.store, archive); }

  get running() { return this.timers.length > 0; }
  get audience() { return this.peers.size; }

  start() {
    if (this.running) return;
    this.scheduler.start();
    this.sentRev = this.store.revision;
    this.timers = [
      setInterval(() => this.broadcast(), 1000),
      setInterval(() => { const m = JSON.stringify(this.status()); for (const p of this.peers.keys()) p.send(m); }, 3000),
      setInterval(() => this.store.prune(), 20_000),
      setInterval(() => void this.history.record().catch((e) => console.error("history:", (e as Error).message)), config.history.intervalMs),
    ];
  }

  stop() {
    this.scheduler.stop();
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  /* ---------- Live feed ---------- */

  join(p: Peer) {
    this.peers.set(p, { synced: false });
    this.scheduler.setPeople(this.peers.size);
    p.send(JSON.stringify(this.status()));
  }

  leave(p: Peer) {
    if (!this.peers.delete(p)) return;
    this.scheduler.setPeople(this.peers.size);
    this.scheduler.setViewer(p, null);
    this.scheduler.setSelection(p, null);
  }

  hear(p: Peer, text: string) {
    let m: ClientMessage;
    try { m = JSON.parse(text); } catch { return; }
    if (m?.type === "view") {
      const ok = m.active && [m.lat, m.lon, m.radiusNm].every(Number.isFinite) && Math.abs(m.lat) <= 90 && Math.abs(m.lon) <= 180;
      this.scheduler.setViewer(p, ok ? { lat: m.lat, lon: m.lon, radiusNm: Math.max(5, Math.min(4000, m.radiusNm)) } : null);
    } else if (m?.type === "select") this.scheduler.setSelection(p, Number.isInteger(m.icao) ? m.icao : null);
  }

  private broadcast() {
    const rev = this.store.revision;
    if (!this.peers.size) { this.sentRev = rev; return; }
    const delta = rev > this.sentRev ? this.store.changedSince(this.sentRev) : null;
    const packet = delta && (delta.positions.length || delta.identities.length || delta.removed.length) ? encodeFrame({ type: FrameType.Delta, time: Date.now(), ...delta }) : null;
    this.sentRev = rev;
    let full: Uint8Array | null = null;
    for (const [p, c] of this.peers) {
      if (p.backlog() > 3e6) { c.synced = false; continue; } // slow link: skip ahead with a full frame later
      if (!c.synced) { p.send((full ??= this.fullFrame())); c.synced = true; }
      else if (packet) p.send(packet);
    }
  }

  private fullFrame() {
    const all = [...this.store.aircraft.values()];
    return encodeFrame({ type: FrameType.Full, time: Date.now(), positions: all, identities: all, removed: [] });
  }

  status(): StatusMessage {
    const s = this.store.stats();
    return { type: "status", time: Date.now(), tracked: s.tracked, withRoute: s.withRoute, medianAge: s.medianAge, p95Age: s.p95Age, lastUpdate: this.store.lastUpdate, sources: this.scheduler.status(s.bySource), history: this.history.span() };
  }

  /* ---------- JSON API ---------- */

  /** Answers everything under /api except images. */
  async api(url: URL): Promise<Response> {
    try {
      return (await this.route(url.pathname.split("/").slice(2), url.searchParams)) ?? Response.json({ error: "not found" }, { status: 404 });
    } catch (e) {
      const f = failure(e);
      return Response.json({ error: f.message }, { status: f.status });
    }
  }

  private async route([a, b, c]: string[], q: URLSearchParams): Promise<Response | null> {
    if (a === "status") return json(this.status());
    if (a === "aircraft" && b) return c === "track" ? this.track(hexParam(b)) : c ? null : this.detail(hexParam(b), q);
    if (a === "history") {
      if (!b) return json(this.history.index());
      const chunk = await this.history.chunk(b);
      if (!chunk) throw new HttpError(404, "that part of the recording has expired");
      return new Response(new Uint8Array(chunk.body), { headers: { "content-type": "application/octet-stream", "content-encoding": "gzip", "cache-control": chunk.open ? "no-store" : "public, max-age=86400, immutable" }, encodeBody: "manual" } as ResponseInit);
    }
    if (a !== "weather") return null;
    if (b === "metars") { const m = await metars(); return json({ at: m.at, metars: m.data }, "public, max-age=120"); }
    if (b === "sigmets") { const s = await sigmets(); return json({ at: s.at, sigmets: s.data }, "public, max-age=120"); }
    if (b === "radar") { const r = (await radar()).data; return json(r ? { time: r.time * 1000, frame: `${r.host}${r.path}` } : null); }
    if (b === "airport" && c) {
      const id = c.toUpperCase();
      if (!/^[A-Z]{4}$/.test(id)) return json({ metar: null, taf: "" });
      const [m, t] = await Promise.allSettled([metars(), taf(id)]);
      if (m.status === "rejected") throw m.reason;
      return json({ metar: m.value.data.find((x) => x.id === id) ?? null, taf: t.status === "fulfilled" ? t.value : "" });
    }
    return null;
  }

  private async detail(icao: number, q: URLSearchParams): Promise<Response> {
    const a = this.store.aircraft.get(icao);
    const reg = icao < 0x1000000 ? await findRegistry(icaoHex(icao)) : null;
    if (!a && !reg) throw new HttpError(404, "aircraft is neither live nor in the registry");
    const type = a?.type || reg?.type || "";
    const t = types[type];
    const privacy = Boolean((a && a.flags & FLAG_PRIVACY) || reg?.privacy);
    // A historical position may be passed in so playback resolves the leg flown at that moment.
    const lat = Number(q.get("lat") ?? a?.lat), lon = Number(q.get("lon") ?? a?.lon);
    const callsign = (q.get("callsign") ?? a?.callsign ?? "").toUpperCase();
    const route = callsign && Number.isFinite(lat) && Number.isFinite(lon) ? resolveRoute(callsign, lat, lon, a?.track ?? null) : null;
    const body: AircraftDetail = {
      icao: icaoHex(icao),
      registry: reg || t ? {
        reg: a?.reg || reg?.reg || "", type, manufacturer: t?.[0] ?? "", model: t?.[1] ?? "", shape: t?.[2] ?? "", wake: t?.[3] ?? "", year: reg?.year ?? "",
        // Owners of private or privacy-listed aircraft are not repeated here.
        operator: privacy || a?.category === Category.Private ? "" : (reg?.operator ?? ""),
      } : null,
      privacy,
      route: route ? { ...route, source: "VRS standing data" } : null,
      live: a?.extra ? { ...a.extra, extra_at: a.extraAt } : null,
    };
    return json(body);
  }

  private async track(icao: number): Promise<Response> {
    const hex = icaoHex(icao);
    const own: TrackPoint[] = [];
    const trail = this.store.aircraft.get(icao)?.trail ?? [];
    for (let i = 0; i < trail.length; i += 5) own.push({ t: trail[i], lat: trail[i + 1], lon: trail[i + 2], alt: Number.isNaN(trail[i + 3]) ? null : trail[i + 3], ground: trail[i + 4] === 1 });
    let ext = this.tracks.get(hex);
    if (icao < 0x1000000 && this.scheduler.openskyUp && (!ext || Date.now() - ext.at > 5 * 60_000)) {
      const load = this.scheduler.opensky.track(hex).then((points) => ({ at: Date.now(), points, error: null as string | null }), (e: Error) => ({ at: Date.now(), points: [], error: e.message })).then((t) => {
        if (this.tracks.size > 2000) this.tracks.clear();
        this.tracks.set(hex, t);
        return t;
      });
      // Answer with our own trail if OpenSky is slow; the next poll picks up the rest.
      ext = (await Promise.race([load, new Promise<undefined>((r) => setTimeout(r, 3000))])) ?? ext;
    }
    // OpenSky knows the flight from take-off; our own trail is denser but only starts when we first saw it.
    const start = own[0]?.t ?? Infinity;
    const points = [...(ext?.points.filter((p) => p.t < start) ?? []), ...own];
    const body: TrackResponse = { icao: hex, points: currentFlight(points), sources: [...(ext?.points.length ? ["OpenSky Network"] : []), ...(own.length ? ["recorded here"] : [])], note: ext?.error ?? null };
    return json(body);
  }

  /** Fill the last hour of the timeline from OpenSky, when an account allows it. */
  backfill() {
    return this.history.backfill((t) => this.scheduler.opensky.snapshot(t), (obs) => ({
      positions: obs,
      identities: obs.map((o) => {
        const reg = lookupRegistry(icaoHex(o.icao));
        const r = resolveRoute(o.callsign, o.lat, o.lon, o.track);
        const id = { icao: o.icao, callsign: o.callsign, reg: reg?.reg ?? "", type: reg?.type ?? "" };
        return { ...id, ...classify({ ...id, emitter: o.emitter, military: reg?.military ?? false }), origin: r?.plausible ? r.chain[r.leg] : U16_NONE, dest: r?.plausible ? r.chain[r.leg + 1] : U16_NONE };
      }),
    }));
  }
}

function hexParam(v: string) {
  const m = /^(~?)([0-9a-fA-F]{6})$/.exec(decodeURIComponent(v));
  if (!m) throw new HttpError(400, "expected a 6-digit ICAO address");
  return parseInt(m[2], 16) | (m[1] ? 0x1000000 : 0);
}

/** Keep only the leg being flown: cut at the last long silence or the last time it sat on the ground. */
function currentFlight(p: TrackPoint[]): TrackPoint[] {
  let from = 0;
  for (let i = 1; i < p.length; i++) {
    if (p[i].t - p[i - 1].t > 3 * 3_600_000) from = i;
    if (p[i - 1].ground && !p[i].ground) from = i - 1;
  }
  return p.slice(from);
}

/** What to tell the browser about an error: upstream trouble in plain words, our own bugs only in the log. */
export function failure(e: unknown): { status: number; message: string } {
  if (!(e instanceof HttpError)) { console.error(e); return { status: 500, message: "internal error" }; }
  return { status: e.status >= 400 && e.status < 500 && ![401, 403, 429].includes(e.status) ? e.status : 502, message: e.message };
}
