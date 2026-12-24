import { config } from "./config.ts";
import { UA } from "./http.ts";
import type { Service } from "./service.ts";

let triedAt = 0;

/**
 * Takes an adsb.lol key from the app, only while none works. It is tried first, then handed to `save`;
 * no answer ever contains it.
 */
export async function takeKey(service: Service, pasted: string, save: (key: string) => Promise<void>): Promise<Response> {
  const say = (status: number, error: string) => Response.json({ error }, { status });
  const network = service.scheduler.keyless;
  if (!network) return say(409, "A working key is already in place.");
  // The format is not documented, so take whatever was pasted, even with words around it; adsb.lol is the judge.
  const text = pasted.slice(0, 4000).trim(), key = /sk-lol-[^\s"'<>]+/.exec(text)?.[0] ?? text;
  if (!/^[!-~]{8,1000}$/.test(key)) return say(400, "That does not look like an adsb.lol key. It starts with sk-lol-.");
  if (Date.now() - triedAt < 3000) return say(429, "One moment, then try again.");
  triedAt = Date.now();
  const answer = await fetch(`${config.adsblol}/v2/type/A388`, { headers: { "user-agent": UA, "x-api-key": key }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
  const words = answer?.ok ? "" : ((await answer?.text().catch(() => "")) ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  if (answer?.ok) await answer.body?.cancel();
  if (answer?.status === 401 || answer?.status === 403) return say(400, `adsb.lol does not accept that key. It answered: ${answer.status} ${words}`);
  // 429 is a genuine key that has used up today's requests. Keep it; tomorrow it works.
  if (!answer?.ok && answer?.status !== 429) return say(502, "adsb.lol is not answering right now. Try again in a minute.");
  await save(key);
  config.adsblolKey = key;
  network.useKey(key);
  return Response.json({ ok: true });
}
