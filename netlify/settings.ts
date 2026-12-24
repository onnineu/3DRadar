// Imported before anything else: the settings of the Netlify version. Values set on the Netlify site win.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

const settings = {
  SOURCES: "adsblol,adsbfi",
  OFF_REASON: "Not used by the hosted version",
  ASK_FOR_KEY: "any",
  HISTORY_MAX_MB: "300",
  TRAIL_POINTS: "200",
};
for (const [k, v] of Object.entries(settings)) process.env[k] ??= v;

// The tables are packed beside the bundled server, keeping their folders.
let dir = import.meta.dirname;
while (!existsSync(join(dir, "data/routes.txt.gz")) && dirname(dir) !== dir) dir = dirname(dir);
process.env.RADAR_ROOT ??= dir;
