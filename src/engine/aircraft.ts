import { CustomBlending, DynamicDrawUsage, GLSL3, InstancedBufferAttribute, InstancedBufferGeometry, BufferAttribute, Mesh, OneFactor, OneMinusSrcAlphaFactor, ShaderMaterial } from "three";
import { DEG, EARTH_KM, FT_KM, NM_KM, wrapPi } from "../../shared/geo.ts";
import { FLAG_EMERGENCY, FLAG_GROUND, Icon, type Aircraft } from "../../shared/protocol.ts";
import { GEO, shared } from "./glsl.ts";
import { ATLAS, ICON_DART, makeAtlas } from "./icons.ts";
import { altitudeColors, categoryColors } from "./palette.ts";

/** Longest time a position is carried forward from its last fix before the aircraft is held in place. */
export const MAX_COAST_S = 180;
const BLEND_S = 1.6;
const SIZE: Record<number, number> = { [Icon.Heavy]: 1.22, [Icon.FourEngine]: 1.3, [Icon.Airliner]: 1, [Icon.Turboprop]: 0.88, [Icon.BizJet]: 0.82, [Icon.Light]: 0.7, [Icon.Helicopter]: 0.76, [Icon.Fighter]: 0.82, [Icon.Glider]: 0.72, [Icon.Balloon]: 0.7, [Icon.Drone]: 0.6, [Icon.Vehicle]: 0.5 };

const FT_R = FT_KM / EARTH_KM;
const KT_RADS = NM_KM / 3600 / EARTH_KM;

/** An aircraft as the renderer knows it: the last fix, plus the next one during playback. */
export interface Plane extends Aircraft {
  slot: number;
  /** Next recorded fix, playback only. */
  next: { lat: number; lon: number; fix: number; alt: number | null } | null;
}
export interface Shown { lon: number; lat: number; h: number; altFt: number | null; age: number; coasting: boolean }

const VS = /* glsl */ `
${GEO}
uniform float uCat[6]; uniform vec3 uCatCol[6]; uniform vec3 uAltCol[6]; uniform float uByAlt; uniform float uGround; uniform float uSizePx; uniform float uLod; uniform float uCoast; uniform float uSel; uniform float uHover; uniform float uDim;
in vec4 aPos;   /* lon, lat, altitude in Earth radii (-1 unknown), fix time */
in vec4 aVel;   /* track, speed rad/s, climb R/s, id */
in vec4 aBlend; /* lon/lat offset, time, mode */
in vec4 aLook;  /* icon, category, flags, size */
out vec2 vUv; out vec3 vCol; out float vAlpha; out float vHot;

void main() {
  float cat = aLook.y;
  bool ground = mod(aLook.z, 2.0) > 0.5, sos = mod(floor(aLook.z / 4.0), 2.0) > 0.5;
  bool sel = abs(aVel.w - uSel) < 0.5, hov = abs(aVel.w - uHover) < 0.5;
  if ((uCat[int(cat + 0.5)] < 0.5 || (ground && uGround < 0.5)) && !sel) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }

  float age = uNow - aPos.w;
  float lon = aPos.x, lat = aPos.y;
  if (aBlend.w > 0.5) {
    float t = clamp(age / max(0.001, aBlend.z - aPos.w), 0.0, 1.0);
    lon += aBlend.x * t; lat += aBlend.y * t;
    age = 0.0;
  } else {
    float dt = clamp(age, -5.0, uCoast);
    lat += cos(aVel.x) * aVel.y * dt;
    lon += sin(aVel.x) * aVel.y * dt / max(0.02, cos(lat));
    float w = 1.0 - smoothstep(0.0, ${BLEND_S.toFixed(1)}, uNow - aBlend.z);
    lon += aBlend.x * w; lat += aBlend.y * w;
  }
  float h = max(0.0, aPos.z) * uAltK;
  vec3 p = geo(lon, lat, h);

  /* Tangent basis on the ground track. */
  float e = 0.00002 + uDist * 0.001;
  vec3 f = normalize(geoRel(wrapPi(lon - uCenter.x) + sin(aVel.x) * e / max(0.02, cos(lat)), lat + cos(aVel.x) * e, h) - p);
  vec3 up = normalize(mix(p + vec3(0.0, 0.0, 1.0), vec3(0.0, 0.0, 1.0), uMorph));
  vec3 r = cross(f, up);

  vec4 mv = viewMatrix * vec4(p, 1.0);
  float px = uSizePx * mix(aLook.w, 1.0, uLod * 0.7) * (ground ? 0.66 : 1.0);
  if (hov) px *= 1.25;
  if (sel) px = max(px * 1.35, 30.0);
  float s = px * uPx * -mv.z;
  vec3 q = p + (r * position.x + f * position.y) * s;
  gl_Position = projectionMatrix * viewMatrix * vec4(q, 1.0);

  float icon = (uLod > 0.5 && !sel) ? ${ICON_DART.toFixed(1)} : aLook.x;
  vec2 cell = vec2(mod(icon, ${ATLAS.toFixed(1)}), ${(ATLAS - 1).toFixed(1)} - floor(icon / ${ATLAS.toFixed(1)}));
  vUv = (cell + position.xy * 0.5 + 0.5) / ${ATLAS.toFixed(1)};

  vec3 col = uCatCol[int(cat + 0.5)];
  if (uByAlt > 0.5) {
    float a = clamp(aPos.z / ${(45000 * FT_R).toExponential(6)}, 0.0, 0.999) * 5.0;
    int i = int(a);
    col = aPos.z < 0.0 ? vec3(0.55, 0.62, 0.70) : mix(uAltCol[i], uAltCol[i + 1], fract(a));
  }
  if (ground) col *= 0.62;
  if (sos) col = mix(vec3(1.0, 0.16, 0.20), vec3(1.0), 0.35 + 0.35 * sin(uTime * 7.0));
  if (sel) col = vec3(1.0, 0.72, 0.36);
  vCol = col;
  /* Older fixes fade, so stale data looks stale. */
  float fresh = mix(1.0, 0.34, smoothstep(90.0, 480.0, age));
  float vis = facing(p);
  vAlpha = vis * (sel ? 1.0 : fresh * mix(1.0, 0.42, uDim));
  vHot = sel || hov ? 1.0 : 0.0;
  if (vis < 0.01) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}`;

const FS = /* glsl */ `
precision highp float;
uniform sampler2D uAtlas; uniform float uLod; uniform float uNear;
in vec2 vUv; in vec3 vCol; in float vAlpha; in float vHot; out vec4 outColor;
void main() {
  vec4 t = texture(uAtlas, vUv);
  float body = smoothstep(0.32, 0.62, t.r);
  float halo = t.g * (1.0 - body);
  vec3 core = mix(vCol, vec3(1.0), mix(0.30, 0.18, uLod));
  /* Over daylight imagery the halo turns into a dark outline so the shape stays legible. */
  float outline = halo * uNear * 0.75;
  vec3 glow = vCol * halo * mix(mix(0.30, 0.62, uLod), 0.0, uNear) + vCol * halo * vHot * 0.8;
  float a = (body + outline * (1.0 - body)) * vAlpha;
  outColor = vec4((core * body + glow) * vAlpha, a);
}`;

export class AircraftLayer {
  readonly mesh: Mesh<InstancedBufferGeometry, ShaderMaterial>;
  private cap = 16384;
  private free: number[] = [];
  private high = 0;
  private bySlot: (Plane | null)[] = [];
  private pos!: InstancedBufferAttribute;
  private vel!: InstancedBufferAttribute;
  private blend!: InstancedBufferAttribute;
  private look!: InstancedBufferAttribute;
  /** Unix ms that `uNow == 0` refers to. Kept close to the data so 32-bit floats resolve milliseconds. */
  epoch = Date.now();

  constructor() {
    const g = new InstancedBufferGeometry();
    g.setAttribute("position", new BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    this.mesh = new Mesh(
      g,
      new ShaderMaterial({
        glslVersion: GLSL3, depthTest: false, depthWrite: false, transparent: true, side: 2,
        blending: CustomBlending, blendSrc: OneFactor, blendDst: OneMinusSrcAlphaFactor,
        uniforms: {
          ...shared, uAtlas: { value: makeAtlas() }, uCat: { value: [1, 1, 1, 1, 1, 1] }, uCatCol: { value: categoryColors }, uAltCol: { value: altitudeColors }, uByAlt: { value: 0 }, uGround: { value: 1 },
          uSizePx: { value: 8 }, uLod: { value: 1 }, uNear: { value: 0 }, uCoast: { value: MAX_COAST_S }, uSel: { value: -1 }, uHover: { value: -1 }, uDim: { value: 0 },
        },
        vertexShader: VS, fragmentShader: FS,
      }),
    );
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 30;
    this.allocate(this.cap);
  }

  get uniforms() { return this.mesh.material.uniforms; }

  private allocate(cap: number) {
    const g = this.mesh.geometry;
    const make = (name: string, old?: InstancedBufferAttribute) => {
      const a = new InstancedBufferAttribute(new Float32Array(cap * 4), 4);
      a.setUsage(DynamicDrawUsage);
      if (old) (a.array as Float32Array).set(old.array as Float32Array);
      g.setAttribute(name, a);
      return a;
    };
    this.pos = make("aPos", this.pos);
    this.vel = make("aVel", this.vel);
    this.blend = make("aBlend", this.blend);
    this.look = make("aLook", this.look);
    this.cap = cap;
  }

  clear(epoch: number) {
    for (const p of this.bySlot) if (p) p.slot = -1;
    this.bySlot = [];
    this.free = [];
    this.high = 0;
    this.epoch = epoch;
    this.mesh.geometry.instanceCount = 0;
  }

  remove(p: Plane) {
    if (p.slot < 0) return;
    this.look.setXYZW(p.slot, 0, 5, 0, 0);
    this.pos.setXYZW(p.slot, 0, -2, 0, -1e6);
    this.bySlot[p.slot] = null;
    this.free.push(p.slot);
    p.slot = -1;
  }

  /** Write one aircraft. `was` is where it was being drawn, so a new fix glides in instead of jumping. */
  write(p: Plane, was: Shown | null, now: number) {
    if (p.slot < 0) {
      p.slot = this.free.pop() ?? this.high++;
      if (p.slot >= this.cap) this.allocate(this.cap * 2);
      this.bySlot[p.slot] = p;
    }
    const i = p.slot, t = (ms: number) => (ms - this.epoch) / 1000;
    this.pos.setXYZW(i, p.lon * DEG, p.lat * DEG, p.alt === null ? -1 : Math.max(0, p.alt) * FT_R, t(p.fix));
    const moving = p.track !== null && p.gs !== null;
    this.vel.setXYZW(i, (p.track ?? 0) * DEG, moving ? p.gs! * KT_RADS : 0, 0, p.icao % 16777216);
    this.look.setXYZW(i, p.icon, p.category, p.flags, SIZE[p.icon] ?? 1);
    if (p.next) this.blend.setXYZW(i, wrapPi((p.next.lon - p.lon) * DEG), (p.next.lat - p.lat) * DEG, t(p.next.fix), 1);
    else {
      let dLon = 0, dLat = 0;
      if (was) {
        const to = this.shown(p, now, false);
        dLon = wrapPi(was.lon - to.lon);
        dLat = was.lat - to.lat;
        if (Math.abs(dLon) * Math.cos(to.lat) > 0.02 || Math.abs(dLat) > 0.02) dLon = dLat = 0;
      }
      this.blend.setXYZW(i, dLon, dLat, t(now), 0);
    }
  }

  commit() {
    this.mesh.geometry.instanceCount = this.high;
    for (const a of [this.pos, this.vel, this.blend, this.look]) { a.clearUpdateRanges(); a.addUpdateRange(0, this.high * 4); a.needsUpdate = true; }
  }

  /** Where an aircraft is drawn at `now`. Must match the vertex shader. Radians. */
  shown(p: Plane, now: number, blended = true): Shown {
    const age = (now - p.fix) / 1000, coast = this.uniforms.uCoast.value as number;
    let lon = p.lon * DEG, lat = p.lat * DEG, alt = p.alt;
    if (p.next) {
      const t = Math.max(0, Math.min(1, (now - p.fix) / Math.max(1, p.next.fix - p.fix)));
      lon += wrapPi(p.next.lon * DEG - lon) * t;
      lat += (p.next.lat * DEG - lat) * t;
      if (alt !== null && p.next.alt !== null) alt += (p.next.alt - alt) * t;
      return { lon: wrapPi(lon), lat, h: Math.max(0, p.alt ?? 0) * FT_R * shared.uAltK.value, altFt: alt, age: 0, coasting: false };
    }
    if (p.track !== null && p.gs !== null) {
      const dt = Math.max(-5, Math.min(coast, age));
      const trk = p.track * DEG, v = p.gs * KT_RADS;
      lat += Math.cos(trk) * v * dt;
      lon += (Math.sin(trk) * v * dt) / Math.max(0.02, Math.cos(lat));
    }
    if (blended && p.slot >= 0) {
      const b = this.blend.array as Float32Array, i = p.slot * 4;
      const u = Math.max(0, Math.min(1, ((now - this.epoch) / 1000 - b[i + 2]) / BLEND_S));
      const w = 1 - u * u * (3 - 2 * u);
      lon += b[i] * w;
      lat += b[i + 1] * w;
    }
    return { lon: wrapPi(lon), lat, h: Math.max(0, p.alt ?? 0) * FT_R * shared.uAltK.value, altFt: alt, age, coasting: age > coast };
  }

  isVisible(p: Plane): boolean {
    return (this.uniforms.uCat.value as number[])[p.category] > 0.5 && !(p.flags & FLAG_GROUND && this.uniforms.uGround.value < 0.5);
  }
  isEmergency = (p: Plane) => (p.flags & FLAG_EMERGENCY) !== 0;
}
