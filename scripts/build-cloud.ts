// Builds the Cloudflare version into dist-cloud/: static files in site/, the server script in worker.js.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { build as bundle } from "esbuild";
import { build as site } from "vite";
import "../server/reference-node.ts";
import { typesByFleetSize } from "../server/reference.ts";

const root = join(import.meta.dirname, ".."), out = join(root, "dist-cloud"), files = join(out, "site");

process.env.VITE_DIRECT_IMAGES = "1";
await site({ root, logLevel: "warn", build: { outDir: files, emptyOutDir: true } });

mkdirSync(join(files, "data/registry"), { recursive: true });
writeFileSync(join(files, "data/routes.txt.gz"), readFileSync(join(root, "data/routes.txt.gz")));
writeFileSync(join(files, "data/fleet.json"), JSON.stringify(typesByFleetSize().slice(0, 3000)));

// One registry file per first two digits. Each row sits between line breaks, so it can be found with one search.
const shards = new Map<string, string[]>();
for (const row of gunzipSync(readFileSync(join(root, "data/registry.csv.gz"))).toString("utf8").split("\n")) {
  if (!row) continue;
  const key = row.slice(0, 2);
  (shards.get(key) ?? shards.set(key, []).get(key)!).push(row);
}
for (const [key, rows] of shards) writeFileSync(join(files, `data/registry/${key}.csv.gz`), gzipSync(`\n${rows.join("\n")}\n`, { level: 9 }));

writeFileSync(join(files, "_headers"), "/*\n  X-Content-Type-Options: nosniff\n/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n/textures/*\n  Cache-Control: public, max-age=604800\n");

const r = await bundle({
  entryPoints: [join(root, "cloud/worker.ts")], outfile: join(out, "worker.js"),
  bundle: true, minify: true, format: "esm", target: "es2022", platform: "neutral", external: ["cloudflare:workers", "node:*"], metafile: true, logLevel: "warning",
});
console.log(`dist-cloud: ${shards.size} registry files, worker.js ${(Object.values(r.metafile.outputs)[0].bytes / 1024).toFixed(0)} kB`);
