import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Archive, ChunkMeta } from "./history.ts";

/** Recordings as files in one folder, with an index beside them. */
export function fileArchive(dir: string): Archive {
  const index = join(dir, "index.json"), file = (id: string) => join(dir, `${id}.bin.gz`);
  mkdirSync(dir, { recursive: true });
  return {
    list() {
      if (!existsSync(index)) return [];
      try {
        return (JSON.parse(readFileSync(index, "utf8")) as ChunkMeta[]).filter((c) => existsSync(file(c.id)));
      } catch {
        console.warn("history index unreadable, starting a new one");
        return [];
      }
    },
    read: (id) => readFile(file(id)),
    write: (meta, body) => writeFile(file(meta.id), body),
    remove: (id) => rm(file(id), { force: true }),
    async saveIndex(all) {
      await writeFile(index + ".tmp", JSON.stringify(all));
      await rename(index + ".tmp", index);
    },
  };
}
