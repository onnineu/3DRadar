import { DEG, wrapPi } from "../../shared/geo.ts";
import { FLAG_GROUND } from "../../shared/protocol.ts";
import { airportCode, ref, type Airport } from "../net/reference.ts";
import type { AircraftLayer, Plane, Shown } from "./aircraft.ts";
import { CATEGORY_HEX } from "./palette.ts";
import type { Screen, View } from "./view.ts";

export interface Cluster { lon: number; lat: number; count: number }
interface Label { kind: "plane" | "airport"; plane?: Plane; airport?: Airport }

const SANS = '"B612", sans-serif';
const MONO = '"B612 Mono", monospace';
const BOLD = `700 13px ${SANS}`, NAME = `400 11px ${SANS}`, PLAIN = `400 10.5px ${SANS}`, DATA = `400 10px ${MONO}`;

const smooth = (a: number, b: number, v: number) => { const t = Math.max(0, Math.min(1, (v - a) / (b - a))); return t * t * (3 - 2 * t); };

/** Text and brackets drawn on a 2D canvas above the globe, in lock-step with the 3D frame. */
export class Overlay {
  private ctx: CanvasRenderingContext2D;
  private labels: Label[] = [];
  private pickedAt = 0;
  private scr: Screen = { x: 0, y: 0, depth: 0, visible: false };
  clusters: (Cluster & { x: number; y: number; r: number; on: boolean })[] = [];
  private clusterAt = 0;
  private size = "";
  private dpr = 1;
  /** Ready-made labels. Outlined text is slow to draw afresh in every frame. */
  private prints = new Map<string, { image: HTMLCanvasElement; w: number; h: number }>();

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext("2d")!;
    document.fonts?.addEventListener("loadingdone", () => this.prints.clear());
  }

  resize(w: number, h: number, dpr: number) {
    const size = `${w}x${h}@${dpr}`;
    if (size === this.size) return;
    this.size = size;
    this.dpr = dpr;
    this.prints.clear();
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  draw(o: {
    view: View; layer: AircraftLayer; planes: Map<number, Plane>; now: number; t: number;
    selected: Plane | null; hover: Plane | null; hoverAirport: Airport | null; selectedAirport: Airport | null; ends: [Airport | null, Airport | null];
    showClusters: boolean; reserved: [number, number, number, number][]; showLabels: boolean; airportRank: number; showAircraft: boolean;
  }) {
    const { view } = o, c = this.ctx;
    c.clearRect(0, 0, view.width, view.height);
    if (!ref.ready) return;
    if (o.showClusters && o.showAircraft) this.drawClusters(o);
    else this.clusters = [];
    if (o.t - this.pickedAt > 260) { this.pickedAt = o.t; this.choose(o); }
    c.textBaseline = "middle";
    for (const l of this.labels) {
      if (l.airport && !o.ends.includes(l.airport) && l.airport !== o.selectedAirport && l.airport !== o.hoverAirport) this.airport(view, l.airport, 0.86, false);
      else if (l.plane && l.plane.slot >= 0 && l.plane !== o.selected && l.plane !== o.hover) this.plane(o, l.plane, false);
    }
    for (const a of o.ends) if (a) this.airport(view, a, 1, true, o.t);
    if (o.selectedAirport) this.airport(view, o.selectedAirport, 1, true, o.t);
    if (o.hoverAirport && o.hoverAirport !== o.selectedAirport) this.airport(view, o.hoverAirport, 1, true, o.t);
    if (o.hover && o.hover !== o.selected && o.hover.slot >= 0) this.plane(o, o.hover, true);
    if (o.selected && o.selected.slot >= 0) this.reticle(o, o.selected);
  }

  /** Pick a non-overlapping set of labels a few times a second; positions still update every frame. */
  private choose(o: Parameters<Overlay["draw"]>[0]) {
    const { view } = o;
    const alt = view.altitude;
    const boxes: [number, number, number, number][] = [];
    const out: Label[] = [];
    for (const r of o.reserved) boxes.push(r); // the interface sits on top of these
    const place = (x: number, y: number, w: number, h: number) => {
      for (const b of boxes) if (x < b[0] + b[2] && x + w > b[0] && y < b[1] + b[3] && y + h > b[1]) return false;
      boxes.push([x, y, w, h]);
      return true;
    };
    const s = this.scr;
    const near = view.radius() * 1.05;
    const inView = (lon: number, lat: number) => {
      const dLat = Math.abs(lat * DEG - view.lat);
      return dLat < near && Math.abs(wrapPi(lon * DEG - view.lon)) * Math.cos(Math.max(Math.abs(view.lat) - 0.05, 0)) < near * 1.4;
    };
    for (const a of [o.selectedAirport, ...o.ends]) {
      if (!a) continue;
      const p = view.project(a.lon * DEG, a.lat * DEG, 0, s);
      if (p.visible) boxes.push([p.x - 10, p.y - 12, 110, 32]);
    }
    if (o.airportRank > 0 && alt < 1.1) {
      const min = alt < 0.03 ? 1 : alt < 0.14 ? 2 : 3;
      const limit = alt < 0.5 ? 46 : 26;
      let n = 0;
      for (const a of ref.airports) {
        if (a.size < min || n >= limit) break; // sorted by size
        if (o.airportRank === 1 && a.size < 3) break;
        if (!inView(a.lon, a.lat)) continue;
        const p = view.project(a.lon * DEG, a.lat * DEG, 0, s);
        if (!p.visible || p.x < 0 || p.y < 0 || p.x > view.width || p.y > view.height) continue;
        if (place(p.x - 4, p.y - 8, 42, 16)) { out.push({ kind: "airport", airport: a }); n++; }
      }
    }
    if (o.showLabels && o.showAircraft && alt < 0.24) {
      const limit = view.width < 700 ? 28 : 90;
      let n = 0;
      for (const p of o.planes.values()) {
        if (n >= limit) break;
        if (p.slot < 0 || !p.callsign || !inView(p.lon, p.lat) || !o.layer.isVisible(p)) continue;
        if (p.flags & FLAG_GROUND && alt > 0.01) continue;
        const w = o.layer.shown(p, o.now);
        const q = view.project(w.lon, w.lat, w.h, s);
        if (!q.visible || q.x < 0 || q.y < 0 || q.x > view.width || q.y > view.height) continue;
        if (place(q.x + 8, q.y - 10, 66, alt < 0.09 ? 27 : 15)) { out.push({ kind: "plane", plane: p }); n++; }
      }
    }
    this.labels = out;
  }

  private airport(view: View, a: Airport, alpha: number, strong: boolean, t = 0) {
    const p = view.project(a.lon * DEG, a.lat * DEG, 0, this.scr);
    if (!p.visible) return;
    const c = this.ctx;
    c.globalAlpha = alpha;
    if (strong) {
      const k = (t / 1800) % 1;
      c.strokeStyle = "#ffb066";
      c.lineWidth = 1.2;
      c.beginPath(); c.arc(p.x, p.y, 5, 0, 7); c.stroke();
      c.globalAlpha = alpha * (1 - k) * 0.8;
      c.beginPath(); c.arc(p.x, p.y, 5 + k * 15, 0, 7); c.stroke();
      c.globalAlpha = alpha;
    }
    this.text(strong ? BOLD : PLAIN, airportCode(a), p.x + (strong ? 13 : 7), p.y, strong ? "#ffd9b0" : a.size === 3 ? "#cfe9ff" : "#8fb0cf");
    if (strong) { this.text(PLAIN, a.city || a.name, p.x + 13, p.y + 14, "#c9b7a4"); }
    c.globalAlpha = 1;
  }

  private text(font: string, s: string, x: number, y: number, color: string) {
    const key = font + color + s;
    let p = this.prints.get(key);
    if (!p) {
      this.ctx.font = font;
      const w = Math.ceil(this.ctx.measureText(s).width) + 8, h = 22, image = document.createElement("canvas");
      image.width = Math.ceil(w * this.dpr);
      image.height = Math.ceil(h * this.dpr);
      const c = image.getContext("2d")!;
      c.scale(this.dpr, this.dpr);
      c.font = font;
      c.textBaseline = "middle";
      c.lineJoin = "round";
      c.lineWidth = 3;
      c.strokeStyle = "rgba(1,6,16,.82)";
      c.strokeText(s, 4, h / 2);
      c.fillStyle = color;
      c.fillText(s, 4, h / 2);
      if (this.prints.size > 700) for (const old of [...this.prints.keys()].slice(0, 200)) this.prints.delete(old);
      this.prints.set(key, (p = { image, w: image.width / this.dpr, h: image.height / this.dpr }));
    }
    // On whole pixels the letters stay sharp.
    this.ctx.drawImage(p.image, Math.round((x - 4) * this.dpr) / this.dpr, Math.round((y - 11) * this.dpr) / this.dpr, p.w, p.h);
  }

  private plane(o: { view: View; layer: AircraftLayer; now: number }, p: Plane, strong: boolean) {
    const w = o.layer.shown(p, o.now);
    const s = o.view.project(w.lon, w.lat, w.h, this.scr);
    if (!s.visible) return;
    const c = this.ctx;
    const x = s.x + 13, detail = strong || o.view.altitude < 0.09;
    c.globalAlpha = strong ? 1 : 0.92;
    this.text(strong ? BOLD : NAME, p.callsign || p.reg || "No callsign", x, s.y - (detail ? 5 : 0), strong ? "#fff" : CATEGORY_HEX[p.category]);
    if (detail) {
      this.text(DATA, strong ? this.route(p) : this.levels(p), x, s.y + 8, "#a9c3dc");
      if (strong) this.text(DATA, `${p.type || "type unknown"}  ${this.levels(p)}`, x, s.y + 21, "#a9c3dc");
    }
    c.globalAlpha = 1;
  }

  private levels(p: Plane) {
    if (p.flags & FLAG_GROUND) return "GROUND";
    const a = p.alt === null ? "---" : p.alt >= 18000 ? `FL${String(Math.round(p.alt / 100)).padStart(3, "0")}` : `${Math.round(p.alt / 100) * 100}ft`;
    return `${a} ${p.gs === null ? "---" : Math.round(p.gs)}kt`;
  }
  private route(p: Plane) {
    const a = ref.airports[p.origin], b = ref.airports[p.dest];
    return a && b ? `${airportCode(a)} \u2192 ${airportCode(b)}` : "Route not available";
  }

  private reticle(o: { view: View; layer: AircraftLayer; now: number; t: number }, p: Plane) {
    const w: Shown = o.layer.shown(p, o.now);
    const s = o.view.project(w.lon, w.lat, w.h, this.scr);
    if (!s.visible) return;
    const c = this.ctx, r = 26 + Math.sin(o.t / 420) * 1.5, k = 8;
    c.strokeStyle = "#ffb066";
    c.lineWidth = 1.5;
    c.beginPath();
    for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      c.moveTo(s.x + sx * r, s.y + sy * (r - k));
      c.lineTo(s.x + sx * r, s.y + sy * r);
      c.lineTo(s.x + sx * (r - k), s.y + sy * r);
    }
    c.stroke();
    this.text(BOLD, p.callsign || p.reg || "No callsign", s.x + r + 8, s.y - 8, "#fff");
    this.text(DATA, this.levels(p), s.x + r + 8, s.y + 8, "#ffcf9e");
  }

  /** Density badges for the zoomed-out view. */
  private drawClusters(o: { view: View; layer: AircraftLayer; planes: Map<number, Plane>; t: number }) {
    const alpha = smooth(0.62, 0.95, o.view.altitude);
    if (alpha <= 0) { this.clusters = []; return; }
    if (o.t - this.clusterAt > 2500 || !this.clusters.length) { this.clusterAt = o.t; this.compute(o); }
    const c = this.ctx;
    for (const k of this.clusters) {
      const s = o.view.project(k.lon, k.lat, 0, this.scr);
      // Fade towards the limb, where badges would pile up on each other.
      const edge = o.view.morph > 0.5 ? 1 : smooth(0.42, 0.62, Math.cos(k.lat) * Math.cos(k.lon - o.view.lon) * Math.cos(o.view.lat) + Math.sin(k.lat) * Math.sin(o.view.lat));
      k.on = s.visible && edge > 0.3;
      if (!k.on) continue;
      k.x = s.x; k.y = s.y; k.r = 7 + Math.log10(k.count) * 3.2;
      c.globalAlpha = alpha * edge;
      c.beginPath(); c.arc(k.x, k.y, k.r, 0, 7);
      c.fillStyle = "rgba(2,10,24,.78)"; c.fill();
      c.lineWidth = 1; c.strokeStyle = "rgba(120,215,255,.5)"; c.stroke();
      c.font = `400 9.5px ${MONO}`; c.textAlign = "center"; c.textBaseline = "middle";
      c.fillStyle = "#dff5ff";
      c.fillText(k.count >= 10000 ? `${Math.round(k.count / 1000)}k` : String(k.count), k.x, k.y + 0.5);
    }
    c.globalAlpha = 1;
  }

  private compute(o: { layer: AircraftLayer; planes: Map<number, Plane> }) {
    const cell = 13;
    const bins = new Map<number, { n: number; x: number; y: number; z: number }>();
    for (const p of o.planes.values()) {
      if (!o.layer.isVisible(p)) continue;
      const row = Math.floor((p.lat + 90) / cell);
      const cols = Math.max(1, Math.round((360 / cell) * Math.cos(((row + 0.5) * cell - 90) * DEG)));
      const key = row * 1000 + (Math.floor(((p.lon + 180) / 360) * cols) % cols);
      let b = bins.get(key);
      if (!b) bins.set(key, (b = { n: 0, x: 0, y: 0, z: 0 }));
      const cl = Math.cos(p.lat * DEG);
      b.n++; b.x += cl * Math.cos(p.lon * DEG); b.y += cl * Math.sin(p.lon * DEG); b.z += Math.sin(p.lat * DEG);
    }
    this.clusters = [...bins.values()].filter((b) => b.n >= 60).sort((a, b) => b.n - a.n).slice(0, 30)
      .map((b) => ({ lon: Math.atan2(b.y, b.x), lat: Math.atan2(b.z, Math.hypot(b.x, b.y)), count: b.n, x: 0, y: 0, r: 0, on: false }));
  }
}
