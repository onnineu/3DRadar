import { decodeFrame, type HistoryIndex, type Identity, type Position } from "../../shared/protocol.ts";
import { get, set, setPlayback } from "../state.ts";
import { api } from "./api.ts";
import { breathe } from "./breathe.ts";
import { RECORDING } from "./edition.ts";

export interface Snapshot { time: number; positions: Map<number, Position>; identity: (icao: number) => Identity | undefined }
interface Chunk { id: string; frames: Snapshot[] }

/** Longest silence between two snapshots that is still played as continuous. */
const MAX_GAP = 6 * 60_000;

/** Plays the server's recordings. Every position shown is a recorded fix or lies between two of them. */
export class Player {
  private chunks = new Map<string, Promise<Chunk>>();
  private times: { t: number; chunk: string; i: number }[] = [];
  private at = -1;
  private seekToken = 0;
  time = 0;

  constructor(private show: (a: Snapshot, b: Snapshot | null, reset: boolean) => void) {}

  async refresh(): Promise<HistoryIndex | null> {
    try {
      const r = await api("/api/history");
      if (!r.ok) throw new Error(String(r.status));
      const index = (await r.json()) as HistoryIndex;
      const cur = this.times[this.at]?.t;
      this.times = index.chunks.flatMap((c) => c.times.map((t, i) => ({ t, chunk: c.id, i })));
      if (cur !== undefined) this.at = this.times.findIndex((x) => x.t === cur);
      for (const c of index.chunks) if (c.open) this.chunks.delete(c.id);
      set({ history: index });
      return index;
    } catch {
      return null;
    }
  }

  get range(): [number, number] | null { return this.times.length > 1 ? [this.times[0].t, this.times.at(-1)!.t] : null; }

  private load(id: string): Promise<Chunk> {
    let p = this.chunks.get(id);
    if (!p) {
      p = api(`/api/history/${id}`).then(async (r) => {
        if (!r.ok) throw new Error(`recording chunk: HTTP ${r.status}`);
        const buf = await r.arrayBuffer();
        const frames: Snapshot[] = [];
        const ids = new Map<number, { i: number; d: Identity }[]>();
        for (let o = 0; o < buf.byteLength; ) {
          const { frame, bytes } = decodeFrame(buf, o);
          const i = frames.length;
          for (const d of frame.identities) { const l = ids.get(d.icao); if (l) l.push({ i, d }); else ids.set(d.icao, [{ i, d }]); }
          frames.push({ time: frame.time, positions: new Map(frame.positions.map((p) => [p.icao, p])), identity: (icao) => ids.get(icao)?.findLast((e) => e.i <= i)?.d });
          o += bytes;
          await breathe();
        }
        return { id, frames };
      });
      p.catch(() => this.chunks.delete(id));
      this.chunks.set(id, p);
      while (this.chunks.size > 6) this.chunks.delete(this.chunks.keys().next().value!);
    }
    return p;
  }

  private indexAt(t: number): number {
    let lo = 0, hi = this.times.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (this.times[m].t <= t) lo = m; else hi = m - 1; }
    return lo;
  }

  async seek(t: number, reset = false) {
    const range = this.range;
    if (!range) return;
    this.time = Math.max(range[0], Math.min(range[1], t));
    await this.settle(reset);
  }

  private async settle(reset: boolean) {
    const i = this.indexAt(this.time);
    if (i === this.at && !reset) return;
    const token = ++this.seekToken;
    this.at = i;
    const a = this.times[i], b = this.times[i + 1];
    const joined = b && b.t - a.t <= MAX_GAP ? b : undefined;
    setPlayback({ loading: true, gap: Boolean(b) && !joined });
    try {
      const [ca, cb] = await Promise.all([this.load(a.chunk), joined ? this.load(joined.chunk) : null]);
      if (token !== this.seekToken) return;
      const sa = ca.frames[a.i];
      if (!sa) return;
      this.show(sa, (joined && cb?.frames[joined.i]) || null, reset);
      setPlayback({ loading: false, count: sa.positions.size });
      const ahead = this.times[i + 6];
      if (ahead) void this.load(ahead.chunk).catch(() => {});
    } catch {
      if (token === this.seekToken) { this.at = -1; setPlayback({ loading: false, gap: true }); }
    }
  }

  /** Advance the playback clock. Holds while data loads and jumps over outages instead of inventing traffic. */
  step(dtMs: number) {
    const p = get().playback;
    const range = this.range;
    if (!p.playing || p.loading || !range) return;
    let t = this.time + dtMs * p.speed;
    const a = this.times[this.at], b = this.times[this.at + 1];
    if (a && b && b.t - a.t > MAX_GAP && t > a.t && t < b.t) t = p.speed > 0 ? b.t : a.t;
    // A page that only has its recording starts it again.
    if (RECORDING && t >= range[1]) { void this.seek(range[0], true); return; }
    if (t >= range[1] || t <= range[0]) setPlayback({ playing: false });
    this.time = Math.max(range[0], Math.min(range[1], t));
    void this.settle(false);
  }

  stop() { this.at = -1; this.seekToken++; }
}
