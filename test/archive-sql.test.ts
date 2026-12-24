import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { sqlArchive } from "../cloud/archive-sql.ts";

test("recordings larger than one database value survive the round trip and can be removed", async () => {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...v: never[]) => { const rows = db.prepare(q).all(...v); return { toArray: () => rows }; } } as unknown as SqlStorage;
  const a = sqlArchive(sql), body = randomBytes(2_300_000);
  const meta = (id: string, start: number) => ({ id, start, end: start, times: [start], counts: [1], bytes: body.length });
  await a.write(meta("b", 2), body);
  await a.write(meta("a", 1), body.subarray(0, 10));
  assert.deepEqual(a.list().map((c) => c.id), ["a", "b"]);
  assert.ok((await a.read("b")).equals(body));
  await a.remove("b");
  assert.deepEqual(sqlArchive(sql).list().map((c) => c.id), ["a"]);
  assert.equal((await a.read("b")).length, 0);
});
