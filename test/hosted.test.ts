import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import { WebSocket } from "ws";
import "../server/reference-node.ts";
import { Budget } from "../netlify/budget.ts";
import { Service } from "../server/service.ts";
import { CLOSED, web } from "../server/web.ts";
import type { ClosedMessage } from "../shared/protocol.ts";

const HOUR = 3_600_000, DAY = 24 * HOUR;

test("viewing hours are counted over 31 days, across servers, and free up again", async () => {
  let kept: Record<string, number> | null = null, now = Date.parse("2026-12-24T10:00:00Z");
  const store = { load: async () => structuredClone(kept), save: async (d: Record<string, number>) => { kept = structuredClone(d); } };
  const open = () => Budget.open(store, 40, () => now);

  const a = await open();
  now += 30 * HOUR; // to the 25th
  await a.count();
  assert.equal(a.closed(), null);
  now += 3 * DAY;
  const b = await open(), c = await open(); // two servers overlap while one replaces the other
  now += 4 * HOUR;
  await b.count();
  await c.count();
  assert.ok(Math.abs(Object.values(kept!).reduce((s, x) => s + x) - 38 * HOUR) < 60_000);
  now += 3 * HOUR;
  assert.ok(c.closed(), "also counts what is not stored yet");
  await c.count();
  const closed = c.closed()!;
  assert.equal(new Date(closed.until).toISOString().slice(0, 10), "2027-01-25");
  now = closed.until;
  assert.equal((await open()).closed(), null, "open again on the promised day");
});

test("a closed server says so, and other sites cannot use the feed", async (t) => {
  let closed: ClosedMessage | null = null, visits = 0;
  const { server } = web(express(), new Service({ list: () => [], read: async () => Buffer.alloc(0), write() {}, remove() {}, saveIndex() {} }), {
    closed: () => closed, admit: (q) => !q.headers.origin || q.headers.origin === "https://radar.example", joined: () => { visits++; },
  });
  await new Promise<void>((r) => server.listen(0, r));
  t.after(() => server.close());
  const at = `localhost:${(server.address() as AddressInfo).port}`;
  const visit = (origin?: string) => new Promise<{ code: number; first: string }>((done) => {
    let first = "";
    const ws = new WebSocket(`ws://${at}/live`, { origin });
    ws.on("message", (d) => { first ||= String(d); if (!closed) ws.close(); });
    ws.on("error", () => done({ code: 0, first }));
    ws.on("close", (code) => done({ code, first }));
  });
  assert.equal(JSON.parse((await visit("https://radar.example")).first).type, "status");
  assert.equal((await visit("https://elsewhere.example")).code, 0);
  assert.equal(visits, 1);
  assert.equal((await fetch(`http://${at}/api/status`)).status, 200);
  closed = { type: "closed", hours: 40, until: Date.now() };
  const v = await visit();
  assert.equal(v.code, CLOSED);
  assert.deepEqual(JSON.parse(v.first), closed);
  assert.equal((await fetch(`http://${at}/api/status`)).status, 503);
  assert.equal(visits, 1);
});
