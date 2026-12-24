import { PerspectiveCamera, Vector3 } from "three";
import { DEG, subsolar, wrapPi } from "../../shared/geo.ts";
import { shared } from "./glsl.ts";

export const FOV = 34;
export const MIN_DIST = 0.00045; // ~2.9 km above the target
export const HOME_DIST = 2.52;
const MAX_DIST_GLOBE = 6;
const MAX_LAT = 88 * DEG;
/** Below this the ray only grazes the ground, and one pixel would swing the globe a long way. */
const MIN_SLOPE = 0.17;

const merc = (lat: number) => Math.log(Math.tan(Math.PI / 4 + Math.max(-1.4844, Math.min(1.4844, lat)) / 2));
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const smooth = (a: number, b: number, v: number) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

export interface Screen { x: number; y: number; depth: number; visible: boolean }
interface Flight { t: number; dur: number; from: [number, number, number, number, number]; to: [number, number, number, number, number]; arc: number; hump: number }

type Vec = [number, number, number];
const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec, b: Vec): Vec => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const onUnit = (lon: number, lat: number): Vec => [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];

/** A point of the Earth held under a point of the window. */
interface Hold { kind: "drag" | "zoom" | "turn"; lon: number; lat: number; on: boolean; x: number; y: number; px: number; py: number }

/**
 * Camera model: a point on the Earth, a distance from it, a compass bearing and a tilt.
 *
 * It moves the way Google Earth does. The place you take hold of stays under the cursor or finger, a push
 * sets the globe spinning until it slows down or is touched, zooming and turning happen around the place
 * pointed at, and north stays where it was except when you go over a pole.
 */
export class View {
  lon = 0;
  lat = 0.6;
  dist = 9;
  bearing = 0;
  pitch = 0;
  morph = 0;
  flatK = 1;
  width = 1;
  height = 1;
  /** Horizontal shift of the view centre in px, used to clear the detail panel. */
  shiftX = 0;
  shiftY = 0;
  readonly camera = new PerspectiveCamera(FOV, 1, 0.001, 30);

  private wantDist = HOME_DIST;
  private wantBearing = 0;
  private wantPitch = 0;
  private wantMorph = 0;
  /** Spin after a push, radians per second towards the right and the top of the window. */
  private vx = 0;
  private vy = 0;
  private hold: Hold | null = null;
  private trail: { t: number; x: number; y: number }[] = [];
  /** Heading to come back to after passing close to a pole. */
  private astray: number | null = null;
  private push: [number, number] = [0, 0];
  private flight: Flight | null = null;
  private wantShift: [number, number] = [0, 0];
  private vp = new Float64Array(16);
  private cam = new Vector3();
  lastInput = 0;
  /** Somebody has taken the controls. From then on the globe stays where it is left. */
  used = false;

  get flat() { return this.wantMorph === 1; }
  get maxDist() { return this.wantMorph ? 11 : MAX_DIST_GLOBE; }
  /** Real-world height of the camera target distance, in Earth radii, whatever the projection scale. */
  get altitude() { return (this.dist * Math.cos(this.lat) ** this.morph) / (this.morph ? this.flatK ** this.morph : 1); }
  get flying() { return this.flight !== null; }

  resize(w: number, h: number) {
    this.width = w;
    this.height = h;
    this.camera.aspect = w / h;
  }

  setShift(x: number, y: number) { this.wantShift = [x, y]; }

  private touched() {
    this.lastInput = performance.now();
    this.used = true;
    if (!this.flight) return;
    this.flight = null;
    this.wantDist = this.dist; this.wantBearing = this.bearing; this.wantPitch = this.pitch;
  }

  /* ---------- Taking hold ---------- */

  /** Still turning noticeably after a push. */
  get spinning() { return Math.hypot(this.vx, this.vy) > 0.03 * Math.min(1, this.dist); }
  get held() { return this.hold !== null && this.hold.kind !== "zoom"; }

  /**
   * Take hold of the place under a pixel: `drag` carries it along, `turn` swings the camera around it.
   * `since` is when the hand started to move, if that was a moment ago.
   */
  grab(x: number, y: number, kind: "drag" | "turn" = "drag", since = performance.now()) {
    this.touched();
    this.vx = this.vy = 0;
    this.hold = this.take(kind, x, y);
    this.trail = [{ t: Math.max(since, performance.now() - 100), x: 0, y: 0 }];
  }
  dragTo(x: number, y: number, at = performance.now()) {
    this.touched();
    if (this.hold) { this.hold.x = x; this.hold.y = y; this.lastMove = at; }
  }
  /** Let go. A hand still moving at that moment leaves the globe spinning. */
  release(at = performance.now()) {
    const now = performance.now();
    if (this.hold?.kind === "drag" && at - this.lastMove < 70) {
      this.carry(this.hold); // movement since the last frame counts too
      // The speed over the last tenth of a second, or over the last frames where those take longer.
      let i = this.trail.length - 1;
      while (i > 0 && now - this.trail[i].t < 100) i--;
      const dt = Math.max(8, now - this.trail[i].t) / 1000, recent = this.trail.slice(i + 1);
      const vx = recent.reduce((n, p) => n + p.x, 0) / dt, vy = recent.reduce((n, p) => n + p.y, 0) / dt, v = Math.hypot(vx, vy), most = 3.5 * Math.min(1, this.dist);
      this.vx = v > most ? (vx / v) * most : vx;
      this.vy = v > most ? (vy / v) * most : vy;
    }
    this.hold = null;
    this.settleHeading();
  }
  private lastMove = 0;

  private take(kind: Hold["kind"], x: number, y: number): Hold {
    const p = this.hit(x, y), at = p && p.slope > (kind === "drag" ? MIN_SLOPE : 0.3) ? this.place(p) : null;
    return { kind, lon: at?.[0] ?? 0, lat: at?.[1] ?? 0, on: at !== null, x, y, px: x, py: y };
  }

  /** Put the held place back under its pixel, after the hand, the distance, the heading or the tilt has moved. */
  private carry(h: Hold) {
    this.apply();
    const lon = this.lon, lat = this.lat, bearing = this.bearing;
    const p = this.hit(h.x, h.y), sure = p !== null && p.slope > (h.kind === "drag" ? MIN_SLOPE : 0.3);
    if (h.on && sure) {
      if (this.morph > 0.5) {
        this.lon = wrapPi(h.lon - p.e / this.flatK);
        this.lat = clamp(Math.atan(Math.sinh(merc(h.lat) - p.n / this.flatK)), -1.4, 1.4);
      } else {
        const g = onUnit(h.lon, h.lat), moved = this.rollOnto(this.place(p), g);
        if (this.polar()) this.drift(bearing);
        else if (h.kind === "drag") this.level(g, this.wantBearing, moved);
        else for (let i = 0; i < 2; i++) this.level(g, bearing, Infinity);
      }
    } else if (h.kind === "drag") {
      // Off the edge of the globe, or skimming the horizon: turn at the pace of the middle of the view.
      const k = (2 * Math.tan((FOV * DEG) / 2) * Math.min(this.dist, 3.2)) / this.height;
      this.roll(-(h.x - h.px) * k, ((h.y - h.py) * k) / Math.max(0.35, Math.cos(this.pitch)));
      if (sure) { this.apply(); Object.assign(h, this.take("drag", h.x, h.y)); }
    } else h.on = false;
    h.px = h.x; h.py = h.y;
    if (h.kind !== "drag") return;
    // Remember how far the view moved, as seen on screen, to know how hard it was pushed.
    const dLon = wrapPi(this.lon - lon), c = Math.cos(bearing), s = Math.sin(bearing);
    let e: number, n: number;
    if (this.morph > 0.5) { e = dLon * this.flatK; n = (merc(this.lat) - merc(lat)) * this.flatK; }
    else { e = Math.cos(this.lat) * Math.sin(dLon); n = Math.cos(lat) * Math.sin(this.lat) - Math.sin(lat) * Math.cos(this.lat) * Math.cos(dLon); }
    this.trail.push({ t: performance.now(), x: e * c - n * s, y: e * s + n * c });
    if (this.trail.length > 24) this.trail.shift();
  }

  /* ---------- Turning the globe ---------- */

  /** Turn everything around an axis through the Earth's centre. */
  private rotate(axis: Vec, angle: number) {
    const sl = Math.sin(this.lat), cl = Math.cos(this.lat), so = Math.sin(this.lon), co = Math.cos(this.lon), sb = Math.sin(this.bearing), cb = Math.cos(this.bearing);
    const s = Math.sin(angle), c = Math.cos(angle);
    const turn = (v: Vec): Vec => { const x = cross(axis, v), d = dot(axis, v) * (1 - c); return [v[0] * c + x[0] * s + axis[0] * d, v[1] * c + x[1] * s + axis[1] * d, v[2] * c + x[2] * s + axis[2] * d]; };
    const at = turn([cl * co, cl * so, sl]), top = turn([-so * sb - sl * co * cb, co * sb - sl * so * cb, cl * cb]);
    this.lat = Math.atan2(at[2], Math.hypot(at[0], at[1]));
    this.lon = Math.atan2(at[1], at[0]);
    const s2 = Math.sin(this.lat), c2 = Math.cos(this.lat), so2 = Math.sin(this.lon), co2 = Math.cos(this.lon);
    const b = Math.atan2(dot(top, [-so2, co2, 0]), dot(top, [-s2 * co2, -s2 * so2, c2]));
    this.bearing += wrapPi(b - this.bearing);
  }

  /** The shortest turn that brings a place to where another one was. Returns its angle. */
  private rollOnto(from: [number, number], g: Vec): number {
    const axis = cross(onUnit(...from), g), s = Math.hypot(...axis);
    if (s < 1e-15) return 0;
    const angle = Math.atan2(s, dot(onUnit(...from), g));
    this.rotate([axis[0] / s, axis[1] / s, axis[2] / s], angle);
    return angle;
  }

  /** Swing the view around a place until the heading is right again, but no faster than the hand moves. */
  private level(g: Vec, bearing: number, moved: number) {
    const off = wrapPi(bearing - this.bearing);
    if (Math.abs(off) < 1e-10) return;
    const { lon, lat, bearing: was } = this;
    this.rotate(g, 1e-4);
    const gain = wrapPi(this.bearing - was) / 1e-4;
    this.lon = lon; this.lat = lat; this.bearing = was;
    const away = Math.hypot(...cross(onUnit(lon, lat), g)), most = away < 1e-6 ? Math.PI : Math.min(Math.PI, (1.5 * moved) / away);
    this.rotate(g, clamp(off / (Math.abs(gain) < 0.2 ? 0.2 * (Math.sign(gain) || 1) : gain), -most, most));
  }

  /** Move the view by an angle towards the right and the top of the window. */
  private roll(right: number, up: number) {
    const w = Math.hypot(right, up), c = Math.cos(this.bearing), s = Math.sin(this.bearing);
    if (w < 1e-15) return;
    if (this.morph > 0.5) {
      this.lon = wrapPi(this.lon + (right * c + up * s) / this.flatK);
      this.lat = clamp(Math.atan(Math.sinh(merc(this.lat) + (up * c - right * s) / this.flatK)), -1.4, 1.4);
      return;
    }
    const was = this.bearing, e = (right * c + up * s) / w, n = (up * c - right * s) / w;
    const sl = Math.sin(this.lat), cl = Math.cos(this.lat), so = Math.sin(this.lon), co = Math.cos(this.lon);
    this.rotate(cross([cl * co, cl * so, sl], [-so * e - sl * co * n, co * e - sl * so * n, cl * n]), w);
    if (this.polar()) this.drift(was);
    else this.bearing = was;
  }

  /** So close to a pole that keeping north up would whirl the globe around. */
  private polar() { return Math.PI / 2 - Math.abs(this.lat) < clamp(this.radius() * 0.16, DEG, 14 * DEG); }
  private drift(was: number) {
    this.astray ??= was;
    this.wantBearing = this.bearing;
  }
  /** Back from a pole: straighten up if the globe is only leaning, stay if it has been turned around. */
  private settleHeading() {
    if (this.astray === null || this.polar()) return;
    const back = wrapPi(this.astray - this.bearing);
    if (Math.abs(back) < 1) this.wantBearing = this.bearing + back;
    this.astray = null;
  }

  /* ---------- Commands ---------- */

  /** Keys held down: -1..1 towards the right and the top of the window. */
  steer(x: number, y: number) {
    if (x || y) { this.touched(); this.hold = null; }
    this.push = [x, y];
  }

  /** Zoom towards the place under a pixel, or the middle of the view. */
  zoom(factor: number, x?: number, y?: number) {
    this.touched();
    this.wantDist = clamp(this.wantDist * factor, MIN_DIST, this.maxDist);
    if (this.held) return;
    if (x === undefined) { this.hold = null; return; }
    const h = this.hold;
    if (!h || Math.hypot(h.x - x, h.y - y!) > 3) { this.apply(); this.hold = this.take("zoom", x, y!); }
    // Going out into space around a place near the edge would swing the globe; the middle is calmer.
    if (factor > 1 && this.dist > 0.9) this.hold = null;
  }

  /** Two fingers: the distance and the heading follow them at once. */
  pinch(factor: number, twist: number) {
    this.touched();
    this.dist = this.wantDist = clamp(this.dist * factor, MIN_DIST, this.maxDist);
    this.bearing += twist;
    this.wantBearing = this.bearing;
    this.astray = null;
  }

  orbit(dBearing: number, dPitch: number) {
    this.touched();
    this.wantBearing += dBearing;
    this.wantPitch = clamp(this.wantPitch + dPitch, 0, this.maxPitch());
    this.astray = null;
  }

  resetNorth() {
    this.touched();
    this.wantBearing = Math.round(this.wantBearing / (2 * Math.PI)) * 2 * Math.PI;
    this.wantPitch = 0;
    this.astray = null;
  }

  private maxPitch() { return 0.25 + 1.0 * (1 - smooth(0.02, 1.6, this.dist)); }

  setFlat(on: boolean) {
    if (on === this.flat) return;
    if (on) {
      this.flatK = Math.max(0.2, Math.cos(this.lat));
      this.wantMorph = 1;
      if (this.dist > 1.2) this.flyTo(this.lon, clamp(this.lat, -0.35, 0.35), this.fitFlat(), { bearing: 0, pitch: 0 });
    } else {
      // Rescaling the map and the camera distance together leaves the picture unchanged.
      const k = Math.max(0.2, Math.cos(this.lat)) / this.flatK;
      this.dist *= k;
      this.wantDist *= k;
      this.flatK *= k;
      this.wantMorph = 0;
      if (this.wantDist > 2) this.flyTo(this.lon, this.lat, HOME_DIST, { bearing: 0, pitch: 0 });
      else this.wantDist = clamp(this.wantDist, MIN_DIST, MAX_DIST_GLOBE);
    }
  }
  /** Distance at which the flat map covers the window. */
  fitFlat() {
    const h = 4.6 * this.flatK, w = 6.4 * this.flatK;
    const t = 2 * Math.tan((FOV * DEG) / 2);
    return clamp(Math.min(h / t, w / t / (this.width / this.height)), 1, 11);
  }

  flyTo(lon: number, lat: number, dist: number, opt: { bearing?: number; pitch?: number; dur?: number } = {}) {
    lat = clamp(lat, -MAX_LAT, MAX_LAT);
    const dLon = wrapPi(lon - this.lon);
    const arc = Math.acos(clamp(Math.sin(this.lat) * Math.sin(lat) + Math.cos(this.lat) * Math.cos(lat) * Math.cos(dLon), -1, 1));
    dist = clamp(dist, MIN_DIST, this.maxDist);
    const zoomSteps = Math.abs(Math.log(dist / this.dist));
    const dur = opt.dur ?? clamp(700 + arc * 900 + zoomSteps * 260, 700, 3600);
    const bearing = this.bearing + wrapPi((opt.bearing ?? this.wantBearing) - this.bearing);
    this.flight = {
      t: 0, dur, arc,
      from: [this.lon, this.lat, this.dist, this.bearing, this.pitch],
      to: [this.lon + dLon, lat, dist, bearing, opt.pitch ?? this.wantPitch],
      hump: Math.max(0, arc * 0.75 - Math.max(dist, this.dist)),
    };
    this.wantDist = dist;
    this.wantBearing = bearing;
    this.wantPitch = opt.pitch ?? this.wantPitch;
    this.vx = this.vy = 0;
    this.hold = this.astray = null;
    this.lastInput = performance.now();
  }

  /** Pull the view towards a moving target. Used while following an aircraft. */
  track(lon: number, lat: number, dt: number) {
    if (this.flight) {
      this.flight.to[0] = this.flight.from[0] + wrapPi(lon - this.flight.from[0]);
      this.flight.to[1] = lat;
      return;
    }
    const k = 1 - Math.exp(-dt * 6);
    this.lon = wrapPi(this.lon + wrapPi(lon - this.lon) * k);
    this.lat += (lat - this.lat) * k;
    this.vx = this.vy = 0;
    // The aircraft is the pivot now, not the place under the cursor.
    if (this.hold?.kind === "turn") this.hold.on = false;
    else this.hold = null;
  }

  spin(rad: number) { this.lon = wrapPi(this.lon + rad); }

  step(dt: number) {
    const f = this.flight;
    if (f) {
      f.t = Math.min(1, f.t + (dt * 1000) / f.dur);
      const e = ease(f.t);
      this.lon = wrapPi(f.from[0] + (f.to[0] - f.from[0]) * e);
      this.lat = f.from[1] + (f.to[1] - f.from[1]) * e;
      this.dist = Math.exp(Math.log(f.from[2]) + (Math.log(f.to[2]) - Math.log(f.from[2])) * e) + f.hump * Math.sin(Math.PI * e) ** 2;
      this.bearing = f.from[3] + (f.to[3] - f.from[3]) * e;
      this.pitch = f.from[4] + (f.to[4] - f.from[4]) * e;
      if (f.t >= 1) this.flight = null;
    } else {
      const h = this.hold, k = 1 - Math.exp(-dt * 9), turn = 1 - Math.exp(-dt * (h?.kind === "turn" ? 24 : 7));
      const zooming = Math.abs(this.wantDist / this.dist - 1) > 1e-5;
      this.dist = zooming ? Math.exp(Math.log(this.dist) + (Math.log(this.wantDist) - Math.log(this.dist)) * k) : this.wantDist;
      this.wantPitch = Math.min(this.wantPitch, this.maxPitch());
      this.pitch += (this.wantPitch - this.pitch) * turn;
      if (h?.kind !== "drag") this.bearing += (this.wantBearing - this.bearing) * turn;
      if (h && (h.on || h.kind === "drag")) this.carry(h);
      if (h?.kind === "zoom" && !zooming) this.hold = null;
      if (!h) this.glide(dt);
    }
    const m = 1 - Math.exp(-dt * 4.5);
    this.morph += (this.wantMorph - this.morph) * m;
    if (Math.abs(this.wantMorph - this.morph) < 0.0015) this.morph = this.wantMorph;
    this.shiftX += (this.wantShift[0] - this.shiftX) * (1 - Math.exp(-dt * 7));
    this.shiftY += (this.wantShift[1] - this.shiftY) * (1 - Math.exp(-dt * 7));
    this.apply();
  }

  /** What the globe does by itself: spin on after a push, or move while a key is down. */
  private glide(dt: number) {
    const [x, y] = this.push, pace = 0.75 * Math.min(1.6, this.dist);
    if (x || y) {
      const k = 1 - Math.exp(-dt * 7);
      this.vx += (x * pace - this.vx) * k;
      this.vy += (y * pace - this.vy) * k;
    }
    if (Math.hypot(this.vx, this.vy) < 1e-4 * this.dist) { this.vx = this.vy = 0; return; }
    this.roll(this.vx * dt, this.vy * dt);
    if (x || y) return;
    // From far away the globe is heavy and spins on for a few seconds; close to the ground it stops sooner.
    const damp = Math.exp(-dt * (1.3 + 2.4 * (1 - smooth(0.02, 0.8, this.dist))));
    this.vx *= damp;
    this.vy *= damp;
    this.settleHeading();
  }

  private apply() {
    const { camera: c, cam } = this;
    const sp = Math.sin(this.pitch), cp = Math.cos(this.pitch), sb = Math.sin(this.bearing), cb = Math.cos(this.bearing);
    cam.set(-this.dist * sp * sb, -this.dist * sp * cb, this.dist * cp);
    c.position.copy(cam);
    c.up.set(sb * cp, cb * cp, sp);
    c.lookAt(0, 0, 0);
    c.near = this.dist * 0.01;
    c.far = this.dist + 40;
    if (Math.abs(this.shiftX) + Math.abs(this.shiftY) > 0.5) c.setViewOffset(this.width, this.height, this.shiftX, this.shiftY, this.width, this.height);
    else if (c.view) c.clearViewOffset();
    c.updateProjectionMatrix();
    c.updateMatrixWorld();
    const p = c.projectionMatrix.elements, v = c.matrixWorldInverse.elements;
    for (let col = 0; col < 4; col++)
      for (let row = 0; row < 4; row++) this.vp[col * 4 + row] = p[row] * v[col * 4] + p[4 + row] * v[col * 4 + 1] + p[8 + row] * v[col * 4 + 2] + p[12 + row] * v[col * 4 + 3];
  }

  /** Local-frame position of a geographic point, mirroring geoRel() in the shaders. */
  local(lon: number, lat: number, h: number, out: [number, number, number]) {
    const dlon = wrapPi(lon - this.lon), dlat = lat - this.lat, cl = Math.cos(lat);
    let s = Math.sin(dlon / 2); s = 2 * s * s;
    const d = Math.sin(dlat / 2);
    let x = cl * Math.sin(dlon), y = Math.sin(dlat) + s * Math.sin(this.lat) * cl, z = -2 * d * d - s * Math.cos(this.lat) * cl;
    x += h * x; y += h * y; z += h * (z + 1);
    if (this.morph > 0) {
      const m = this.morph;
      x += (dlon * this.flatK - x) * m;
      y += ((merc(lat) - merc(this.lat)) * this.flatK - y) * m;
      z += (h - z) * m;
    }
    out[0] = x; out[1] = y; out[2] = z;
    return out;
  }

  private tmp: [number, number, number] = [0, 0, 0];
  project(lon: number, lat: number, h: number, out: Screen): Screen {
    const [x, y, z] = this.local(lon, lat, h, this.tmp);
    const m = this.vp;
    const w = m[3] * x + m[7] * y + m[11] * z + m[15];
    out.depth = w;
    if (w <= 0) { out.visible = false; return out; }
    out.x = ((m[0] * x + m[4] * y + m[8] * z + m[12]) / w * 0.5 + 0.5) * this.width;
    out.y = (0.5 - ((m[1] * x + m[5] * y + m[9] * z + m[13]) / w) * 0.5) * this.height;
    out.visible = this.morph > 0.5 || this.inFront(x, y, z);
    return out;
  }

  private inFront(x: number, y: number, z: number): boolean {
    const cx = this.cam.x, cy = this.cam.y, cz = this.cam.z + 1;
    let dx = x - cx, dy = y - cy, dz = z + 1 - cz;
    const len = Math.hypot(dx, dy, dz);
    dx /= len; dy /= len; dz /= len;
    const t = -(cx * dx + cy * dy + cz * dz);
    if (t >= len) return true;
    return Math.hypot(cx + dx * t, cy + dy * t, cz + dz * t) > 0.999;
  }

  /** Where a pixel's ray meets the ground: in the local frame (on the flat map, its plane), and how steeply. */
  private hit(px: number, py: number): { e: number; n: number; u: number; slope: number } | null {
    const c = this.camera, e = c.matrixWorld.elements, p = c.projectionMatrix.elements;
    const nx = (px / this.width) * 2 - 1, ny = 1 - (py / this.height) * 2;
    const vx = (nx + p[8]) / p[0], vy = (ny + p[9]) / p[5];
    let dx = e[0] * vx + e[4] * vy - e[8], dy = e[1] * vx + e[5] * vy - e[9], dz = e[2] * vx + e[6] * vy - e[10];
    const l = Math.hypot(dx, dy, dz);
    dx /= l; dy /= l; dz /= l;
    const { x: cx, y: cy, z: cz } = this.cam;
    if (this.morph > 0.5) {
      if (dz >= -1e-6) return null;
      const t = -cz / dz;
      return { e: cx + dx * t, n: cy + dy * t, u: 1, slope: -dz };
    }
    const oz = cz + 1;
    const b = cx * dx + cy * dy + oz * dz;
    // |cam|^2 - 1 expanded so it stays exact when the camera is close to the ground.
    const q = cx * cx + cy * cy + cz * cz + 2 * cz;
    const disc = b * b - q;
    if (disc < 0) return null;
    const t = q / (-b + Math.sqrt(disc));
    if (t < 0) return null;
    const E = cx + dx * t, N = cy + dy * t, U = oz + dz * t;
    return { e: E, n: N, u: U, slope: -(E * dx + N * dy + U * dz) };
  }
  private place(p: { e: number; n: number; u: number }): [number, number] {
    if (this.morph > 0.5) return [wrapPi(this.lon + p.e / this.flatK), Math.atan(Math.sinh(merc(this.lat) + p.n / this.flatK))];
    const s0 = Math.sin(this.lat), c0 = Math.cos(this.lat), out = p.u * c0 - p.n * s0;
    return [wrapPi(this.lon + Math.atan2(p.e, out)), Math.atan2(p.n * c0 + p.u * s0, Math.hypot(p.e, out))];
  }

  /** Geographic point under a pixel, or null when the ray misses the Earth. */
  unproject(px: number, py: number): [number, number] | null {
    const p = this.hit(px, py);
    return p && this.place(p);
  }

  /**
   * The patch of ground within which something drawn close to a pixel must lie: a few pixels wide, plus room for
   * height and for movement since the last fix. Null near the horizon, where it could be anywhere.
   */
  around(x: number, y: number, reach: number): { lon: number; lat: number; r: number } | null {
    const p = this.hit(x, y);
    if (!p || this.morph > 0 || p.slope < 0.35) return null;
    const [lon, lat] = this.place(p), away = Math.hypot(p.e - this.cam.x, p.n - this.cam.y, p.u - 1 - this.cam.z);
    return { lon, lat, r: (((reach + 12) * away * 2 * Math.tan((FOV * DEG) / 2)) / this.height + 0.0024 * shared.uAltK.value) / p.slope + 0.012 };
  }

  /** Whether the ground fills the whole window, with no sky at any corner. */
  get grounded() {
    const { width: w, height: h } = this;
    return this.hit(0, 0) !== null && this.hit(w, 0) !== null && this.hit(0, h) !== null && this.hit(w, h) !== null;
  }

  /** Radius around the view centre that is on screen, radians of arc. */
  radius(): number {
    if (this.morph < 0.5 && this.dist > 1.2) return Math.PI / 2;
    const half = (Math.hypot(this.width, this.height) / 2 / this.height) * 2 * Math.tan((FOV * DEG) / 2) * this.dist;
    const r = half / Math.max(0.25, Math.cos(this.pitch)) / (this.morph > 0.5 ? this.flatK / Math.cos(this.lat) : 1);
    return Math.min(Math.PI, r > 0.9 && this.morph < 0.5 ? Math.PI / 2 : r);
  }

  uniforms(nowMs: number) {
    const s = shared, sl = Math.sin(this.lat), cl = Math.cos(this.lat);
    s.uCenter.value.set(this.lon, this.lat);
    s.uSC.value.set(sl, cl);
    s.uMercY.value = merc(this.lat);
    s.uMorph.value = this.morph;
    s.uFlatK.value = this.flatK;
    s.uCam.value.copy(this.cam);
    s.uView.value.set(this.width, this.height);
    s.uPx.value = (2 * Math.tan((FOV * DEG) / 2)) / this.height;
    s.uDist.value = this.altitude;
    s.uAltK.value = 1 + 9 * smooth(0.02, 1.1, this.altitude);
    const [slat, slon] = subsolar(nowMs);
    const dl = slon * DEG - this.lon, a = slat * DEG;
    s.uSun.value.set(Math.cos(a) * Math.sin(dl), cl * Math.sin(a) - sl * Math.cos(a) * Math.cos(dl), sl * Math.sin(a) + cl * Math.cos(a) * Math.cos(dl));
    const so = Math.sin(this.lon), co = Math.cos(this.lon);
    // Rows are the local east, north and up axes in Earth-fixed coordinates.
    s.uRot.value.set(-so, co, 0, -sl * co, -sl * so, cl, cl * co, cl * so, sl);
  }
}
