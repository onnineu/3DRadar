import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import compression from "compression";
import express, { type NextFunction, type Request, type Response } from "express";
import { WebSocket, WebSocketServer } from "ws";
import {
  encodeFrame, FrameType, FLAG_PRIVACY, SOURCE_LABEL, icaoHex, Category, U16_NONE,
  type AircraftDetail, type ClientMessage, type StatusMessage, type TrackPoint, type TrackResponse,
} from "../shared/protocol.ts";
import { classify } from "./classify.ts";
import { ROOT, config } from "./config.ts";
import { History } from "./history.ts";
import { HttpError } from "./http.ts";
import { airports, datasetSizes, lookupRegistry, resolveRoute, types } from "./reference.ts";
import { Scheduler } from "./scheduler.ts";
import { Store } from "./store.ts";
import { radarTile, tile } from "./tiles.ts";
import { clouds, metars, radar, sigmets, taf } from "./weather.ts";

const store = new Store();
const scheduler = new Scheduler(store);
const history = new History(store);

/* ---------- REST ---------- */

const app = express();
app.disable("x-powered-by");
app.use(compression({ threshold: 1024 }));

const hexParam = (v: unknown) => {
  const m = /^(~?)([0-9a-fA-F]{6})$/.exec(String(v));
  if (!m) throw new HttpError(400, "expected a 6-digit ICAO address");
  return parseInt(m[2], 16) | (m[1] ? 0x1000000 : 0);
};

app.get("/api/status", (_q, res) => void res.json(status()));

app.get("/api/aircraft/:hex", (q, res) => {
  const icao = hexParam(q.params.hex);
  const a = store.aircraft.get(icao);
  const reg = icao < 0x1000000 ? lookupRegistry(icaoHex(icao)) : null;
  if (!a && !reg) throw new HttpError(404, "aircraft is neither live nor in the registry");
  const type = a?.type || reg?.type || "";
  const t = types[type];
  const privacy = Boolean((a && a.flags & FLAG_PRIVACY) || reg?.privacy);
  // A historical position may be passed in so playback resolves the leg flown at that moment.
  const lat = Number(q.query.lat ?? a?.lat), lon = Number(q.query.lon ?? a?.lon);
  const callsign = String(q.query.callsign ?? a?.callsign ?? "").toUpperCase();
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
  res.json(body);
});

const trackCache = new Map<string, { at: number; points: TrackPoint[]; error: string | null }>();
app.get("/api/aircraft/:hex/track", async (q, res) => {
  const icao = hexParam(q.params.hex);
  const hex = icaoHex(icao);
  const own: TrackPoint[] = [];
  const trail = store.aircraft.get(icao)?.trail ?? [];
  for (let i = 0; i < trail.length; i += 5) own.push({ t: trail[i], lat: trail[i + 1], lon: trail[i + 2], alt: Number.isNaN(trail[i + 3]) ? null : trail[i + 3], ground: trail[i + 4] === 1 });
  let ext = trackCache.get(hex);
  if (icao < 0x1000000 && scheduler.openskyUp && (!ext || Date.now() - ext.at > 5 * 60_000)) {
    const load = scheduler.opensky.track(hex).then((points) => ({ at: Date.now(), points, error: null as string | null }), (e: Error) => ({ at: Date.now(), points: [], error: e.message })).then((t) => {
      if (trackCache.size > 2000) trackCache.clear();
      trackCache.set(hex, t);
      return t;
    });
    // Answer with our own trail if OpenSky is slow; the next poll picks up the rest.
    ext = (await Promise.race([load, new Promise<undefined>((r) => setTimeout(r, 3000))])) ?? ext;
  }
  // OpenSky knows the flight from take-off; our own trail is denser but only starts when we first saw it.
  const start = own[0]?.t ?? Infinity;
  const points = [...(ext?.points.filter((p) => p.t < start) ?? []), ...own];
  const body: TrackResponse = { icao: hex, points: currentFlight(points), sources: [...(ext?.points.length ? ["OpenSky Network"] : []), ...(own.length ? ["recorded here"] : [])], note: ext?.error ?? null };
  res.json(body);
});

/** Keep only the leg being flown: cut at the last long silence or the last time it sat on the ground. */
function currentFlight(p: TrackPoint[]): TrackPoint[] {
  let from = 0;
  for (let i = 1; i < p.length; i++) {
    if (p[i].t - p[i - 1].t > 3 * 3_600_000) from = i;
    if (p[i - 1].ground && !p[i].ground) from = i - 1;
  }
  return p.slice(from);
}

app.get("/api/weather/metars", async (_q, res) => {
  const m = await metars();
  res.set("cache-control", "public, max-age=120").json({ at: m.at, metars: m.data });
});
app.get("/api/weather/sigmets", async (_q, res) => {
  const s = await sigmets();
  res.set("cache-control", "public, max-age=120").json({ at: s.at, sigmets: s.data });
});
app.get("/api/weather/radar", async (_q, res) => {
  const r = await radar();
  res.json(r.data ? { time: r.data.time * 1000 } : null);
});
app.get("/api/weather/airport/:icao", async (q, res) => {
  const id = String(q.params.icao).toUpperCase();
  if (!/^[A-Z]{4}$/.test(id)) return void res.json({ metar: null, taf: "" });
  const [m, t] = await Promise.allSettled([metars(), taf(id)]);
  if (m.status === "rejected") throw m.reason;
  res.json({ metar: m.value.data.find((x) => x.id === id) ?? null, taf: t.status === "fulfilled" ? t.value : "" });
});
app.get("/api/clouds.jpg", async (_q, res) => {
  const c = await clouds();
  if (c.data.modified) res.set("last-modified", c.data.modified);
  res.set("cache-control", "public, max-age=1800").type("image/jpeg").send(c.data.body);
});

app.get("/api/tiles/:set/:z/:x/:y", async (q, res) => {
  const [z, x, y] = [q.params.z, q.params.x, q.params.y].map(Number);
  const t = q.params.set === "radar" ? await radarTile(z, x, y) : await tile(q.params.set, z, x, y);
  res.set("cache-control", q.params.set === "radar" ? "public, max-age=300" : "public, max-age=604800, immutable").type(t.type).send(t.body);
});

app.get("/api/history", (_q, res) => void res.json(history.index()));
app.get("/api/history/:id", async (q, res) => {
  const c = await history.chunk(q.params.id);
  if (!c) throw new HttpError(404, "that part of the recording has expired");
  res.set({ "content-type": "application/octet-stream", "content-encoding": "gzip", "cache-control": c.open ? "no-store" : "public, max-age=86400, immutable" }).end(c.body);
});

app.use("/api", (_q, res) => void res.status(404).json({ error: "not found" }));

const web = join(ROOT, "dist");
if (existsSync(web)) {
  app.use("/assets", express.static(join(web, "assets"), { immutable: true, maxAge: "1y" }));
  app.use(express.static(web, { maxAge: "1h", setHeaders: (res, p) => { if (p.endsWith(".html")) res.setHeader("cache-control", "no-cache"); } }));
}

app.use((err: Error, _q: Request, res: Response, _n: NextFunction) => {
  const upstream = err instanceof HttpError;
  if (!upstream) console.error(err);
  if (res.headersSent) return void res.end();
  const code = upstream && err.status >= 400 && err.status < 500 && ![401, 403, 429].includes(err.status) ? err.status : upstream ? 502 : 500;
  res.status(code).json({ error: upstream ? err.message : "internal error" });
});

/* ---------- WebSocket ---------- */

const server = createServer(app);
const wss = new WebSocketServer({ server, path: "/live", maxPayload: 4096, perMessageDeflate: { threshold: 2048, zlibDeflateOptions: { level: 3 } } });
const clients = new Map<WebSocket, { synced: boolean; alive: boolean }>();

function status(): StatusMessage {
  const s = store.stats();
  return { type: "status", time: Date.now(), tracked: s.tracked, withRoute: s.withRoute, medianAge: s.medianAge, p95Age: s.p95Age, lastUpdate: store.lastUpdate, sources: scheduler.status(s.bySource), history: history.span() };
}

function fullFrame() {
  const all = [...store.aircraft.values()];
  return encodeFrame({ type: FrameType.Full, time: Date.now(), positions: all, identities: all, removed: [] });
}

wss.on("connection", (ws) => {
  const who = {};
  clients.set(ws, { synced: false, alive: true });
  scheduler.setPeople(clients.size);
  ws.send(JSON.stringify(status()));
  ws.on("pong", () => { const c = clients.get(ws); if (c) c.alive = true; });
  ws.on("message", (data, binary) => {
    if (binary) return;
    let m: ClientMessage;
    try { m = JSON.parse(String(data)); } catch { return; }
    if (m.type === "view") {
      const ok = m.active && [m.lat, m.lon, m.radiusNm].every(Number.isFinite) && Math.abs(m.lat) <= 90 && Math.abs(m.lon) <= 180;
      scheduler.setViewer(who, ok ? { lat: m.lat, lon: m.lon, radiusNm: Math.max(5, Math.min(4000, m.radiusNm)) } : null);
    } else if (m.type === "select") scheduler.setSelection(who, Number.isInteger(m.icao) ? m.icao : null);
  });
  ws.on("close", () => {
    clients.delete(ws);
    scheduler.setPeople(clients.size);
    scheduler.setViewer(who, null);
    scheduler.setSelection(who, null);
  });
  ws.on("error", () => ws.terminate());
});

let sentRev = store.revision;
setInterval(() => {
  if (!clients.size) { sentRev = store.revision; return; }
  const rev = store.revision;
  const delta = rev > sentRev ? store.changedSince(sentRev) : null;
  const packet = delta && (delta.positions.length || delta.identities.length || delta.removed.length) ? encodeFrame({ type: FrameType.Delta, time: Date.now(), ...delta }) : null;
  sentRev = rev;
  let full: Uint8Array | null = null;
  for (const [ws, c] of clients) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    if (ws.bufferedAmount > 3e6) { c.synced = false; continue; } // slow link: skip ahead with a full frame later
    if (!c.synced) { ws.send((full ??= fullFrame())); c.synced = true; }
    else if (packet) ws.send(packet);
  }
}, 1000);

setInterval(() => store.prune(), 20_000);
setInterval(() => {
  const msg = JSON.stringify(status());
  for (const ws of clients.keys()) if (ws.readyState === WebSocket.OPEN) ws.send(msg);
}, 3000);
setInterval(() => {
  for (const [ws, c] of clients) {
    if (!c.alive) { ws.terminate(); continue; }
    c.alive = false;
    ws.ping();
  }
}, 30_000);

/* ---------- Start ---------- */

scheduler.start();
history.start();
if (scheduler.opensky.authenticated && config.sources.includes("opensky"))
  setTimeout(() => {
    history.backfill((t) => scheduler.opensky.snapshot(t), (obs) => ({
      positions: obs,
      identities: obs.map((o) => {
        const reg = lookupRegistry(icaoHex(o.icao));
        const r = resolveRoute(o.callsign, o.lat, o.lon, o.track);
        const id = { icao: o.icao, callsign: o.callsign, reg: reg?.reg ?? "", type: reg?.type ?? "" };
        return { ...id, ...classify({ ...id, emitter: o.emitter, military: reg?.military ?? false }), origin: r?.plausible ? r.chain[r.leg] : U16_NONE, dest: r?.plausible ? r.chain[r.leg + 1] : U16_NONE };
      }),
    })).then((n) => console.log(`history: seeded ${n} snapshots from OpenSky`), (e) => console.warn(`history: no backfill (${e.message})`));
  }, 15_000).unref();

server.listen(config.port, () => {
  console.log(`FLIGHT RADAR 3D on http://localhost:${config.port}`);
  console.log(`  ${datasetSizes.registry} aircraft, ${datasetSizes.routes} routes, ${airports.length} airports loaded`);
  console.log(`  sources: ${config.sources.map((s) => SOURCE_LABEL[["opensky", "adsblol", "airplaneslive", "adsbfi"].indexOf(s)] ?? s).join(", ")}${config.sources.includes("opensky") ? (scheduler.opensky.authenticated ? " (OpenSky authenticated)" : " (OpenSky anonymous: one global snapshot per 15 min)") : ""}`);
});

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    history.flushSync((b) => gzipSync(b));
    process.exit(0);
  });
