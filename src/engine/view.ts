import { PerspectiveCamera, Vector3 } from "three";
import { DEG, subsolar, wrapPi } from "../../shared/geo.ts";
import { shared } from "./glsl.ts";

export const FOV = 34;
export const MIN_DIST = 0.00045; // ~2.9 km above the target
export const HOME_DIST = 2.52;
const MAX_DIST_GLOBE = 6;
const MAX_LAT = 88 * DEG;

const merc = (lat: number) => Math.log(Math.tan(Math.PI / 4 + Math.max(-1.4844, Math.min(1.4844, lat)) / 2));
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const smooth = (a: number, b: number, v: number) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

export interface Screen { x: number; y: number; depth: number; visible: boolean }
interface Flight { t: number; dur: number; from: [number, number, number, number, number]; to: [number, number, number, number, number]; arc: number; hump: number }

/** Camera model: a point on the Earth, a distance from it, a compass bearing and a tilt. */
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
  private vLon = 0;
  private vLat = 0;
  private anchor: { x: number; y: number } | null = null;
  private flight: Flight | null = null;
  private wantShift: [number, number] = [0, 0];
  private vp = new Float64Array(16);
  private cam = new Vector3();
  lastInput = 0;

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
    this.flight = null;
  }

  drag(dx: number, dy: number, inertia = true) {
    this.touched();
    const k = (2 * Math.tan((FOV * DEG) / 2) * Math.min(this.dist, 3.2)) / this.height;
    const c = Math.cos(this.bearing), s = Math.sin(this.bearing);
    const fy = dy / Math.max(0.35, Math.cos(this.pitch));
    const east = -(dx * c + -fy * s) * k, north = (fy * c + dx * s) * k;
    const scale = this.morph > 0.5 ? 1 / this.flatK : 1;
    const dLon = this.morph > 0.5 ? east * scale : east / Math.max(0.25, Math.cos(this.lat));
    const dLat = north * scale * (this.morph > 0.5 ? Math.cos(this.lat) : 1);
    this.move(dLon, dLat);
    if (inertia) {
      const now = performance.now();
      const dt = Math.max(8, now - this.lastMove);
      const mix = Math.min(1, dt / 60);
      this.vLon += ((dLon / dt) * 1000 - this.vLon) * mix;
      this.vLat += ((dLat / dt) * 1000 - this.vLat) * mix;
      this.lastMove = now;
    }
  }
  private lastMove = 0;

  grab() { this.touched(); this.vLon = this.vLat = 0; this.lastMove = performance.now(); }
  release() { if (performance.now() - this.lastMove > 80) this.vLon = this.vLat = 0; }

  private move(dLon: number, dLat: number) {
    this.lon = wrapPi(this.lon + dLon);
    this.lat = clamp(this.lat + dLat, -MAX_LAT, this.morph > 0.5 ? 1.4 : MAX_LAT);
    if (this.morph > 0.5) this.lat = Math.max(this.lat, -1.4);
  }

  zoom(factor: number, x?: number, y?: number) {
    this.touched();
    this.wantDist = clamp(this.wantDist * factor, MIN_DIST, this.maxDist);
    this.anchor = x === undefined ? null : { x, y: y! };
  }

  orbit(dBearing: number, dPitch: number) {
    this.touched();
    this.wantBearing += dBearing;
    this.wantPitch = clamp(this.wantPitch + dPitch, 0, this.maxPitch());
  }

  resetNorth() {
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
    this.vLon = this.vLat = 0;
    this.anchor = null;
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
    this.vLon = this.vLat = 0;
    this.anchor = null;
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
      const k = 1 - Math.exp(-dt * 9);
      const next = Math.exp(Math.log(this.dist) + (Math.log(this.wantDist) - Math.log(this.dist)) * k);
      if (this.anchor && Math.abs(next / this.dist - 1) > 1e-5) {
        const a = this.unproject(this.anchor.x, this.anchor.y);
        this.dist = next;
        this.apply();
        const b = this.unproject(this.anchor.x, this.anchor.y);
        // Near the limb a pixel spans a huge arc; only steer when the point is well inside the disc.
        if (a && b) {
          const dLon = wrapPi(a[0] - b[0]), dLat = a[1] - b[1];
          if (Math.abs(dLon) < 0.4 && Math.abs(dLat) < 0.4) this.move(dLon, dLat);
        }
      } else this.dist = next;
      this.bearing += (this.wantBearing - this.bearing) * k;
      this.wantPitch = Math.min(this.wantPitch, this.maxPitch());
      this.pitch += (this.wantPitch - this.pitch) * k;
      if (Math.abs(this.vLon) + Math.abs(this.vLat) > 1e-6 && performance.now() - this.lastMove > 30) {
        this.move(this.vLon * dt, this.vLat * dt);
        const damp = Math.exp(-dt * 3.2);
        this.vLon *= damp;
        this.vLat *= damp;
      }
    }
    const m = 1 - Math.exp(-dt * 4.5);
    this.morph += (this.wantMorph - this.morph) * m;
    if (Math.abs(this.wantMorph - this.morph) < 0.0015) this.morph = this.wantMorph;
    this.shiftX += (this.wantShift[0] - this.shiftX) * (1 - Math.exp(-dt * 7));
    this.shiftY += (this.wantShift[1] - this.shiftY) * (1 - Math.exp(-dt * 7));
    this.apply();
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

  /** Geographic point under a pixel, or null when the ray misses the Earth. */
  unproject(px: number, py: number): [number, number] | null {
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
      const m = merc(this.lat) + (cy + dy * t) / this.flatK;
      return [wrapPi(this.lon + (cx + dx * t) / this.flatK), Math.atan(Math.sinh(m))];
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
    const s0 = Math.sin(this.lat), c0 = Math.cos(this.lat);
    return [wrapPi(this.lon + Math.atan2(E, U * c0 - N * s0)), Math.asin(clamp(N * c0 + U * s0, -1, 1))];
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
