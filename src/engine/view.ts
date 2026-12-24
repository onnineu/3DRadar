import { PerspectiveCamera, Vector3 } from "three";
import { DEG, subsolar, wrapPi } from "../../shared/geo.ts";
import { shared } from "./glsl.ts";

export const FOV = 34;
export const MIN_DIST = 0.00045; // ~2.9 km above the target
export const HOME_DIST = 2.52;
const MAX_DIST_GLOBE = 6;
const MAX_LAT = 88 * DEG;

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const merc = (lat: number) => Math.log(Math.tan(Math.PI / 4 + Math.max(-1.4844, Math.min(1.4844, lat)) / 2));
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const smooth = (a: number, b: number, v: number) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

export interface Screen { x: number; y: number; depth: number; visible: boolean }
interface Flight { t: number; dur: number; from: [number, number, number, number, number]; to: [number, number, number, number, number]; arc: number; hump: number }

/** A place on the ground under a point of the window. */
interface Hold {
  kind: "drag" | "pinch" | "zoom" | "turn";
  lon: number; lat: number;
  /** False when there is no ground there, or none that can be held steadily. */
  on: boolean;
  /** Where the hand is, where it is taken to be after evening out its jitter, and where that was a frame ago. */
  x: number; y: number; sx: number; sy: number; px: number; py: number;
  /** Radians of longitude and latitude for each pixel, seen from far away. */
  perX: number; perY: number;
  dist: number;
}

/**
 * Camera model: a point on the Earth, a distance from it, a compass bearing and a tilt.
 *
 * Dragging turns the globe with the hand: the place taken hold of stays under it. Near the edge of the globe and
 * near the poles that would whirl everything around, so there it turns at a steady pace instead, never much faster
 * than the hand. North never moves unless the view is turned on purpose. A quick push lets the globe glide on for a
 * moment.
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
  /** Glide after a push, radians of longitude and latitude per second (on the flat map, of its own height). */
  private vx = 0;
  private vy = 0;
  private hold: Hold | null = null;
  private trail: { t: number; lon: number; lat: number; px: number }[] = [];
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
  get spinning() { return Math.hypot(this.vx, this.vy) > 0.05 * Math.min(1, this.dist); }
  get held() { return this.hold !== null && this.hold.kind !== "zoom"; }
  /** 0 close to the ground, where the view moves like a map, 1 far out, where the globe turns on its axis. */
  private get far() { return this.morph > 0.5 ? 0 : smooth(0.35, 0.9, this.dist); }
  /** Size of a pixel at a distance of one. */
  private get pixel() { return (2 * Math.tan((FOV * DEG) / 2)) / this.height; }

  /**
   * Take hold of what is under a pixel: `drag` and `pinch` carry it along, `turn` swings the camera around it.
   * `since` is when the hand started to move, if that was a moment ago.
   */
  grab(x: number, y: number, kind: "drag" | "pinch" | "turn" = "drag", since = performance.now()) {
    this.touched();
    this.vx = this.vy = 0;
    this.hold = this.take(kind, x, y);
    this.trail = [{ t: Math.max(since, performance.now() - 100), lon: 0, lat: 0, px: 0 }];
  }
  dragTo(x: number, y: number, at = performance.now()) {
    this.touched();
    if (this.hold) { this.hold.x = x; this.hold.y = y; this.lastMove = at; }
  }
  /** Let go. After a quick push the globe glides on for a moment; after a slow drag it stays where it was put. */
  release(at = performance.now()) {
    const now = performance.now(), h = this.hold;
    if (h?.kind === "drag" && at - this.lastMove < 60) {
      this.carry(h, Infinity); // movement since the last frame counts too
      // The speed over the last tenth of a second, or over the last frames where those take longer.
      let i = this.trail.length - 1;
      while (i > 0 && now - this.trail[i].t < 100) i--;
      const dt = Math.max(16, now - this.trail[i].t) / 1000, recent = this.trail.slice(i + 1), sum = (k: "lon" | "lat" | "px") => recent.reduce((n, p) => n + p[k], 0) / dt;
      let vx = sum("lon"), vy = sum("lat");
      const push = smooth(90, 420, sum("px"));
      // A push sideways is meant sideways, even when the hand strays a little.
      vy *= smooth(0.15, 0.45, Math.abs(vy) / Math.max(1e-9, Math.abs(vx)));
      const k = push * Math.min(1, (2.2 * Math.min(1, this.dist)) / Math.max(1e-9, Math.hypot(vx, vy)));
      this.vx = vx * k;
      this.vy = vy * k;
    }
    this.hold = null;
  }
  private lastMove = 0;

  private take(kind: Hold["kind"], x: number, y: number): Hold {
    const p = this.hit(x, y), on = p !== null && p.slope > 0.3, at = on ? this.place(p) : null, cl = Math.cos(this.lat), sl = Math.sin(this.lat);
    // The pace at which this place would follow the hand, within limits that keep it even near the edge and the poles.
    const away = p ? Math.hypot(p.e - this.cam.x, p.n - this.cam.y, p.u - 1 - this.cam.z) : Math.min(this.dist, 3.2);
    const unit = this.pixel * Math.min(away, this.dist + 0.35);
    const perX = unit / Math.max(0.62, p ? p.u * cl - p.n * sl : cl), perY = unit / Math.max(0.72, p ? p.u : 1);
    return { kind, lon: at?.[0] ?? 0, lat: at?.[1] ?? 0, on, x, y, sx: x, sy: y, px: x, py: y, perX, perY, dist: this.dist };
  }

  /** Follow the hand, and keep the held place under it when the distance, the heading or the tilt has changed. */
  private carry(h: Hold, dt: number) {
    this.apply();
    const follow = 1 - Math.exp(-dt * 60), hand = h.kind === "drag" || h.kind === "pinch";
    h.sx += (h.x - h.sx) * follow;
    h.sy += (h.y - h.sy) * follow;
    const dx = h.sx - h.px, dy = h.sy - h.py, c = Math.cos(this.bearing), s = Math.sin(this.bearing), lon = this.lon, lat = this.lat;
    const east = -dx * c + dy * s, north = dy * c + dx * s;
    const p = this.hit(h.sx, h.sy), sure = p !== null && p.slope > (this.morph > 0.5 ? 0.12 : 0.3), edge = this.dist > 0.35 && p ? 1 - smooth(0.6, 0.88, p.slope) : 0;
    // In the middle of the globe the place stays under the hand. Towards the edge that would whirl it around, so there
    // the globe keeps its steady pace instead.
    const far = h.kind === "drag" ? this.far * edge : 0;
    const exact = h.on && sure && far < 1 ? this.under(h, p) : null;
    let slipped = false;
    if (exact) {
      let dLon = wrapPi(exact[0] - lon), dLat = exact[1] - lat;
      if (hand && this.morph < 0.5) {
        // Never much faster than the hand itself: rather let the place slip than whirl the globe around.
        const reach = Math.hypot(p!.e, p!.n), step = Math.hypot(dLon * mix(Math.cos(lat), 1, this.far), dLat);
        const most = 2.4 * (this.pixel * this.dist * Math.hypot(dx, dy) + Math.abs(Math.log(this.dist / h.dist)) * reach) + 0.02 * this.pixel * this.dist;
        if (step > most) { dLon *= most / step; dLat *= most / step; slipped = true; }
      }
      this.shift(dLon + (east * h.perX - dLon) * far, dLat + (north * h.perY - dLat) * far);
    } else if (hand) {
      if (this.morph > 0.5) {
        const k = this.pixel * this.dist;
        this.lon = wrapPi(lon + (east * k) / this.flatK);
        this.lat = clamp(Math.atan(Math.sinh(merc(lat) + (north * k) / this.flatK / Math.max(0.35, Math.cos(this.pitch)))), -1.4, 1.4);
      } else this.shift(east * h.perX, north * h.perY);
      slipped = this.far < 1 || sure;
    } else h.on = false;
    // Start afresh from the place that is under the hand now, so that the globe never jerks back to the old one.
    if (exact && far > 0.02) slipped = true;
    if (slipped) { this.apply(); Object.assign(h, this.take(h.kind, h.sx, h.sy), { x: h.x, y: h.y }); }
    h.px = h.sx; h.py = h.sy; h.dist = this.dist;
    if (h.kind !== "drag") return;
    // Remember the latest movement, to know how hard the globe was pushed.
    this.trail.push({ t: performance.now(), lon: wrapPi(this.lon - lon), lat: this.morph > 0.5 ? merc(this.lat) - merc(lat) : this.lat - lat, px: Math.hypot(dx, dy) });
    if (this.trail.length > 24) this.trail.shift();
  }

  private shift(dLon: number, dLat: number) {
    this.lon = wrapPi(this.lon + dLon);
    this.lat = clamp(this.lat + dLat, -MAX_LAT, MAX_LAT);
  }

  /** The view centre that puts the held place where the ray `p` meets the ground, with the heading as it is. */
  private under(h: Hold, p: { e: number; n: number; u: number }): [number, number] {
    if (this.morph > 0.5) return [wrapPi(h.lon - p.e / this.flatK), clamp(Math.atan(Math.sinh(merc(h.lat) - p.n / this.flatK)), -1.4, 1.4)];
    const tilt = Math.atan2(p.n, p.u), rise = Math.asin(clamp(Math.sin(h.lat) / Math.hypot(p.n, p.u), -1, 1));
    // The place can lie on this side of the pole or beyond it: stay on the side where it is now.
    const near = rise - tilt, beyond = wrapPi(Math.PI - rise - tilt);
    const lat = clamp(Math.abs(near - this.lat) <= Math.abs(beyond - this.lat) ? near : beyond, -MAX_LAT, MAX_LAT);
    return [wrapPi(h.lon - Math.atan2(p.e, p.u * Math.cos(lat) - p.n * Math.sin(lat))), lat];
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

  /** Two fingers: the distance and the heading follow them. */
  pinch(factor: number, twist: number) {
    this.touched();
    this.wantDist = clamp(this.wantDist * factor, MIN_DIST, this.maxDist);
    this.wantBearing += twist;
  }

  /** A heading that is only slightly off was hardly meant: straighten it. */
  straighten() {
    const off = wrapPi(this.wantBearing);
    if (Math.abs(off) < 0.2) this.wantBearing -= off;
  }

  orbit(dBearing: number, dPitch: number) {
    this.touched();
    this.wantBearing += dBearing;
    this.wantPitch = clamp(this.wantPitch + dPitch, 0, this.maxPitch());
  }

  resetNorth() {
    this.touched();
    this.wantBearing = Math.round(this.wantBearing / (2 * Math.PI)) * 2 * Math.PI;
    this.wantPitch = 0;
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
    this.hold = null;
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
      const h = this.hold, hand = h?.kind === "pinch", k = 1 - Math.exp(-dt * (hand ? 42 : 9)), turn = 1 - Math.exp(-dt * (hand ? 42 : h?.kind === "turn" ? 20 : 7));
      const zooming = Math.abs(this.wantDist / this.dist - 1) > 1e-5;
      this.dist = zooming ? Math.exp(Math.log(this.dist) + (Math.log(this.wantDist) - Math.log(this.dist)) * k) : this.wantDist;
      this.wantPitch = Math.min(this.wantPitch, this.maxPitch());
      this.pitch += (this.wantPitch - this.pitch) * turn;
      this.bearing += (this.wantBearing - this.bearing) * turn;
      // From far out the camera turns around the middle of the view: around a place near the edge the globe would swing.
      if (h && (h.on || h.kind === "drag" || hand) && !(h.kind === "turn" && this.dist > 0.6)) this.carry(h, dt);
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

  /** What the globe does by itself: glide on after a push, or move while a key is down. */
  private glide(dt: number) {
    const [x, y] = this.push, near = Math.min(1, this.dist), flat = this.morph > 0.5;
    if (x || y) {
      const k = 1 - Math.exp(-dt * 7), pace = 0.8 * Math.min(1.3, this.dist) / (flat ? this.flatK : 1), c = Math.cos(this.bearing), s = Math.sin(this.bearing);
      this.vx += (((x * c + y * s) * pace) / (flat ? 1 : Math.max(0.5, Math.cos(this.lat))) - this.vx) * k;
      this.vy += ((y * c - x * s) * pace - this.vy) * k;
    }
    const v = Math.hypot(this.vx, this.vy);
    if (v < 0.012 * near) { this.vx = this.vy = 0; return; }
    if (flat) {
      this.lon = wrapPi(this.lon + this.vx * dt);
      this.lat = clamp(Math.atan(Math.sinh(merc(this.lat) + this.vy * dt)), -1.4, 1.4);
    } else this.shift(this.vx * dt, this.vy * dt);
    if (Math.abs(this.lat) >= MAX_LAT) this.vy = 0;
    if (x || y) return;
    // Slows down evenly and comes to a clear stop instead of creeping.
    const left = Math.max(0, v * Math.exp(-dt * (2.9 + 1.6 * (1 - smooth(0.02, 0.8, this.dist)))) - 0.09 * near * dt) / v;
    this.vx *= left;
    this.vy *= left;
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
