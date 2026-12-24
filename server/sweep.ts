import { FLAG_GROUND, type Aircraft } from "../shared/protocol.ts";
import { DEG, distanceKm } from "../shared/geo.ts";

/** Radius the networks accept for one area query. */
export const CIRCLE_NM = 250;

/** Areas to visit first, before anything is known about where the traffic is. */
const SEEDS: [number, number][] = [
  [51, 0], [50, 8], [45, 9], [41, 2], [40, -4], [55, 12], [60, 25], [52, 20], [41, 29], [25, 55], [28, 77], [19, 73], [14, 101], [2, 104], [22, 114], [31, 121], [39, 116], [36, 128], [35, 138],
  [-34, 151], [-37, 145], [41, -74], [39, -77], [41, -88], [34, -84], [28, -82], [30, -95], [33, -97], [39, -105], [33, -112], [34, -118], [37, -122], [47, -122], [45, -93], [44, -79], [19, -99], [-23, -46], [-34, -58], [-26, 28], [55, 37],
];

interface Cell { lat: number; lon: number; last: number; found: number; debt: number }

/**
 * Chooses which area to ask about next when a network only answers "what is near this point".
 *
 * The world is covered by fixed overlapping circles. Each turn goes to the one where the most
 * aircraft have gone the longest without a new position, so busy skies are visited every minute or
 * two and empty ocean hardly ever. Every tenth turn explores somewhere it has not looked for a while.
 */
export class Sweep {
  readonly cells: Cell[] = [];
  private table = new Int16Array(360 * 180);
  private turn = 0;

  constructor() {
    const step = ((CIRCLE_NM * 1.852) / 111.2) * 1.4; // tight enough to overlap wherever neighbouring rows fall out of step
    const rows = Math.ceil(168 / step);
    for (let r = 0; r <= rows; r++) {
      const lat = -84 + (168 * r) / rows;
      const n = Math.max(1, Math.ceil((360 * Math.cos(lat * DEG)) / (step * 1.01)));
      for (let k = 0; k < n; k++) this.cells.push({ lat, lon: -180 + ((k + (r % 2) / 2) * 360) / n, last: 0, found: 0, debt: 0 });
    }
    for (let y = 0; y < 180; y++)
      for (let x = 0; x < 360; x++) {
        let best = 0, bestKm = Infinity;
        for (let i = 0; i < this.cells.length; i++) {
          const c = this.cells[i];
          if (Math.abs(c.lat - (y - 89.5)) > 9) continue;
          const d = distanceKm(c.lat, c.lon, y - 89.5, x - 179.5);
          if (d < bestKm) { best = i; bestKm = d; }
        }
        this.table[y * 360 + x] = best;
      }
    for (const [lat, lon] of SEEDS) this.cells[this.cellAt(lat, lon)].found = 60;
  }

  cellAt(lat: number, lon: number): number {
    const y = Math.max(0, Math.min(179, Math.floor(lat + 90))), x = Math.max(0, Math.min(359, Math.floor(lon + 180)));
    return this.table[y * 360 + x];
  }

  /** `focus` boosts the regions people are looking at. */
  next(aircraft: Iterable<Aircraft>, focus: { lat: number; lon: number; km: number }[], now = Date.now()): Cell {
    const { cells } = this;
    if (++this.turn % 10 === 0) return this.visit(cells.reduce((a, b) => (b.last < a.last ? b : a)), now);
    for (const c of cells) c.debt = Math.min(c.found, 200) * Math.min(300, (now - c.last) / 1000) * 0.15;
    const waiting = new Float64Array(cells.length);
    for (const a of aircraft) {
      const i = this.cellAt(a.lat, a.lon), c = cells[i];
      const age = Math.max(0, Math.min(300, (now - a.fix) / 1000));
      // Still old right after a visit: this network cannot see it, so going back will not help.
      const unseen = c.last > 0 && a.fix < c.last - 20_000;
      waiting[i] += age * (unseen ? 0.05 : a.flags & FLAG_GROUND ? 0.3 : 1);
    }
    let best = cells[0], bestScore = -1;
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      let score = Math.max(waiting[i], c.debt);
      if (score > 0 && focus.some((f) => distanceKm(f.lat, f.lon, c.lat, c.lon) < f.km)) score *= 3;
      if (score > bestScore) { best = c; bestScore = score; }
    }
    return this.visit(best, now);
  }

  private visit(c: Cell, now: number): Cell {
    c.last = now;
    return c;
  }
}
