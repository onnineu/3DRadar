/*
 * Flight Radar 3D on Netlify. Static files come from Netlify's network; this server answers /api and
 * /live. It sleeps while nobody watches, and Netlify starts it for the next visitor.
 */
import "../settings.ts";
import { getStore } from "@netlify/blobs";
import { onShutdown, type Config } from "@netlify/server";
import compression from "compression";
import express from "express";
import type { IncomingMessage } from "node:http";
import "../../server/reference-node.ts";
import { config as settings } from "../../server/config.ts";
import type { Archive, ChunkMeta } from "../../server/history.ts";
import { Service } from "../../server/service.ts";
import { CLOSED, web } from "../../server/web.ts";
import { Budget } from "../budget.ts";

const LINGER = 60_000; // keep polling a moment after the last visitor, for page reloads

const store = getStore({ name: "radar", consistency: "strong" });
const [days, chunks, key] = await Promise.all([
  Budget.open({ load: () => store.get("hours", { type: "json" }), save: (d) => store.setJSON("hours", d) }, Number(process.env.HOURS_PER_MONTH) || 40),
  store.get("history/index", { type: "json" }) as Promise<ChunkMeta[] | null>,
  store.get("adsblol-key", { type: "text" }),
]);
if (key) settings.adsblolKey = key;

const archive: Archive = {
  list: () => chunks ?? [],
  read: async (id) => Buffer.from((await store.get(`history/${id}`, { type: "arrayBuffer" })) ?? new ArrayBuffer(0)),
  write: async (meta, body) => { await store.set(`history/${meta.id}`, new Blob([new Uint8Array(body)])); },
  remove: (id) => store.delete(`history/${id}`),
  saveIndex: async (all) => { await store.setJSON("history/index", all); },
};
const service = new Service(archive);

/** Polling stops with the last visitor; what was recorded is kept. */
async function rest() {
  if (!service.running) return;
  service.stop();
  await service.history.record();
  await service.history.flush();
}
let resting: ReturnType<typeof setTimeout> | undefined;

/** Only the app itself may use the feed: other pages would spend this site's hours. */
function admit(q: IncomingMessage) {
  const origin = q.headers.origin;
  const own = [q.headers.host, q.headers["x-forwarded-host"], process.env.URL && new URL(process.env.URL).host];
  return !origin || own.includes(URL.parse(origin)?.host);
}

const app = express();
app.disable("x-powered-by");
app.use(compression({ threshold: 1024 }));
const { server, clients } = web(app, service, {
  admit,
  closed: () => days.closed(),
  saveKey: async (k) => { await store.set("adsblol-key", k); },
  joined: () => { clearTimeout(resting); service.start(); },
  left: () => { if (!service.audience) resting = setTimeout(() => void rest().catch(console.error), LINGER); },
});

const count = () => days.count().catch((e) => console.error("hours:", (e as Error).message));
setInterval(async () => {
  await count();
  const closed = days.closed();
  if (!closed) return;
  for (const ws of clients) { ws.send(JSON.stringify(closed)); ws.close(CLOSED); }
  await rest().catch(console.error);
}, 60_000);

onShutdown(async () => {
  for (const ws of clients) ws.close(1012, "Server restarting");
  clearTimeout(resting);
  await Promise.all([rest().catch(console.error), count()]);
});

export default server;

export const config: Config = {
  path: ["/api/*", "/live"],
  region: "fra", // close to adsb.lol's servers and to the people using this
  includedFiles: ["../../data/routes.txt.gz", "../../data/registry.csv.gz", "../../public/ref/{airports,airlines,types}.json"],
};
