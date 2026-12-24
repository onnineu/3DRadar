import { DurableObject } from "cloudflare:workers";
import { gunzipSync } from "node:zlib";
import { config } from "../server/config.ts";
import { UA } from "../server/http.ts";
import { setReference } from "../server/reference.ts";
import { Service, type Peer } from "../server/service.ts";
import { sqlArchive } from "./archive-sql.ts";

/*
 * Flight Radar 3D on Cloudflare. Static files are served by Cloudflare itself; this script answers
 * /api and /live. All visitors share one Durable Object, because the aviation networks allow
 * few requests and one world snapshot serves everybody.
 */

interface Env { ASSETS: Fetcher; RADAR: DurableObjectNamespace }

const LINGER = 60_000; // keep going a moment after the last visitor, for page reloads
const SILENT = 150_000; // browsers report at least once a minute, even from a background tab
const GLANCE = 15 * 60_000; // recording pace while nobody watches ...
const GLANCE_FOR = 24 * 3_600_000; // ... and how long after the last visit it goes on

export class Radar extends DurableObject<Env> {
  private booting: Promise<Service> | null = null;
  private sweeper: ReturnType<typeof setInterval> | null = null;
  private visitors = new Map<Peer, { socket: ServerSocket; heard: number }>();
  private emptySince = 0;
  private rows = new Map<string, string | null>();
  private keyTriedAt = 0;

  /** Loads the tables on first use after each cold start; about a second. */
  private ready(): Promise<Service> {
    return (this.booting ??= this.boot().catch((e) => { this.booting = null; throw e; }));
  }

  private async boot() {
    const [airports, airlines, types, fleetOrder, routes] = await Promise.all([this.json("ref/airports.json"), this.json("ref/airlines.json"), this.json("ref/types.json"), this.json("data/fleet.json"), this.table("data/routes.txt.gz")]);
    setReference({ airports: airports.airports, airlines, types, fleetOrder, routes, registryRow: (hex) => this.registryRow(hex) });
    config.adsblolKey = (await this.ctx.storage.get<string>("adsblolKey")) || config.adsblolKey;
    return new Service(sqlArchive(this.ctx.storage.sql));
  }

  private async file(path: string) {
    const r = await this.env.ASSETS.fetch(`https://assets.local/${path}`);
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
    return r;
  }
  private json = async (path: string) => (await this.file(path)).json();
  private table = async (path: string) => gunzipSync(Buffer.from(await (await this.file(path)).arrayBuffer()));

  /** The registry is too big to keep in memory here, so it is split by the first two digits of the address. */
  private async registryRow(hex: string): Promise<string | null> {
    const known = this.rows.get(hex);
    if (known !== undefined) return known;
    const r = await this.env.ASSETS.fetch(`https://assets.local/data/registry/${hex.slice(0, 2)}.csv.gz`);
    const text = r.ok ? gunzipSync(Buffer.from(await r.arrayBuffer())) : Buffer.from("");
    const at = text.indexOf(`\n${hex};`);
    const row = at < 0 ? null : text.toString("utf8", at + 1, text.indexOf(10, at + 1));
    if (this.rows.size > 5000) this.rows.clear();
    this.rows.set(hex, row);
    return row;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const service = await this.ready();
    if (url.pathname === "/live") return this.live(service);
    return url.pathname === "/api/key" ? this.takeKey(service, req) : service.api(url);
  }

  /**
   * Takes an adsb.lol key from the app, only while none works. It is tried first, then stored here;
   * no answer ever contains it.
   */
  private async takeKey(service: Service, req: Request): Promise<Response> {
    const say = (status: number, error: string) => Response.json({ error }, { status });
    if (req.method !== "POST") return say(405, "send the key with POST");
    const network = service.scheduler.keyless;
    if (!network) return say(409, "A working key is already in place.");
    // The format is not documented, so take whatever was pasted, even with words around it; adsb.lol is the judge.
    const text = (await req.text()).slice(0, 4000).trim(), key = /sk-lol-[^\s"'<>]+/.exec(text)?.[0] ?? text;
    if (!/^[!-~]{8,1000}$/.test(key)) return say(400, "That does not look like an adsb.lol key. It starts with sk-lol-.");
    if (Date.now() - this.keyTriedAt < 3000) return say(429, "One moment, then try again.");
    this.keyTriedAt = Date.now();
    const answer = await fetch(`${config.adsblol}/v2/type/A388`, { headers: { "user-agent": UA, "x-api-key": key }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
    const words = answer?.ok ? "" : ((await answer?.text().catch(() => "")) ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
    if (answer?.ok) await answer.body?.cancel();
    if (answer?.status === 401 || answer?.status === 403) return say(400, `adsb.lol does not accept that key. It answered: ${answer.status} ${words}`);
    // 429 is a genuine key that has used up today's requests. Keep it; tomorrow it works.
    if (!answer?.ok && answer?.status !== 429) return say(502, "adsb.lol is not answering right now. Try again in a minute.");
    await this.ctx.storage.put("adsblolKey", key);
    config.adsblolKey = key;
    network.useKey(key);
    return Response.json({ ok: true });
  }

  private live(service: Service): Response {
    const { 0: client, 1: socket } = new WebSocketPair();
    socket.accept();
    const peer: Peer = { send: (d) => { try { socket.send(d as string); } catch { this.leave(service, peer); } }, backlog: () => 0 };
    this.visitors.set(peer, { socket, heard: Date.now() });
    socket.addEventListener("message", (e) => {
      const v = this.visitors.get(peer);
      if (v) v.heard = Date.now();
      if (typeof e.data === "string" && e.data.length < 4096) service.hear(peer, e.data);
    });
    socket.addEventListener("close", () => this.leave(service, peer));
    socket.addEventListener("error", () => this.leave(service, peer));
    service.start();
    service.join(peer);
    this.sweeper ??= setInterval(() => this.sweep(service), 15_000);
    this.ctx.waitUntil(this.noteVisit());
    return new Response(null, { status: 101, webSocket: client } as ResponseInit);
  }

  private leave(service: Service, peer: Peer) {
    const v = this.visitors.get(peer);
    if (!v) return;
    this.visitors.delete(peer);
    service.leave(peer);
    try { v.socket.close(1000, "bye"); } catch { /* already closed */ }
    if (!this.visitors.size) this.emptySince = Date.now();
  }

  /** Drops connections that died without saying so, and stops all polling once nobody is left. */
  private sweep(service: Service) {
    const now = Date.now();
    for (const [p, v] of this.visitors) if (now - v.heard > SILENT) this.leave(service, p);
    if (this.visitors.size || now - this.emptySince < LINGER) return;
    clearInterval(this.sweeper!);
    this.sweeper = null;
    service.stop();
    this.ctx.waitUntil(service.history.record().then(() => service.history.flush()));
  }

  private async noteVisit() {
    await this.ctx.storage.put("lastVisit", Date.now());
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + GLANCE);
  }

  /** Between visits, one snapshot now and then keeps the timeline useful. */
  async alarm() {
    const last = (await this.ctx.storage.get<number>("lastVisit")) ?? 0;
    if (Date.now() - last > GLANCE_FOR) return; // the next visitor starts it again
    await this.ctx.storage.setAlarm(Date.now() + GLANCE);
    if (this.visitors.size) return;
    const service = await this.ready();
    if (service.running) return;
    await service.scheduler.glance();
    service.store.prune();
    await service.history.record();
    await service.history.flush();
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname, host } = new URL(req.url);
    if (pathname !== "/live" && !pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    const origin = req.headers.get("origin");
    if (origin && (pathname === "/live" || req.method !== "GET") && URL.parse(origin)?.host !== host) return new Response("Open the app itself instead.", { status: 403 });
    if (pathname === "/live") {
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("This address is for the app's live connection.", { status: 426 });
    }
    return env.RADAR.get(env.RADAR.idFromName("world"), { locationHint: "weur" }).fetch(req);
  },
};
