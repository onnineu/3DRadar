import type { Archive, ChunkMeta } from "../server/history.ts";

const PART = 1_000_000; // a single SQLite value may hold 2 MB

/** Recordings in the Durable Object's own database. */
export function sqlArchive(sql: SqlStorage): Archive {
  sql.exec("CREATE TABLE IF NOT EXISTS chunks (id TEXT PRIMARY KEY, start INTEGER NOT NULL, meta TEXT NOT NULL)");
  sql.exec("CREATE TABLE IF NOT EXISTS parts (id TEXT NOT NULL, n INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY (id, n)) WITHOUT ROWID");
  return {
    list: () => sql.exec<{ meta: string }>("SELECT meta FROM chunks ORDER BY start").toArray().map((r) => JSON.parse(r.meta) as ChunkMeta),
    read: async (id) => Buffer.concat(sql.exec<{ body: ArrayBuffer }>("SELECT body FROM parts WHERE id = ? ORDER BY n", id).toArray().map((r) => Buffer.from(r.body))),
    // No awaits between the statements, so Cloudflare commits them together.
    write(meta, body) {
      for (let n = 0; n * PART < body.length; n++) sql.exec("INSERT OR REPLACE INTO parts VALUES (?, ?, ?)", meta.id, n, new Uint8Array(body.subarray(n * PART, (n + 1) * PART)));
      sql.exec("INSERT OR REPLACE INTO chunks VALUES (?, ?, ?)", meta.id, meta.start, JSON.stringify(meta));
    },
    remove(id) {
      sql.exec("DELETE FROM chunks WHERE id = ?", id);
      sql.exec("DELETE FROM parts WHERE id = ?", id);
    },
    saveIndex() {}, // every write above already updates it
  };
}
