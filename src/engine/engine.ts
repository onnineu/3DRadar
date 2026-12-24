import { Color, Group, LinearSRGBColorSpace, Scene, WebGLRenderer } from "three";
import { DEG, EARTH_NM, distanceKm, wrapPi } from "../../shared/geo.ts";
import { Category, FLAG_GROUND, FrameType, U16_NONE, type Frame, type Metar, type Sigmet } from "../../shared/protocol.ts";
import { LiveLink } from "../net/live.ts";
import { cloudsUrl, setRadarFrame, tileUrl } from "../net/images.ts";
import { RECORDING, file } from "../net/edition.ts";
import { Player, type Snapshot } from "../net/playback.ts";
import { loadRunways, ref, type Airport } from "../net/reference.ts";
import { get, set, setInfo, setPlayback, useApp } from "../state.ts";
import { AircraftLayer, type Plane, type Shown } from "./aircraft.ts";
import { Earth } from "./earth.ts";
import { shared } from "./glsl.ts";
import { Overlay } from "./overlay.ts";
import { Pace } from "./pace.ts";
import { PointLayer } from "./points.ts";
import { PathLine, RouteLayer, greatCircle, hairlines, type PathPoint } from "./ribbon.ts";
import { TileLayer } from "./tiles.ts";
import { HOME_DIST, View, type Screen } from "./view.ts";

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (a: number, b: number, v: number) => { const t = Math.max(0, Math.min(1, (v - a) / (b - a))); return t * t * (3 - 2 * t); };
const css = (hex: string) => { const c = new Color(); c.setStyle(hex, ""); return c; };
const CAT_KEYS = ["commercial", "cargo", "private", "helicopter", "military", "other"] as const;
const FLIGHT_RULES: Record<string, [number, number, number]> = { VFR: [0.35, 0.92, 0.55], MVFR: [0.36, 0.62, 1], IFR: [1, 0.38, 0.36], LIFR: [1, 0.36, 0.92] };

export class Engine {
  readonly view = new View();
  readonly live = new Map<number, Plane>();
  private recorded = new Map<number, Plane>();
  planes = this.live;
  readonly link = new LiveLink((f) => this.onFrame(f));
  readonly player = new Player((a, b, reset) => this.onSnapshot(a, b, reset));

  private renderer: WebGLRenderer;
  private scene = new Scene();
  private earth: Earth;
  private layer = new AircraftLayer();
  private routes = new RouteLayer();
  private imagery: TileLayer;
  private radar: TileLayer;
  private airports: PointLayer;
  private stations: PointLayer;
  private lines = new Group();
  private fir: Group | null = null;
  private sigmetLines: ReturnType<typeof hairlines> | null = null;
  private flown = new PathLine({ color: css("#ffb066"), width: 2.4, flow: true, order: 26 });
  private ahead = new PathLine({ color: css("#ffd9b0"), width: 1.7, dashed: true, order: 25, alpha: 0.85 });
  private runwayLines = new PathLine({ color: css("#7fe3ff"), width: 1.5, order: 12, alpha: 0.7 });
  private overlay: Overlay;
  private dpr = { value: 1 };
  private pace = new Pace();
  private worked = 0;
  private resizeDue = false;
  private hoverAt = 0;
  private legs = new Map<number, number>();
  private frames = 0;
  private fpsAt = 0;
  private last = 0;
  private raf = 0;
  private hover: Plane | null = null;
  private hoverAirport: Airport | null = null;
  private routeAt = 0;
  private statAt = 0;
  private clockAt = 0;
  private pathAt = 0;
  private runwayKey = "";
  private scr: Screen = { x: 0, y: 0, depth: 0, visible: false };
  private disposers: (() => void)[] = [];
  private pointer = { x: -1, y: -1, over: false };
  private stop = false;
  metars: Metar[] = [];
  sigmets: Sigmet[] = [];

  constructor(private gl: HTMLCanvasElement, canvas2d: HTMLCanvasElement) {
    this.renderer = new WebGLRenderer({ canvas: gl, antialias: (devicePixelRatio || 1) < 1.75, powerPreference: "high-performance", alpha: false });
    this.renderer.outputColorSpace = LinearSRGBColorSpace; // shaders already write display values
    this.renderer.setClearColor(0x01040b, 1);
    this.renderer.sortObjects = true;
    this.overlay = new Overlay(canvas2d);
    this.earth = new Earth(() => set({ booted: true }));
    this.imagery = new TileLayer({ url: (z, x, y) => tileUrl(get().settings.imagery, z, x, y), overlay: false, surface: this.earth.surface, order: 3, ...(RECORDING ? { minZ: 3, maxZ: 5, detail: 1.8, from: 1.1, keep: 24 } : { minZ: 2, maxZ: 13, detail: 0.62 }) });
    this.radar = new TileLayer({ url: (z, x, y) => tileUrl("radar", z, x, y), minZ: 1, maxZ: 7, overlay: true, surface: this.earth.surface, order: 9, detail: 0.5 });
    this.airports = new PointLayer(true, 14, this.dpr);
    this.stations = new PointLayer(false, 13, this.dpr);
    (this.earth.stars.material as unknown as { uniforms: { uDpr: { value: number } } }).uniforms.uDpr = this.dpr;
    this.scene.add(this.earth.stars, this.earth.atmosphere, this.earth.mesh, this.imagery.group, this.earth.clouds, this.radar.group, this.lines, this.runwayLines.mesh, this.stations.points, this.airports.points, this.routes.mesh, this.ahead.mesh, this.flown.mesh, this.layer.mesh);

    // Open on the visitor's own side of the planet.
    this.view.lon = wrapPi((-new Date().getTimezoneOffset() / 60) * 15 * DEG - 0.25);
    this.view.lat = 0.62;
    this.view.dist = 6;
    this.view.flyTo(this.view.lon + 0.25, 0.56, HOME_DIST, { dur: 3400 });

    this.bind();
    this.resize();
    this.disposers.push(useApp.subscribe((s, p) => { if (s.layers !== p.layers || s.settings !== p.settings) this.applySettings(p.settings.imagery !== s.settings.imagery); }));
    this.applySettings(false);
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.frame);
    void this.loadGeography();
  }

  dispose() {
    this.stop = true;
    cancelAnimationFrame(this.raf);
    this.disposers.forEach((f) => f());
    this.renderer.dispose();
  }

  /** The instant being shown: now, corrected to the server clock, or the playback position. */
  now(): number { return get().playback.on ? this.player.time : Date.now() + this.link.clockOffset; }

  /* ---------- Data ---------- */

  private onFrame(f: Frame) {
    const showing = !get().playback.on;
    const now = Date.now() + this.link.clockOffset;
    const before = new Map<Plane, Shown>();
    const touched = new Set<Plane>();
    if (f.type === FrameType.Full) {
      const keep = new Set(f.positions.map((p) => p.icao));
      for (const [icao, p] of this.live) if (!keep.has(icao)) { if (showing) this.layer.remove(p); this.live.delete(icao); }
    }
    for (const pos of f.positions) {
      let p = this.live.get(pos.icao);
      if (!p) {
        p = { ...pos, callsign: "", reg: "", type: "", category: Category.Other, icon: 0, origin: U16_NONE, dest: U16_NONE, slot: -1, next: null };
        this.live.set(pos.icao, p);
      } else {
        if (showing && p.slot >= 0) before.set(p, this.layer.shown(p, now));
        Object.assign(p, pos);
      }
      touched.add(p);
    }
    for (const id of f.identities) {
      const p = this.live.get(id.icao);
      if (p) { Object.assign(p, id); touched.add(p); }
    }
    for (const icao of f.removed) {
      const p = this.live.get(icao);
      if (p) { if (showing) this.layer.remove(p); this.live.delete(icao); touched.delete(p); }
    }
    if (!showing) return;
    // Rebase the shader clock now and then so its 32-bit seconds stay precise.
    if (now - this.layer.epoch > 2 * 3_600_000) { this.rebuild(now); return; }
    for (const p of touched) this.layer.write(p, before.get(p) ?? null, now);
    this.layer.commit();
  }

  private rebuild(now: number) {
    this.layer.clear(now);
    for (const p of this.planes.values()) { p.slot = -1; this.layer.write(p, null, now); }
    this.layer.commit();
    this.routeAt = 0;
  }

  private onSnapshot(a: Snapshot, b: Snapshot | null, reset: boolean) {
    if (!get().playback.on) return;
    const now = this.player.time;
    const anew = reset || Math.abs(now - this.layer.epoch) > 2 * 3_600_000;
    if (anew) {
      this.layer.clear(now);
      for (const p of this.recorded.values()) p.slot = -1;
    }
    const job = this.applySnapshot(a, b, now);
    if (anew) { this.jobs.delete("snapshot"); while (!job.next().done); }
    else this.jobs.set("snapshot", job);
  }
  private *applySnapshot(a: Snapshot, b: Snapshot | null, now: number): Generator<undefined, void> {
    let count = 0;
    for (const [icao, p] of this.recorded) if (!a.positions.has(icao)) { this.layer.remove(p); this.recorded.delete(icao); }
    yield;
    for (const [icao, pos] of a.positions) {
      if (++count % 200 === 0) yield;
      const id = a.identity(icao);
      const n = b?.positions.get(icao);
      const next = n && n.fix > pos.fix ? { lat: n.lat, lon: n.lon, fix: n.fix, alt: n.alt } : null;
      let p = this.recorded.get(icao);
      if (!p) this.recorded.set(icao, (p = { callsign: "", reg: "", type: "", category: Category.Other, icon: 0, origin: U16_NONE, dest: U16_NONE, ...pos, slot: -1, next }));
      else Object.assign(p, pos, { next });
      if (id) Object.assign(p, id);
      this.layer.write(p, null, now);
    }
    this.layer.commit();
  }

  async enterPlayback(time?: number) {
    const index = await this.player.refresh();
    if (!index || !this.player.range) return false;
    const [from, to] = this.player.range;
    this.player.time = Math.max(from, Math.min(to, time ?? to - 30 * 60_000));
    this.planes = this.recorded;
    this.hover = null;
    setPlayback({ on: true, playing: true, time: this.player.time, loading: true });
    this.layer.uniforms.uCoast.value = 0;
    await this.player.seek(this.player.time, true);
    this.routeAt = 0;
    return true;
  }

  goLive() {
    if (!get().playback.on) return;
    this.player.stop();
    this.jobs.delete("snapshot");
    this.recorded.clear();
    this.planes = this.live;
    this.layer.uniforms.uCoast.value = 180;
    setPlayback({ on: false, playing: false, loading: false, gap: false });
    this.rebuild(Date.now() + this.link.clockOffset);
  }

  /* ---------- Static layers ---------- */

  private async loadGeography() {
    try {
      const l = (await (await fetch(file("ref/lines.json"))).json()) as { coast: number[][]; borders: number[][] };
      const coast = hairlines(l.coast, css("#6fd0ff"), 0.3, 5), borders = hairlines(l.borders, css("#7fa8d8"), 0.2, 5);
      coast.name = "coast";
      borders.name = "borders";
      this.lines.add(coast, borders);
      this.applySettings(false);
    } catch (e) { console.warn("coastlines unavailable", e); }
  }

  onReference() {
    const col: Record<number, [number, number, number]> = { 3: [0.62, 0.9, 1], 2: [0.42, 0.66, 0.86], 1: [0.36, 0.5, 0.66] };
    this.airports.set(ref.airports.map((a) => ({ lon: a.lon, lat: a.lat, size: a.size === 3 ? 6 : a.size === 2 ? 5 : 4, rank: 3 - a.size, color: col[a.size] })));
    this.routeAt = 0;
  }

  private async ensureAirspace() {
    if (this.fir) return;
    this.fir = new Group();
    this.lines.add(this.fir);
    try {
      const f = (await (await fetch(file("ref/fir.json"))).json()) as { oceanic: boolean; rings: number[][] }[];
      this.fir.add(hairlines(f.filter((x) => !x.oceanic).flatMap((x) => x.rings), css("#9d8cff"), 0.42, 6), hairlines(f.filter((x) => x.oceanic).flatMap((x) => x.rings), css("#5f7bff"), 0.34, 6));
    } catch (e) { console.warn("airspace unavailable", e); }
  }

  setWeather(metars: Metar[], sigmets: Sigmet[]) {
    this.metars = metars;
    this.sigmets = sigmets;
    this.stations.set(metars.filter((m) => m.cat).map((m) => ({ lon: m.lon, lat: m.lat, size: 4.6, rank: m.cat === "VFR" ? 1 : 0, color: FLIGHT_RULES[m.cat] ?? [0.6, 0.7, 0.8] })));
    if (this.sigmetLines) { this.scene.remove(this.sigmetLines); this.sigmetLines.geometry.dispose(); }
    this.sigmetLines = hairlines(sigmets.map((s) => { const r = s.ring; return r[0] === r[r.length - 2] && r[1] === r[r.length - 1] ? r : [...r, r[0], r[1]]; }), css("#ffb545"), 0.85, 11);
    this.sigmetLines.visible = get().layers.weather;
    this.scene.add(this.sigmetLines);
  }

  /** Shows the newest radar picture; tiles of the previous one are dropped. */
  setRadar(frame: string) { if (setRadarFrame(frame)) this.radar.clear(); }

  loadClouds() {
    if (RECORDING) {
      const at = get().recording?.cloudsAt;
      if (at) this.earth.setClouds(cloudsUrl, () => setInfo({ clouds: `Satellite mosaic, fetched ${new Date(at).toISOString().slice(11, 16)} UTC, updated 3-hourly` }), () => setInfo({ clouds: "Static picture" }));
      else setInfo({ clouds: "Static picture" });
      return;
    }
    this.earth.setClouds(`${cloudsUrl}?h=${Math.floor(Date.now() / 3_600_000)}`, () => {
      fetch(cloudsUrl, { method: "HEAD" }).then((r) => {
        const m = r.headers.get("last-modified");
        setInfo({ clouds: m ? `Satellite mosaic, ${new Date(m).toISOString().slice(11, 16)} UTC` : "Satellite mosaic, updated 3-hourly" });
      }, () => setInfo({ clouds: "Satellite mosaic, updated 3-hourly" }));
    }, () => setInfo({ clouds: "Live mosaic unreachable: showing a static texture" }));
  }

  private turning = true;
  private applySettings(imageryChanged: boolean) {
    const { layers: l, settings: s } = get();
    if (s.autoRotate && !this.turning) this.view.used = false; // switched on again
    this.turning = s.autoRotate;
    const u = this.layer.uniforms;
    const cats = CAT_KEYS.map((k) => (l[k] ? 1 : 0));
    u.uCat.value = cats;
    this.routes.uniforms.uCat.value = cats;
    u.uGround.value = l.ground ? 1 : 0;
    u.uByAlt.value = s.colorBy === "altitude" ? 1 : 0;
    this.layer.mesh.visible = l.aircraft;
    this.routes.mesh.visible = l.aircraft && l.routes;
    this.airports.points.visible = l.airports || l.majorAirports;
    this.stations.points.visible = l.weather;
    if (this.sigmetLines) this.sigmetLines.visible = l.weather;
    this.radar.enabled = l.radar;
    this.imagery.enabled = s.imagery !== "off";
    this.earth.surface.uExposure.value = s.brightness;
    if (imageryChanged) this.imagery.clear();
    for (const o of this.lines.children) if (o.name) o.visible = l.borders;
    if (l.airspace) void this.ensureAirspace();
    if (this.fir) this.fir.visible = l.airspace;
    this.routeAt = 0;
    this.resize();
  }

  /* ---------- Input ---------- */

  private bind() {
    const el = this.gl;
    const pts = new Map<number, { x: number; y: number }>(), v = this.view;
    let moved = 0, downAt = 0, heldAt = 0, from = { x: 0, y: 0 }, mode: "pan" | "orbit" | "lens" = "pan", dragging = false, stopped = false;
    let two: { kind: "" | "tilt" | "pinch"; twist: number; turning: boolean; d: number; w: number; x: number; y: number; from: [number, number] } | null = null;
    let tap = { t: -1e9, x: 0, y: 0 }, touchAt = -1e9;
    const on = <K extends keyof HTMLElementEventMap>(t: EventTarget, k: K, f: (e: HTMLElementEventMap[K]) => void, o?: AddEventListenerOptions) => {
      t.addEventListener(k, f as EventListener, o);
      this.disposers.push(() => t.removeEventListener(k, f as EventListener));
    };
    const pair = () => {
      const [a, b] = [...pts.values()];
      return { d: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), w: Math.atan2(b.y - a.y, b.x - a.x), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, ya: a.y, yb: b.y };
    };
    const cursor = () => { el.style.cursor = dragging ? "grabbing" : this.hover || this.hoverAirport ? "pointer" : "grab"; };
    on(el, "contextmenu", (e) => e.preventDefault());
    on(el, "pointerdown", (e) => {
      if (e.button === 1) e.preventDefault(); // the middle button turns the view here, it does not scroll
      el.setPointerCapture(e.pointerId);
      pts.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
      if (pts.size === 1) {
        stopped = v.spinning; // this press is for stopping the globe, not for what happens to be under it
        moved = 0; downAt = heldAt = e.timeStamp; from = { x: e.offsetX, y: e.offsetY }; two = null;
        const again = e.pointerType !== "mouse" && downAt - tap.t < 320 && Math.hypot(e.offsetX - tap.x, e.offsetY - tap.y) < 40;
        // While following, dragging swings the camera around the aircraft instead of leaving it.
        mode = again ? "lens" : e.button === 1 || e.button === 2 || e.ctrlKey || e.shiftKey || get().following ? "orbit" : "pan";
        v.grab(e.offsetX, e.offsetY, mode === "pan" ? "drag" : "turn");
      } else if (pts.size === 2) {
        const p = pair();
        two = { kind: "", twist: 0, turning: false, ...p, from: [p.ya, p.yb] };
        v.grab(p.x, p.y, "turn");
      }
    });
    on(el, "pointermove", (e) => {
      this.pointer = { x: e.offsetX, y: e.offsetY, over: e.pointerType === "mouse" };
      const p = pts.get(e.pointerId);
      if (!p) return;
      const dx = e.offsetX - p.x, dy = e.offsetY - p.y, still = moved < 5;
      p.x = e.offsetX; p.y = e.offsetY;
      moved += Math.abs(dx) + Math.abs(dy);
      if (moved < 5) { heldAt = e.timeStamp; return; }
      if (pts.size === 1) {
        dragging = true;
        if (still) {
          cursor();
          // Take hold where the hand really started to move, so that the globe neither jumps nor loses a quick flick.
          const k = Math.min(1, 5 / Math.max(1, Math.hypot(p.x - from.x, p.y - from.y)));
          if (mode === "pan") v.grab(from.x + (p.x - from.x) * k, from.y + (p.y - from.y) * k, "drag", heldAt);
        }
        if (mode === "pan") v.dragTo(p.x, p.y, e.timeStamp);
        else if (mode === "lens") v.zoom(Math.exp(-dy * 0.008));
        else v.orbit(dx * 0.006, -dy * 0.005);
      } else if (pts.size === 2 && two) {
        const q = pair();
        if (!two.kind) {
          // Both fingers going up or down together tilt the view; anything else moves, zooms and turns it.
          const a = q.ya - two.from[0], b = q.yb - two.from[1], grown = Math.abs(q.d - two.d), turned = Math.abs(wrapPi(q.w - two.w)) * q.d;
          if (a * b > 0 && Math.min(Math.abs(a), Math.abs(b)) > 9 && grown < 14 && turned < 26) two.kind = "tilt";
          else if (grown > 9 || turned > 26 || Math.abs(q.x - two.x) > 14) { two.kind = "pinch"; if (!get().following) v.grab(q.x, q.y, "pinch"); }
          else return;
        } else if (two.kind === "tilt") v.orbit(0, -(q.y - two.y) * 0.005);
        else {
          // Fingers always twist a little while zooming. The view turns only when they clearly mean it.
          let turn = wrapPi(q.w - two.w);
          two.twist += turn;
          if (!two.turning) {
            turn = 0;
            if (Math.abs(two.twist) > 0.3) two.turning = true;
          }
          v.pinch(two.d / q.d, turn);
          if (!get().following) v.dragTo(q.x, q.y, e.timeStamp);
        }
        Object.assign(two, { d: q.d, w: q.w, x: q.x, y: q.y });
      }
    });
    const up = (e: PointerEvent) => {
      if (!pts.delete(e.pointerId)) return;
      if (pts.size === 1) {
        // One finger is still down: it carries on alone.
        if (two?.turning) v.straighten();
        const [p] = pts.values();
        two = null; mode = get().following ? "orbit" : "pan";
        v.grab(p.x, p.y, mode === "pan" ? "drag" : "turn");
        return;
      }
      if (pts.size) return;
      v.release(e.timeStamp);
      dragging = false; cursor();
      if (moved >= 5 || e.timeStamp - downAt > 500 || e.type !== "pointerup" || e.button !== 0) return;
      const touch = e.pointerType !== "mouse";
      if (touch) touchAt = e.timeStamp;
      if (mode === "lens") { tap.t = -1e9; v.zoom(0.4, e.offsetX, e.offsetY); return; }
      if (touch) tap = { t: e.timeStamp, x: e.offsetX, y: e.offsetY };
      if (!stopped) this.click(e.offsetX, e.offsetY, touch);
    };
    on(el, "pointerup", up);
    on(el, "pointercancel", up);
    on(el, "pointerleave", () => { this.pointer.over = false; });
    on(el, "dblclick", (e) => { if (e.timeStamp - touchAt > 1000) v.zoom(0.4, e.offsetX, e.offsetY); });
    on(el, "wheel", (e) => {
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 400 : 1;
      const f = Math.exp(Math.max(-240, Math.min(240, e.deltaY * unit)) * (e.ctrlKey ? 0.008 : 0.0016));
      v.zoom(f, get().following ? undefined : e.offsetX, e.offsetY);
    }, { passive: false });
    const arrows = new Set<string>();
    const steer = () => v.steer((arrows.has("ArrowRight") ? 1 : 0) - (arrows.has("ArrowLeft") ? 1 : 0), (arrows.has("ArrowUp") ? 1 : 0) - (arrows.has("ArrowDown") ? 1 : 0));
    const drop = (e: Event) => { if (e instanceof KeyboardEvent ? arrows.delete(e.key) : arrows.size) { if (!(e instanceof KeyboardEvent)) arrows.clear(); steer(); } };
    const key = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key.startsWith("Arrow")) {
        e.preventDefault();
        if (get().following && !e.shiftKey) set({ following: false });
        // With Shift the arrows turn and tilt instead of moving.
        if (e.shiftKey) v.orbit(e.key === "ArrowLeft" ? -0.12 : e.key === "ArrowRight" ? 0.12 : 0, e.key === "ArrowUp" ? 0.09 : e.key === "ArrowDown" ? -0.09 : 0);
        else if (!arrows.has(e.key)) { arrows.add(e.key); steer(); }
      }
      else if (e.key === "+" || e.key === "=") this.view.zoom(0.7);
      else if (e.key === "-") this.view.zoom(1.4);
      else if (e.key === "h") this.home();
      else if (e.key === "n") this.view.resetNorth();
      else if (e.key === "Escape") { if (get().following) set({ following: false }); else this.select(null); }
    };
    addEventListener("keydown", key);
    addEventListener("keyup", drop);
    addEventListener("blur", drop);
    const size = () => this.resize();
    addEventListener("resize", size);
    this.disposers.push(() => { removeEventListener("keydown", key); removeEventListener("keyup", drop); removeEventListener("blur", drop); removeEventListener("resize", size); });
  }

  /** Nearest aircraft to a screen point. */
  private pickPlane(x: number, y: number, reach: number): Plane | null {
    if (!get().layers.aircraft) return null;
    const now = this.now();
    let best: Plane | null = null, bestD = reach;
    const near = this.view.radius() * 1.1 + 0.02, at = this.view.around(x, y, reach);
    for (const p of this.planes.values()) {
      if (p.slot < 0 || Math.abs(p.lat * DEG - this.view.lat) > near) continue;
      if (at && (Math.abs(p.lat * DEG - at.lat) > at.r || Math.abs(wrapPi(p.lon * DEG - at.lon)) * Math.cos(p.lat * DEG) > at.r)) continue;
      if (!this.layer.isVisible(p)) continue;
      const w = this.layer.shown(p, now);
      const s = this.view.project(w.lon, w.lat, w.h, this.scr);
      if (!s.visible) continue;
      const d = Math.hypot(s.x - x, s.y - y);
      if (d < bestD) { bestD = d; best = p; }
    }
    return best;
  }

  private pickAirport(x: number, y: number, reach: number): Airport | null {
    const { layers: l } = get();
    if (!l.airports && !l.majorAirports) return null;
    const alt = this.view.altitude, min = !l.airports || alt > 0.5 ? 3 : alt > 0.12 ? 2 : 1;
    let best: Airport | null = null, bestD = reach;
    const near = this.view.radius() * 1.1 + 0.02;
    for (const a of ref.airports) {
      if (a.size < min) break;
      if (Math.abs(a.lat * DEG - this.view.lat) > near) continue;
      const s = this.view.project(a.lon * DEG, a.lat * DEG, 0, this.scr);
      if (!s.visible) continue;
      const d = Math.hypot(s.x - x, s.y - y);
      if (d < bestD) { bestD = d; best = a; }
    }
    return best;
  }

  /** Nearest drawn route line, so routes can be inspected by clicking them. */
  private pickRoute(x: number, y: number, reach: number): Plane | null {
    if (!this.routes.mesh.visible) return null;
    const now = this.now(), a = { x: 0, y: 0, depth: 0, visible: false }, cruise = 0.00172 * shared.uAltK.value;
    let best: Plane | null = null, bestD = reach;
    for (const p of this.routeSet) {
      const o = ref.airports[p.origin], d = ref.airports[p.dest];
      if (!o || !d || p.slot < 0 || !this.layer.isVisible(p)) continue;
      const w = this.layer.shown(p, now), mid = { lat: w.lat / DEG, lon: w.lon / DEG };
      for (const [from, to] of [[o, mid], [mid, d]]) {
        const pts = greatCircle(from, to, 24, () => 0);
        let px = 0, py = 0, had = false;
        for (const q of pts) {
          const s = this.view.project(q.lon * DEG, q.lat * DEG, cruise, a);
          if (had && s.visible) {
            const vx = s.x - px, vy = s.y - py, l2 = vx * vx + vy * vy;
            const t = l2 ? Math.max(0, Math.min(1, ((x - px) * vx + (y - py) * vy) / l2)) : 0;
            const dist = Math.hypot(px + vx * t - x, py + vy * t - y);
            if (dist < bestD) { bestD = dist; best = p; }
          }
          px = s.x; py = s.y; had = s.visible;
        }
      }
    }
    return best;
  }

  private click(x: number, y: number, touch: boolean) {
    const reach = touch ? 26 : 15;
    const plane = this.pickPlane(x, y, reach);
    if (plane && this.view.altitude < 1.2) return this.select(plane.icao);
    for (const c of this.overlay.clusters)
      if (c.on && Math.hypot(c.x - x, c.y - y) < c.r + 2) return this.view.flyTo(c.lon, c.lat, Math.min(0.55, this.view.dist * 0.4));
    if (plane) return this.select(plane.icao);
    const airport = this.pickAirport(x, y, reach);
    if (airport) return this.openAirport(airport, false);
    const route = this.pickRoute(x, y, touch ? 12 : 7);
    if (route) return this.select(route.icao);
    if (!get().following) this.select(null);
  }

  /* ---------- Commands ---------- */

  select(icao: number | null, fly = false) {
    const s = get();
    if (icao === null) {
      if (s.selected === null && s.airport === null) return;
      set({ selected: null, airport: null, following: false, detail: null, track: null });
      this.link.select(null);
      this.pathAt = 0;
      return;
    }
    if (s.selected !== icao) set({ selected: icao, airport: null, detail: null, track: null, following: false });
    this.link.select(s.playback.on ? null : icao);
    this.pathAt = 0;
    const p = this.planes.get(icao);
    if (p && fly) {
      const w = this.layer.shown(p, this.now());
      this.view.flyTo(w.lon, w.lat, Math.min(this.view.dist, 0.14));
    }
  }

  openAirport(a: Airport, fly: boolean) {
    set({ airport: a.idx, selected: null, detail: null, track: null, following: false });
    this.link.select(null);
    this.pathAt = 0;
    if (fly) this.view.flyTo(a.lon * DEG, a.lat * DEG, a.size === 3 ? 0.0035 : 0.002, { pitch: 0.35 });
  }

  follow(on: boolean) {
    const { selected } = get();
    if (!on || selected === null || !this.planes.has(selected)) return set({ following: false });
    set({ following: true });
    const p = this.planes.get(selected)!, w = this.layer.shown(p, this.now());
    this.view.flyTo(w.lon, w.lat, Math.min(this.view.dist, 0.05), { pitch: this.view.flat ? 0 : 0.7, bearing: this.view.flat ? 0 : (p.track ?? 0) * DEG });
  }

  home() {
    set({ following: false });
    if (this.view.flat) this.view.flyTo(this.view.lon, 0.35, this.view.fitFlat(), { bearing: 0, pitch: 0 });
    else this.view.flyTo(this.view.lon, Math.max(-0.5, Math.min(0.6, this.view.lat)), HOME_DIST, { bearing: 0, pitch: 0 });
  }
  setFlat(on: boolean) { this.view.setFlat(on); set({ flat: on }); }

  /** Whole selected route in view. */
  showRoute() {
    const p = this.selectedPlane();
    const a = p && ref.airports[p.origin], b = p && ref.airports[p.dest];
    if (!p || !a || !b) return;
    set({ following: false });
    const mid = greatCircle(a, b, 2, () => 0)[1];
    const km = distanceKm(a.lat, a.lon, b.lat, b.lon);
    this.view.flyTo(mid.lon * DEG, mid.lat * DEG, Math.max(0.08, Math.min(HOME_DIST, (km / 6371) * 1.75)), { bearing: 0, pitch: 0 });
  }

  selectedPlane(): Plane | null { const s = get().selected; return s === null ? null : (this.planes.get(s) ?? null); }
  whereIs(p: Plane): Shown { return this.layer.shown(p, this.now()); }

  /* ---------- Frame ---------- */

  resize() {
    const w = innerWidth, h = innerHeight, own = devicePixelRatio || 1;
    const q = get().settings.quality;
    // Beyond about four million pixels more of them cost much and show little.
    const full = Math.min(own, q === "low" ? 1 : 2, q === "high" ? 2 : Math.max(1, Math.sqrt(4.2e6 / (w * h))));
    const dpr = Math.max(0.5, full * (q === "auto" ? this.pace.scale : 1));
    this.resizeDue = false;
    this.dpr.value = dpr;
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(w, h, false);
    this.view.resize(w, h);
    this.overlay.resize(w, h, Math.min(own, 2, Math.max(1, Math.sqrt(6e6 / (w * h)))));
  }

  /** Work that can wait is done a slice at a time, so that no single frame is late because of it. */
  private calm = matchMedia("(prefers-reduced-motion: reduce)");
  private jobs = new Map<string, Generator<undefined, void>>();
  private work(ms: number) {
    const until = performance.now() + ms;
    for (const [name, job] of this.jobs) {
      while (!job.next().done) if (performance.now() > until) return;
      this.jobs.delete(name);
      if (performance.now() > until) return;
    }
  }

  private km(a: Airport, b: Airport): number {
    const key = a.idx * 65536 + b.idx;
    let km = this.legs.get(key);
    if (km === undefined) this.legs.set(key, (km = distanceKm(a.lat, a.lon, b.lat, b.lon)));
    return km;
  }

  private routeSet: Plane[] = [];
  /** Choose which routes to draw: long-haul first when far out, whatever is in view when close. */
  private *refreshRoutes(): Generator<undefined, void> {
    let n = 0;
    const { settings, selected } = get();
    const alt = this.view.altitude;
    const max = Math.round((this.view.width < 700 ? 900 : 2600) * settings.routeDensity * (alt > 0.6 ? lerp(0.34, 1, smooth(0.6, 1.5, alt)) : lerp(0.16, 0.34, smooth(0.1, 0.6, alt))));
    const near = this.view.radius() * 1.15 * 6371;
    const cLat = this.view.lat / DEG, cLon = this.view.lon / DEG;
    const list: { p: Plane; km: number; key: number }[] = [];
    for (const p of this.planes.values()) {
      if (++n % 200 === 0) yield;
      const a = ref.airports[p.origin], b = ref.airports[p.dest];
      if (!a || !b || p.icao === selected || !this.layer.isVisible(p) || p.flags & FLAG_GROUND || a === b) continue;
      if (alt < 0.6 && distanceKm(cLat, cLon, p.lat, p.lon) > near) continue;
      const km = this.km(a, b);
      // Mix long-haul arcs with an even, stable sample of the rest.
      const dice = ((p.icao * 2654435761) >>> 0) / 4294967296;
      list.push({ p, km, key: alt > 0.6 ? (Math.min(km, 9000) / 9000) * smooth(0.6, 1.5, alt) + dice * 0.55 : dice });
    }
    if (list.length > max) { list.sort((a, b) => b.key - a.key); list.length = max; }
    yield;
    this.routes.begin();
    for (const { p, km } of list) {
      if (++n % 60 === 0) yield;
      const a = ref.airports[p.origin], b = ref.airports[p.dest];
      const w = this.layer.shown(p, this.now()), here: [number, number] = [w.lon / DEG, w.lat / DEG];
      const done = distanceKm(a.lat, a.lon, here[1], here[0]), left = distanceKm(here[1], here[0], b.lat, b.lon);
      const s = done / Math.max(1, done + left);
      this.routes.add({ from: [a.lon, a.lat], to: here, s0: 0, s1: s, km, category: p.category, id: p.icao, flown: true });
      this.routes.add({ from: here, to: [b.lon, b.lat], s0: s, s1: 1, km, category: p.category, id: p.icao, flown: false });
    }
    this.routes.end();
    this.routeSet = list.map((l) => l.p);
    const routesShown = this.routes.mesh.visible ? list.length : 0;
    if (get().routesShown !== routesShown) set({ routesShown });
  }

  /** Received positions as a solid line, the remaining great circle as a dashed estimate. */
  private refreshPath(p: Plane, now: number) {
    const w = this.layer.shown(p, now), here: PathPoint = { lon: w.lon / DEG, lat: w.lat / DEG, alt: p.alt ?? 0 };
    const { track } = get();
    const pts: PathPoint[] = [];
    let alt = 0;
    for (const q of track?.points ?? []) {
      if (q.t > now) break;
      alt = q.alt ?? alt;
      pts.push({ lon: q.lon, lat: q.lat, alt });
    }
    const a = ref.airports[p.origin], b = ref.airports[p.dest];
    // Long gaps between received positions are bridged along the great circle, not a straight chord.
    const dense: PathPoint[] = [];
    pts.push(here);
    pts.forEach((q, i) => {
      if (i) {
        const r = pts[i - 1], km = distanceKm(r.lat, r.lon, q.lat, q.lon);
        if (km > 150) dense.push(...greatCircle(r, q, Math.ceil(km / 80), (t) => lerp(r.alt, q.alt, t)).slice(1, -1));
      }
      dense.push(q);
    });
    this.flown.set(dense.length > 1 ? [dense] : []);
    const cruise = Math.max(p.alt ?? 0, 24000), rest: PathPoint[][] = [];
    const leg = (from: { lat: number; lon: number }, to: { lat: number; lon: number }, h: (t: number) => number) => {
      const km = distanceKm(from.lat, from.lon, to.lat, to.lon);
      if (km > 2) rest.push(greatCircle(from, to, Math.max(8, Math.ceil(km / 70)), h));
    };
    if (b) leg(here, b, (t) => lerp(p.alt ?? 0, cruise, Math.min(1, t * 5)) * (1 - smooth(0.82, 1, t)));
    // Only the part of the outbound leg nobody received is drawn as an estimate.
    if (a) leg(a, pts[0], (t) => pts[0].alt * smooth(0, 0.25, t));
    this.ahead.set(rest);
  }

  private refreshRunways() {
    if (this.view.altitude > 0.08 || !(get().layers.airports || get().layers.majorAirports)) { this.runwayLines.mesh.visible = false; this.runwayKey = ""; return; }
    void loadRunways();
    if (!ref.runways) return;
    const key = `${(this.view.lat / 0.02).toFixed(0)}:${(this.view.lon / 0.02).toFixed(0)}:${Math.round(Math.log2(this.view.altitude))}`;
    if (key === this.runwayKey) { this.runwayLines.mesh.visible = true; return; }
    this.runwayKey = key;
    const near = (this.view.radius() + 0.03) * 6371, cLat = this.view.lat / DEG, cLon = this.view.lon / DEG;
    const lines: PathPoint[][] = [];
    for (const a of ref.airports) {
      if (Math.abs(a.lat - cLat) * 111 > near || distanceKm(cLat, cLon, a.lat, a.lon) > near) continue;
      for (const r of ref.runways[a.idx] ?? []) lines.push([{ lat: r[0], lon: r[1], alt: 0 }, { lat: r[2], lon: r[3], alt: 0 }]);
    }
    this.runwayLines.set(lines);
  }

  private frame = (t: number) => {
    if (this.stop) return;
    this.raf = requestAnimationFrame(this.frame);
    const began = performance.now(), dt = Math.min(0.25, (t - this.last) / 1000);
    if (get().settings.quality === "auto" && this.pace.frame(t - this.last, this.worked)) this.resizeDue = true;
    if (this.resizeDue) this.resize(); // right before drawing: resizing empties the canvas
    this.last = t;
    const s = get(), v = this.view;

    if (s.playback.on) {
      this.player.step(dt * 1000);
      if (t - this.clockAt > 250) { this.clockAt = t; setPlayback({ time: this.player.time }); }
    }
    const now = this.now();
    const sel = this.selectedPlane();
    if (s.following && sel) { const w = this.layer.shown(sel, now); v.track(w.lon, w.lat, dt); }
    else if (s.settings.autoRotate && !v.used && !v.flat && v.dist > 1.6 && !v.flying && s.selected === null && s.airport === null && t - v.lastInput > 6000 && !this.calm.matches) v.spin(-dt * 0.012);

    const wide = v.width > 900;
    v.setShift(wide && (s.selected !== null || s.airport !== null) ? 197 : 0, !wide && (s.selected !== null || s.airport !== null) ? v.height * 0.2 : 0);
    v.step(dt);
    v.uniforms(now);
    shared.uTime.value = (t / 1000) % 10000;
    shared.uNow.value = (now - this.layer.epoch) / 1000;
    shared.uDayNight.value += ((s.layers.dayNight ? 1 : 0) - shared.uDayNight.value) * Math.min(1, dt * 4);

    // Level of detail: dots with a heading far out, true silhouettes close in.
    const alt = v.altitude, u = this.layer.uniforms, z = Math.log(alt);
    const lod = smooth(0.3, 0.5, alt);
    u.uLod.value = lod;
    u.uNear.value = (1 - smooth(0.012, 0.16, alt)) * (s.settings.imagery === "off" ? 0.4 : 1);
    const small = v.width < 700 ? 0.86 : 1;
    u.uSizePx.value = small * (lod > 0.5 ? lerp(8.2, 4.6, smooth(0.5, 2.3, alt)) : lerp(26, 9.5, smooth(Math.log(0.002), Math.log(0.42), z)));
    u.uSel.value = s.selected === null ? -1 : s.selected % 16777216;
    u.uHover.value = this.hover ? this.hover.icao % 16777216 : -1;
    u.uDim.value += ((sel ? 1 : 0) - u.uDim.value) * Math.min(1, dt * 5);
    const r = this.routes.uniforms;
    r.uAlpha.value = lerp(0.32, 0.115, smooth(0.08, 1.1, alt)) * (1 - 0.72 * u.uDim.value);
    r.uWidth.value = lerp(1.7, 1.25, smooth(0.1, 1.5, alt));
    const l = s.layers;
    this.airports.uniforms.uRank.value = [1 * lerp(0.75, 1, 1 - smooth(0.6, 2, alt)), l.airports ? 1 - smooth(0.28, 0.6, alt) : 0, l.airports ? 1 - smooth(0.06, 0.16, alt) : 0];
    this.airports.uniforms.uScale.value = lerp(1.35, 0.55, smooth(0.05, 1.8, alt));
    this.stations.uniforms.uRank.value = [0.95, 1 - smooth(0.4, 1.4, alt), 1];
    this.stations.uniforms.uScale.value = lerp(1.6, 0.6, smooth(0.05, 1.8, alt));
    // The coastline table is coarse; hand over to the satellite image before that shows.
    const ink = s.settings.imagery === "off" || this.imagery.failing ? 1 : smooth(0.05, 0.22, alt);
    for (const o of this.lines.children) if (o.name) (o as typeof this.sigmetLines & object).material.uniforms.uAlpha.value = (o.name === "coast" ? 0.3 : 0.2) * ink;

    // While a job is under way, the next round of it waits.
    if (t - this.routeAt > 1600 && ref.ready && (this.routeAt === 0 || !this.jobs.has("routes"))) { this.routeAt = t; this.jobs.set("routes", this.refreshRoutes()); }
    if (t - this.pathAt > 500 && ref.ready) {
      this.pathAt = t;
      if (sel) this.refreshPath(sel, now);
      else { this.flown.set([]); this.ahead.set([]); }
      this.refreshRunways();
    }
    this.imagery.update(v, t);
    this.radar.update(v, t);
    // Leave out what cannot be seen: the sky behind a globe that fills the window, the globe under sharper pictures, faded clouds.
    const ground = v.morph === 0 && v.grounded;
    this.earth.atmosphere.visible = v.morph < 0.99 && !ground;
    this.earth.stars.visible = v.morph < 0.99 && !ground;
    this.earth.mesh.visible = !(ground && this.imagery.enabled && this.imagery.covers);
    this.earth.clouds.visible = l.clouds && alt > 0.051;
    this.renderer.render(this.scene, v.camera);

    if (this.pointer.over && t - this.hoverAt > 90 && !v.flying && !v.held) { this.hoverAt = t; this.updateHover(); }
    this.overlay.draw({
      view: v, layer: this.layer, planes: this.planes, now, t, selected: sel, hover: this.hover, hoverAirport: this.hoverAirport,
      selectedAirport: s.airport === null ? null : ref.airports[s.airport],
      ends: sel ? [ref.airports[sel.origin] ?? null, ref.airports[sel.dest] ?? null] : [null, null],
      showClusters: s.settings.clusters && !sel, reserved: this.reserved(), showLabels: s.settings.labels, airportRank: l.airports ? 2 : l.majorAirports ? 1 : 0, showAircraft: l.aircraft,
    });

    this.frames++;
    if (t - this.statAt > 1000) this.stats(t);
    this.work(2);
    this.worked = performance.now() - began;
  };

  private reservedAt = 0;
  private boxes: [number, number, number, number][] = [];
  /** Screen areas covered by the interface, so that map labels keep clear of them. */
  private reserved() {
    if (performance.now() - this.reservedAt > 700) {
      this.reservedAt = performance.now();
      this.boxes = [...document.querySelectorAll(".brand, .stats, .view-controls, .top-right > *, .detail")].map((e) => { const r = e.getBoundingClientRect(); return [r.x - 6, r.y - 4, r.width + 12, r.height + 8]; });
    }
    return this.boxes;
  }

  private updateHover() {
    if (!this.pointer.over) { this.hover = this.hoverAirport = null; return; }
    this.hover = this.pickPlane(this.pointer.x, this.pointer.y, 14);
    this.hoverAirport = this.hover ? null : this.pickAirport(this.pointer.x, this.pointer.y, 11);
    this.gl.style.cursor = this.hover || this.hoverAirport ? "pointer" : "grab";
  }

  private stats(t: number) {
    const v = this.view, fps = (this.frames * 1000) / Math.max(1, t - this.fpsAt);
    this.frames = 0;
    this.fpsAt = t;
    this.statAt = t;
    set({ fps: Math.round(fps) });
    if (!this.jobs.has("count")) this.jobs.set("count", this.count());
    if (get().settings.imagery !== "off") {
      const info = this.imagery.failing ? "Imagery server unreachable: using the built-in texture" : "";
      if (get().info.imagery !== info) setInfo({ imagery: info });
    }
    const rad = this.imagery.enabled && this.radar.enabled && this.radar.failing ? "Radar unreachable" : "";
    if (rad && get().info.radar !== rad) setInfo({ radar: rad });

    const active = !get().playback.on && document.visibilityState === "visible" && v.altitude < 1.4;
    this.link.setView(v.lat / DEG, v.lon / DEG, Math.min(4000, v.radius() * EARTH_NM), active);
  }

  /** How much is on screen. */
  private *count(): Generator<undefined, void> {
    const v = this.view, at: Screen = { x: 0, y: 0, depth: 0, visible: false };
    const seen = (lon: number, lat: number) => { const s = v.project(lon * DEG, lat * DEG, 0, at); return s.visible && s.x > 0 && s.y > 0 && s.x < v.width && s.y < v.height; };
    let visible = 0, airports = 0, n = 0;
    const near = v.radius() * 1.1 + 0.02;
    if (get().layers.aircraft)
      for (const p of this.planes.values()) {
        if (++n % 200 === 0) yield;
        if (p.slot >= 0 && this.layer.isVisible(p) && Math.abs(p.lat * DEG - v.lat) <= near && seen(p.lon, p.lat)) visible++;
      }
    const { layers: l } = get();
    const min = !l.airports && !l.majorAirports ? 9 : !l.airports || v.altitude > 0.5 ? 3 : v.altitude > 0.12 ? 2 : 1;
    for (const a of ref.airports) {
      if (a.size < min) break;
      if (++n % 200 === 0) yield;
      if (Math.abs(a.lat * DEG - v.lat) <= near && seen(a.lon, a.lat)) airports++;
    }
    if (get().visible !== visible || get().airportsShown !== airports) set({ visible, airportsShown: airports });
  }
}
