import { promisify } from "node:util";
import { gzip as gzipCb } from "node:zlib";
import { encodeFrame, FrameType, type HistoryIndex, type Identity, type Position } from "../shared/protocol.ts";
import { config } from "./config.ts";
import { sleep } from "./http.ts";
import type { Observation, Store } from "./store.ts";

const gzip = promisify(gzipCb);
const CHUNK_MS = 10 * 60_000;

export interface ChunkMeta { id: string; start: number; end: number; times: number[]; counts: number[]; bytes: number }

/** Where finished chunks live: files on a normal server, SQLite on Cloudflare. */
export interface Archive {
  list(): ChunkMeta[];
  read(id: string): Promise<Buffer>;
  write(meta: ChunkMeta, body: Buffer): Promise<void> | void;
  remove(id: string): Promise<void> | void;
  saveIndex(all: ChunkMeta[]): Promise<void> | void;
}

/**
 * Records what the live feed actually showed, so the timeline can play it back.
 * Each chunk holds ten minutes of snapshots and is self-contained.
 */
export class History {
  private chunks: ChunkMeta[] = [];
  private open: { meta: ChunkMeta; frames: Uint8Array[]; ids: Map<number, string> } | null = null;
  private lock: Promise<unknown> = Promise.resolve();

  constructor(private store: Store, private archive: Archive) {
    this.chunks = archive.list();
  }

  /** Writers touch the open chunk across awaits, so they take turns. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn);
    this.lock = run.catch(() => {});
    return run;
  }


  async record(now = Date.now()) {
    const list = [...this.store.aircraft.values()].filter((a) => now - a.fix < 5 * 60_000);
    if (!list.length) return; // an outage stays a gap in the timeline
    await this.exclusive(() => this.append(now, list, list));
  }

  private async append(time: number, positions: Position[], identities: Identity[]) {
    if (this.open && Math.floor(time / CHUNK_MS) !== Math.floor(this.open.meta.start / CHUNK_MS)) await this.close();
    this.open ??= { meta: { id: String(Math.round(time / 1000)), start: time, end: time, times: [], counts: [], bytes: 0 }, frames: [], ids: new Map() };
    const { meta, frames, ids } = this.open;
    const changed = identities.filter((i) => {
      const key = `${i.callsign}|${i.reg}|${i.type}|${i.origin}|${i.dest}|${i.category}|${i.icon}`;
      if (ids.get(i.icao) === key) return false;
      ids.set(i.icao, key);
      return true;
    });
    frames.push(encodeFrame({ type: FrameType.Full, time, positions, identities: changed, removed: [] }));
    meta.end = time;
    meta.times.push(time);
    meta.counts.push(positions.length);
  }

  private async close() {
    if (!this.open) return;
    const { meta, frames } = this.open;
    this.open = null;
    const body = await gzip(Buffer.concat(frames), { level: 6 });
    meta.bytes = body.length;
    await this.archive.write(meta, body);
    this.chunks.push(meta);
    this.chunks.sort((a, b) => a.start - b.start);
    await this.prune();
    await this.archive.saveIndex(this.chunks);
  }

  /** Finish the chunk in progress, so nothing is lost if this process goes away. */
  flush() { return this.exclusive(() => this.close()); }

  private async prune() {
    const cutoff = Date.now() - config.history.hours * 3_600_000;
    let total = this.chunks.reduce((s, c) => s + c.bytes, 0);
    while (this.chunks.length && (this.chunks[0].end < cutoff || total > config.history.maxMb * 1e6)) {
      const c = this.chunks.shift()!;
      total -= c.bytes;
      await this.archive.remove(c.id);
    }
  }

  /** Seed the last hour from OpenSky's lookback when credentials allow it. */
  async backfill(load: (atSeconds: number) => Promise<Observation[]>, toFrame: (o: Observation[]) => { positions: Position[]; identities: Identity[] }) {
    const now = Date.now();
    const newest = this.chunks.at(-1)?.end ?? 0;
    const chunk: { time: number; positions: Position[]; identities: Identity[] }[] = [];
    for (let t = now - 55 * 60_000; t < now - 2 * 60_000; t += 5 * 60_000) {
      if (t < newest) continue;
      chunk.push({ time: t, ...toFrame(await load(Math.floor(t / 1000))) });
      await sleep(3000);
    }
    await this.exclusive(async () => {
      const live = this.open;
      this.open = null;
      for (const c of chunk) if (c.positions.length) await this.append(c.time, c.positions, c.identities);
      await this.close();
      this.open = live;
    });
    return chunk.length;
  }

  index(): HistoryIndex {
    const strip = (c: ChunkMeta, open: boolean) => ({ id: c.id, start: c.start, end: c.end, times: c.times, counts: c.counts, open });
    return {
      now: Date.now(), retentionHours: config.history.hours, intervalMs: config.history.intervalMs,
      chunks: [...this.chunks.map((c) => strip(c, false)), ...(this.open ? [strip(this.open.meta, true)] : [])],
    };
  }

  span() {
    const first = this.chunks[0]?.start ?? this.open?.meta.start ?? null;
    const last = this.open?.meta.end ?? this.chunks.at(-1)?.end ?? null;
    return { from: first, to: last, snapshots: this.chunks.reduce((s, c) => s + c.times.length, 0) + (this.open?.meta.times.length ?? 0) };
  }

  async chunk(id: string): Promise<{ body: Buffer; open: boolean } | null> {
    if (this.open?.meta.id === id) return { body: await gzip(Buffer.concat(this.open.frames), { level: 3 }), open: true };
    if (!this.chunks.some((c) => c.id === id)) return null;
    return { body: await this.archive.read(id), open: false };
  }
}
