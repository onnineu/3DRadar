const WINDOW = 600; // ms
const FAST = 57, SLOW = 55; // frames per second

/**
 * Keeps the motion at 60 frames per second: draws at a lower resolution when the graphics card is late, and
 * at a higher one again when it has time to spare. Lowering that does not help is taken back.
 */
export class Pace {
  /** Share of the full resolution to draw at. */
  scale = 1;
  private n = 0;
  private time = 0;
  private work = 0;
  private worst = 0;
  private skip = 5; // the first seconds go to loading
  private slow = 0;
  private good = 0;
  private need = 8;
  private hold = 0;
  private holdFor = 40;
  private sinceRise = 99;
  private drops: { scale: number; fps: number }[] = [];

  constructor(private floor = 0.5) {}

  /** Takes the time since the last frame and the part of it spent on this thread. True when `scale` has changed. */
  frame(gap: number, work: number): boolean {
    if (gap > 250) { this.reset(); return false; } // hidden tab, or a stall that no resolution would cure
    this.n++; this.time += gap; this.work += work; this.worst = Math.max(this.worst, gap);
    if (this.time < WINDOW) return false;
    // One late frame in a window is a hitch, not a trend.
    const mean = this.n > 4 ? (this.time - this.worst) / (this.n - 1) : this.time / this.n, busy = this.work / this.time;
    this.reset();
    return this.judge(1000 / mean, busy);
  }
  private reset() { this.n = this.time = this.work = this.worst = 0; }

  private judge(fps: number, busy: number): boolean {
    if (this.skip > 0) { this.skip--; return false; }
    if (this.hold > 0) { this.hold--; return false; }
    this.sinceRise++;
    this.slow = fps < SLOW ? this.slow + 1 : 0;
    this.good = fps >= FAST ? this.good + 1 : 0;
    if (this.good > 2) this.drops = [];
    if (this.slow >= 2 && busy < 0.6) {
      const first = this.drops[0];
      if (this.drops.length >= 2 && fps < first.fps * 1.08) {
        // Something else sets the pace, such as a screen saving power: go back to the sharp picture.
        this.scale = first.scale;
        this.drops = [];
        this.hold = this.holdFor;
        this.holdFor = Math.min(this.holdFor * 2, 1000);
        this.slow = 0;
        return true;
      }
      if (this.scale <= this.floor) return false;
      if (this.sinceRise < 6) this.need = Math.min(this.need * 2, 128);
      this.drops.push({ scale: this.scale, fps });
      this.scale = Math.max(this.floor, this.scale * Math.max(0.7, Math.min(0.92, Math.sqrt(fps / 60) * 0.98)));
      this.slow = this.good = 0;
      this.skip = 1;
      return true;
    }
    if (this.good >= this.need && this.scale < 1) {
      this.scale = Math.min(1, this.scale * 1.12);
      this.good = this.sinceRise = 0;
      this.skip = 1;
      return true;
    }
    return false;
  }
}
