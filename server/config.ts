import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Hosts without a file system (Cloudflare) have no module path; nothing there reads from ROOT.
export const ROOT = process.env.RADAR_ROOT ?? (import.meta.url ? join(dirname(fileURLToPath(import.meta.url)), "..") : "/");

// Minimal .env support so `npm start` works without extra tooling. Real environment variables win.
const envFile = join(ROOT, ".env");
if (existsSync(envFile))
  for (const line of readFileSync(envFile, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }

const num = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return process.env[name] && Number.isFinite(v) ? v : fallback;
};

export const config = {
  port: num("PORT", 8080),
  sources: (process.env.SOURCES ?? "opensky,adsblol,airplaneslive,adsbfi").split(",").map((s) => s.trim()).filter(Boolean),
  /** What the status panel says about networks left out of SOURCES. */
  offReason: process.env.OFF_REASON ?? "Switched off",
  opensky: {
    api: process.env.OPENSKY_API ?? "https://opensky-network.org/api",
    auth: process.env.OPENSKY_AUTH ?? "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token",
    clientId: process.env.OPENSKY_CLIENT_ID ?? "",
    clientSecret: process.env.OPENSKY_CLIENT_SECRET ?? "",
  },
  adsblol: process.env.ADSBLOL_API ?? "https://api.adsb.lol",
  adsblolKey: process.env.ADSBLOL_API_KEY ?? "",
  /** Lets the app ask for an adsb.lol key: "any" kind, or only a "requested" one where anonymous keys are refused. */
  askForKey: (["any", "requested"] as const).find((k) => k === process.env.ASK_FOR_KEY),
  airplaneslive: process.env.AIRPLANESLIVE_API ?? "https://api.airplanes.live",
  airplanesliveKey: process.env.AIRPLANESLIVE_API_KEY ?? "",
  adsbfi: process.env.ADSBFI_API ?? "https://opendata.adsb.fi/api",
  /** Minimum spacing between requests to one community API. Their published limit is 1 per second. */
  requestSpacingMs: Math.max(1000, num("REQUEST_SPACING_MS", 1250)),
  history: {
    dir: process.env.HISTORY_DIR ?? join(ROOT, "data/history"),
    hours: num("HISTORY_HOURS", 24),
    intervalMs: num("HISTORY_INTERVAL_S", 60) * 1000,
    maxMb: num("HISTORY_MAX_MB", 1500),
  },
  /** Positions remembered per aircraft for its trail and altitude chart. */
  trailPoints: num("TRAIL_POINTS", 500),
  tileCache: { dir: process.env.TILE_CACHE_DIR ?? join(ROOT, "data/tile-cache"), maxMb: num("TILE_CACHE_MB", 512) },
};
