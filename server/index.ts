import { existsSync } from "node:fs";
import { join } from "node:path";
import compression from "compression";
import express from "express";
import { SOURCE_LABEL } from "../shared/protocol.ts";
import "./reference-node.ts";
import { fileArchive } from "./archive-files.ts";
import { ROOT, config } from "./config.ts";
import { airports, datasetSizes } from "./reference.ts";
import { Service } from "./service.ts";
import { radarTile, tile } from "./tiles.ts";
import { web } from "./web.ts";
import { clouds } from "./weather.ts";

const service = new Service(fileArchive(config.history.dir));

/* ---------- HTTP ---------- */

const app = express();
app.disable("x-powered-by");
app.use(compression({ threshold: 1024 }));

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

const site = join(ROOT, "dist");
if (existsSync(site)) {
  app.use("/assets", express.static(join(site, "assets"), { immutable: true, maxAge: "1y" }));
  app.use(express.static(site, { maxAge: "1h", setHeaders: (res, p) => { if (p.endsWith(".html")) res.setHeader("cache-control", "no-cache"); } }));
}

const { server } = web(app, service);

/* ---------- Start ---------- */

service.start();
const { opensky } = service.scheduler;
if (opensky.authenticated && config.sources.includes("opensky"))
  setTimeout(() => {
    service.backfill().then((n) => console.log(`history: seeded ${n} snapshots from OpenSky`), (e) => console.warn(`history: no backfill (${e.message})`));
  }, 15_000).unref();

server.listen(config.port, () => {
  const size = datasetSizes();
  console.log(`FLIGHT RADAR 3D on http://localhost:${config.port}`);
  console.log(`  ${size.registry} aircraft, ${size.routes} routes, ${airports.length} airports loaded`);
  console.log(`  sources: ${config.sources.map((s) => SOURCE_LABEL[["opensky", "adsblol", "airplaneslive", "adsbfi"].indexOf(s)] ?? s).join(", ")}${config.sources.includes("opensky") ? (opensky.authenticated ? " (OpenSky authenticated)" : " (OpenSky anonymous: one global snapshot per 15 min)") : ""}`);
});

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    // Keep the chunk in progress; give up after two seconds rather than hang.
    void Promise.race([service.history.flush(), new Promise((r) => setTimeout(r, 2000))]).finally(() => process.exit(0));
  });
