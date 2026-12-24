import { FLAG_GROUND, Source, SOURCE_LABEL, icaoHex, type SourceStatus } from "../shared/protocol.ts";
import { NM_KM, distanceKm } from "../shared/geo.ts";
import { worldTypes } from "./classify.ts";
import { config } from "./config.ts";
import { HttpError, request, sleep } from "./http.ts";
import { OpenSky } from "./sources/opensky.ts";
import { parseReadsb, type ReadsbResponse } from "./sources/readsb.ts";
import type { Store } from "./store.ts";
import { CIRCLE_NM, Sweep } from "./sweep.ts";

/**
 * Decides what to ask which network, and when.
 *
 * - adsb.lol lists every aircraft of a thousand types, worldwide, in one answer, but allows few requests a
 *   day. Its quota is spread evenly over the time left, faster while somebody is watching.
 * - adsb.fi answers area queries once a second. It fills in between, going where positions are oldest.
 * - airplanes.live works like adsb.lol but needs an API key.
 * - OpenSky returns the whole world at once and is metered by daily credits.
 *
 * Every network gets one request at a time with fixed spacing and backs off on errors.
 */

export interface Viewer { lat: number; lon: number; radiusNm: number }
interface Task { path: string; done?: (count: number) => void }

const IDLE_AFTER = 5 * 60_000;

/** One community network: spacing, back-off, quota and health. */
abstract class Network {
  lastOk: number | null = null;
  requests = 0;
  errors = 0;
  protected error = "";
  protected limited = false;
  private rejected = false;
  /** Requests left in the current quota window, as the network reports them. */
  protected quota: { left: number; total: number; resetAt: number; assumed?: boolean } | null = null;
  private failures = 0;
  private resumeAt = 0;
  protected spacing = config.requestSpacingMs;

  constructor(readonly id: string, readonly source: Source, private base: string, protected s: Scheduler, private headers: Record<string, string> = {}) {}

  protected abstract next(now: number): Task | null;
  protected abstract describe(): string;

  async loop(running: () => boolean) {
    while (running()) {
      const began = Date.now();
      const task = began >= this.resumeAt ? this.next(began) : null;
      if (task) await this.run(task);
      await sleep(Math.max(100, this.spacing - (task ? Date.now() - began : 0)));
    }
  }

  /** One request now, outside the loop. False when backing off or nothing is due. */
  async once(): Promise<boolean> {
    const now = Date.now(), task = now >= this.resumeAt ? this.next(now) : null;
    if (!task) return false;
    await this.run(task);
    return this.failures === 0;
  }

  private async run(task: Task) {
    this.requests++;
    try {
      const res = await request(this.base + task.path, { timeoutMs: 25000, headers: this.headers });
      this.meter(res.headers);
      const list = parseReadsb((await res.json()) as ReadsbResponse, this.source);
      this.s.store.ingest(list);
      this.lastOk = Date.now();
      this.failures = 0;
      this.limited = this.rejected = false;
      task.done?.(list.length);
    } catch (e) {
      this.errors++;
      this.failures++;
      this.error = (e as Error).message;
      const http = e instanceof HttpError ? e : null;
      this.limited = http?.status === 429;
      this.rejected = http?.status === 401 || http?.status === 403;
      if (this.limited) this.spacing = Math.min(8000, this.spacing * 1.5);
      // A network that refuses this address is asked again only now and then.
      this.resumeAt = Date.now() + (http?.status === 403 ? 3_600_000 : http?.retryAfter ? Math.min(http.retryAfter, 3600) * 1000 : Math.min(300_000, 2000 * 2 ** Math.min(this.failures, 8)));
    }
  }

  /** Switches to another API key at once, whatever happened with the old one. */
  useKey(key: string) {
    this.headers = { "x-api-key": key };
    this.quota = null;
    this.limited = this.rejected = false;
    this.failures = this.resumeAt = 0;
    this.spacing = config.requestSpacingMs;
    this.reset();
  }
  protected reset() {}
  /** No key, or one that has expired. A working key whose quota is used up does not count. */
  get needsKey() { return !this.headers["x-api-key"] || this.rejected; }

  private meter(h: Headers) {
    const left = Number(h.get("x-ratelimit-remaining") ?? NaN), reset = Number(h.get("x-ratelimit-reset") ?? NaN), total = parseInt(h.get("x-ratelimit-limit") ?? "", 10);
    if (Number.isFinite(left) && reset > 60) this.quota = { left, total: total || left, resetAt: Date.now() + reset * 1000 };
    else if (this.headers["x-api-key"]) {
      // adsb.lol does not report the quota of a key. A free one has 500 requests per UTC day, so count along.
      if (!this.quota || Date.now() > this.quota.resetAt) this.quota = { left: 500, total: 500, resetAt: (Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000, assumed: true };
      this.quota.left = Math.max(0, this.quota.left - 1);
    }
  }

  status(aircraft: number): SourceStatus {
    const fresh = this.lastOk !== null && Date.now() - this.lastOk < 11 * 60_000;
    const state = this.requests === 0 ? "starting" : this.limited ? "limited" : fresh ? (this.failures ? "degraded" : "ok") : this.errors ? "down" : "starting";
    const detail = state === "ok" ? this.describe() : state === "limited" ? "Rate limited by the network, waiting" : state === "starting" ? "Connecting" : this.error;
    return { id: this.id, label: SOURCE_LABEL[this.source], state, detail, lastOk: this.lastOk, aircraft, requests: this.requests, errors: this.errors };
  }
}

/** Networks that can list the whole world by aircraft type. */
class WorldNetwork extends Network {
  private last = 0;
  private period = 0;
  private path = `/v2/type/${worldTypes(1000).join(",")}`;
  protected override reset() { this.last = 0; }

  protected next(now: number): Task | null {
    this.period = this.pace(now);
    // Someone's selected aircraft has gone quiet: this answer may include it, so spend one early.
    const wanted = now - this.last > 75_000 && (this.quota?.left ?? 0) > 10 && this.s.quiet(now);
    if (now - this.last < this.period && !wanted) return null;
    this.last = now;
    return { path: this.path };
  }

  /** Spreads the quota over the time left: the less there is, the slower it goes. */
  private pace(now: number): number {
    const idle = this.s.idle(now);
    if (!this.quota) return idle ? 300_000 : 60_000;
    if (now > this.quota.resetAt) this.quota = { left: this.quota.total, total: this.quota.total, resetAt: now + 86_400_000 };
    const even = (this.quota.resetAt - now) / Math.max(1, this.quota.left - 5);
    // Earlier requests of the day may be unknown here, so never hurry on a guess.
    return Math.max(this.quota.assumed ? 60_000 : 20_000, Math.min(idle ? 900_000 : 300_000, even * (idle ? 3 : 0.45)));
  }

  protected describe() {
    return `Whole world every ${Math.round(this.period / 1000)} s${this.quota ? `, ${this.quota.assumed ? "about " : ""}${this.quota.left} of ${this.quota.total} requests left today` : ""}`;
  }
}

/** Networks that only answer "what is near here" or "where are these aircraft". */
class AreaNetwork extends Network {
  private sweep = new Sweep();
  private selAt = 0;
  private viewAt = 0;
  private viewTurn = 0;
  private milAt = 0;

  protected next(now: number): Task | null {
    this.spacing = this.limited ? this.spacing : config.requestSpacingMs * (this.s.idle(now) ? 4 : 1);
    const hexes = this.s.selected();
    if (hexes.length && now - this.selAt > 5000) {
      this.selAt = now;
      return { path: `/v2/hex/${hexes.join(",")}` };
    }
    const views = this.s.views().filter((v) => v.radiusNm <= CIRCLE_NM * 1.2);
    if (views.length && now - this.viewAt > 4000) {
      this.viewAt = now;
      const v = views[this.viewTurn++ % views.length];
      return { path: circle(v.lat, v.lon, Math.max(10, Math.min(CIRCLE_NM, v.radiusNm))) };
    }
    if (now - this.milAt > 180_000) {
      this.milAt = now;
      return { path: "/v2/mil" };
    }
    const c = this.sweep.next(this.s.store.aircraft.values(), this.s.views().map((v) => ({ lat: v.lat, lon: v.lon, km: v.radiusNm * NM_KM })), now);
    return { path: circle(c.lat, c.lon, CIRCLE_NM), done: (n) => { c.found = n; } };
  }

  protected describe() { return `One area every ${(this.spacing / 1000).toFixed(1)} s, oldest positions first`; }
}

const circle = (lat: number, lon: number, nm: number) => `/v3/lat/${lat.toFixed(2)}/lon/${lon.toFixed(2)}/dist/${Math.round(nm)}`;

export class Scheduler {
  readonly opensky = new OpenSky();
  private networks: Network[] = [];
  private osState = { lastOk: null as number | null, error: "", requests: 0, errors: 0, limited: false, enabled: false };
  private viewers = new Map<object, Viewer>();
  private selections = new Map<object, number>();
  private people = 0;
  private lastPerson = Date.now();

  constructor(readonly store: Store) {
    const on = new Set(config.sources);
    this.osState.enabled = on.has("opensky");
    if (on.has("adsblol")) this.networks.push(new WorldNetwork("adsblol", Source.AdsbLol, config.adsblol, this, config.adsblolKey ? { "x-api-key": config.adsblolKey } : {}));
    if (on.has("airplaneslive") && config.airplanesliveKey) this.networks.push(new WorldNetwork("airplaneslive", Source.AirplanesLive, config.airplaneslive, this, { "x-api-key": config.airplanesliveKey }));
    if (on.has("adsbfi")) this.networks.push(new AreaNetwork("adsbfi", Source.AdsbFi, config.adsbfi, this));
  }

  private generation = 0;

  start() {
    const mine = ++this.generation, running = () => mine === this.generation;
    for (const n of this.networks) void n.loop(running);
    if (this.osState.enabled) void this.openskyLoop(running);
  }
  stop() { this.generation++; }

  /** A single look at the whole world, for hosts that sleep while nobody watches. */
  async glance() { for (const n of this.networks) if (n instanceof WorldNetwork) await n.once(); }

  /** The network that is waiting for a key from the app, on hosts that ask for one. */
  get keyless() { return config.askForKey ? this.networks.find((n) => n.id === "adsblol" && n.needsKey) : undefined; }

  private async openskyLoop(running: () => boolean) {
    for (let failures = 0; running(); ) {
      let wait = this.opensky.periodMs;
      this.osState.requests++;
      try {
        this.store.ingest(await this.opensky.snapshot());
        this.osState.lastOk = Date.now();
        this.osState.error = "";
        this.osState.limited = false;
        failures = 0;
      } catch (e) {
        this.osState.errors++;
        this.osState.error = (e as Error).message;
        this.osState.limited = e instanceof HttpError && e.status === 429;
        const after = e instanceof HttpError ? e.retryAfter : null;
        wait = after ? after * 1000 : Math.min(wait, 30_000 * 2 ** Math.min(5, failures++));
      }
      await sleep(wait);
    }
  }
  /** False while OpenSky is not answering, so nothing else waits for it. */
  get openskyUp() { return this.osState.enabled && this.osState.lastOk !== null && !this.osState.error; }

  /** With nobody watching, ask for just enough to keep the recording going. */
  idle(now: number) { return this.people === 0 && now - this.lastPerson > IDLE_AFTER; }
  setPeople(n: number) { if (n || this.people) this.lastPerson = Date.now(); this.people = n; }

  setViewer(who: object, v: Viewer | null) { if (v) this.viewers.set(who, v); else this.viewers.delete(who); }
  setSelection(who: object, icao: number | null) { if (icao !== null) this.selections.set(who, icao); else this.selections.delete(who); }

  selected(): string[] { return [...new Set(this.selections.values())].filter((i) => i > 0 && i < 0x1000000).slice(0, 100).map(icaoHex); }
  /** True when a selected, airborne aircraft has had no fix for over a minute. */
  quiet(now: number): boolean {
    for (const i of this.selections.values()) { const a = this.store.aircraft.get(i); if (a && !(a.flags & FLAG_GROUND) && now - a.fix > 75_000) return true; }
    return false;
  }
  /** What people are looking at, with near-identical views merged. */
  views(): Viewer[] {
    const out: Viewer[] = [];
    for (const v of this.viewers.values()) if (out.length < 8 && !out.some((s) => distanceKm(s.lat, s.lon, v.lat, v.lon) < 0.3 * v.radiusNm * NM_KM)) out.push(v);
    return out;
  }

  status(bySource: number[]): SourceStatus[] {
    const o = this.osState;
    const age = o.lastOk ? Date.now() - o.lastOk : Infinity;
    const every = this.opensky.authenticated ? "every 90 s" : "every 15 min (no account set)";
    const list: SourceStatus[] = this.networks.map((n) => ({ ...n.status(bySource[n.source]), ...(n === this.keyless ? { needsKey: config.askForKey } : {}) }));
    const off = (id: string, source: Source, detail: string) => { if (!list.some((s) => s.id === id)) list.push({ id, label: SOURCE_LABEL[source], state: "off", detail, lastOk: null, aircraft: 0, requests: 0, errors: 0 }); };
    list.push({
      id: "opensky", label: SOURCE_LABEL[Source.OpenSky], lastOk: o.lastOk, aircraft: bySource[Source.OpenSky], requests: o.requests, errors: o.errors,
      state: !o.enabled ? "off" : o.limited ? "limited" : age < this.opensky.periodMs * 1.7 ? (o.error ? "degraded" : "ok") : o.error ? "down" : "starting",
      detail: !o.enabled ? config.offReason : o.limited ? "Daily credits used up, waiting for the reset" : o.error ? o.error : `Whole world ${every}${this.opensky.remaining !== null ? `, ${this.opensky.remaining} credits left today` : ""}`,
    });
    off("adsblol", Source.AdsbLol, config.offReason);
    off("adsbfi", Source.AdsbFi, config.offReason);
    off("airplaneslive", Source.AirplanesLive, config.sources.includes("airplaneslive") ? "Needs an API key" : config.offReason);
    return list;
  }
}
