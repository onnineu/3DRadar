import assert from "node:assert/strict";
import { test } from "node:test";
import "../server/reference-node.ts";
import { config } from "../server/config.ts";
import { Scheduler } from "../server/scheduler.ts";
import { Store } from "../server/store.ts";

test("the app asks for an adsb.lol key only while none works, and uses a new one at once", async (t) => {
  config.sources = ["adsblol"];
  config.askForKey = "any";
  config.adsblolKey = "";
  const sent: (string | null)[] = [];
  let status = 401;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    sent.push(new Headers(init.headers).get("x-api-key"));
    return status === 200 ? Response.json({ ac: [] }) : new Response("", { status });
  });
  const s = new Scheduler(new Store());
  const asks = () => s.status([0, 0, 0, 0])[0].needsKey === "any";
  assert.ok(asks(), "no key yet");
  s.keyless!.useKey("expired");
  await s.glance();
  assert.ok(asks(), "a rejected key must be replaceable");
  status = 200;
  s.keyless!.useKey("good");
  await s.glance();
  assert.ok(!asks());
  assert.match(s.status([0, 0, 0, 0])[0].detail, /about 499 of 500/, "counts along when the quota is not reported");
  assert.deepEqual(sent, ["expired", "good"]);
  config.askForKey = undefined;
});
