import { mkdirSync } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { config } from "./config.ts";
import { HttpError, request } from "./http.ts";
import { radar } from "./weather.ts";

/** Imagery the server is willing to proxy. Nothing else can be fetched through it. */
const SETS: Record<string, { max: number; url: (z: number, x: number, y: number) => string }> = {
  sentinel: { max: 14, url: (z, x, y) => `https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2020_3857/default/g/${z}/${y}/${x}.jpg` },
  bluemarble: { max: 8, url: (z, x, y) => `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/BlueMarble_ShadedRelief_Bathymetry/default/GoogleMapsCompatible_Level8/${z}/${y}/${x}.jpeg` },
};

const inflight = new Map<string, Promise<{ body: Buffer; type: string }>>();
let written = 0;
mkdirSync(config.tileCache.dir, { recursive: true });

function valid(z: number, x: number, y: number, max: number) {
  return [z, x, y].every(Number.isInteger) && z >= 0 && z <= max && x >= 0 && y >= 0 && x < 2 ** z && y < 2 ** z;
}

export async function tile(set: string, z: number, x: number, y: number): Promise<{ body: Buffer; type: string }> {
  const def = Object.hasOwn(SETS, set) ? SETS[set] : undefined;
  if (!def || !valid(z, x, y, def.max)) throw new HttpError(404, "no such tile");
  const file = join(config.tileCache.dir, set, String(z), String(x), `${y}.jpg`);
  try {
    const body = await readFile(file);
    const now = new Date();
    utimes(file, now, now).catch(() => {});
    return { body, type: "image/jpeg" };
  } catch {
    /* not cached yet */
  }
  return share(file, async () => {
    const res = await request(def.url(z, x, y));
    const body = Buffer.from(await res.arrayBuffer());
    const type = res.headers.get("content-type") ?? "image/jpeg";
    if (type.startsWith("image/")) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, body);
      written += body.length;
      if (written > 30e6) { written = 0; void trim().catch(() => {}); }
    }
    return { body, type };
  });
}

export async function radarTile(z: number, x: number, y: number): Promise<{ body: Buffer; type: string }> {
  if (!valid(z, x, y, 7)) throw new HttpError(404, "no such tile");
  const frame = (await radar()).data;
  if (!frame) throw new HttpError(404, "no radar frame");
  return share(`${frame.path}/${z}/${x}/${y}`, async () => {
    const res = await request(`${frame.host}${frame.path}/256/${z}/${x}/${y}/2/1_1.png`);
    return { body: Buffer.from(await res.arrayBuffer()), type: "image/png" };
  });
}

function share(key: string, load: () => Promise<{ body: Buffer; type: string }>) {
  let p = inflight.get(key);
  if (!p) {
    p = load().finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}

/** Drop least-recently-used tiles once the cache passes its limit. */
async function trim() {
  const files: { path: string; size: number; at: number }[] = [];
  const names = await readdir(config.tileCache.dir, { recursive: true });
  for (const n of names) {
    if (!n.endsWith(".jpg")) continue;
    const s = await stat(join(config.tileCache.dir, n));
    files.push({ path: join(config.tileCache.dir, n), size: s.size, at: s.mtimeMs });
  }
  let total = files.reduce((a, f) => a + f.size, 0);
  files.sort((a, b) => a.at - b.at);
  for (const f of files) {
    if (total < config.tileCache.maxMb * 1e6 * 0.8) break;
    await rm(f.path, { force: true });
    total -= f.size;
  }
}
