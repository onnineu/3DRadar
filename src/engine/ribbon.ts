import { AdditiveBlending, BufferAttribute, DynamicDrawUsage, GLSL3, InstancedBufferAttribute, InstancedBufferGeometry, LineSegments, BufferGeometry, Mesh, NormalBlending, ShaderMaterial, type Color } from "three";
import { DEG, interpolate, wrapPi } from "../../shared/geo.ts";
import { GEO, shared } from "./glsl.ts";
import { categoryColors } from "./palette.ts";

const SEG = 32;

/** Screen-space widening of a curve given its previous and next points. */
const WIDEN = /* glsl */ `
vec4 widen(vec3 a, vec3 p, vec3 b, float side, float px) {
  mat4 m = projectionMatrix * viewMatrix;
  vec4 ca = m * vec4(a, 1.0), cp = m * vec4(p, 1.0), cb = m * vec4(b, 1.0);
  if (cp.w <= 0.0) return vec4(2.0, 2.0, 2.0, 1.0);
  vec2 d = cb.xy / max(cb.w, 1e-6) - ca.xy / max(ca.w, 1e-6);
  d *= uView;
  float l = length(d);
  vec2 n = l > 1e-5 ? vec2(-d.y, d.x) / l : vec2(0.0);
  cp.xy += n * side * px * 2.0 / uView * cp.w;
  return cp;
}`;

const CURVE = /* glsl */ `
vec3 onUnit(vec2 ll) { float c = cos(ll.y); return vec3(c * cos(ll.x), c * sin(ll.x), sin(ll.y)); }
/* Great circle from A to B. The longitude is kept continuous with A so flat-map lines do not wrap. */
vec3 along(vec3 ua, vec3 ub, float w, float lonA, float t, float h) {
  float sw = sin(w);
  vec3 u = sw < 1e-5 ? ua : (sin((1.0 - t) * w) * ua + sin(t * w) * ub) / sw;
  float lat = atan(u.z, length(u.xy));
  float lon = atan(u.y, u.x);
  float dlon = wrapPi(lonA - uCenter.x) + wrapPi(lon - lonA);
  return geoRel(dlon, lat, h);
}`;

export interface Leg { from: [number, number]; to: [number, number]; /** fraction of the whole route at each end */ s0: number; s1: number; km: number; category: number; id: number; flown: boolean }

/**
 * Every visible flight's route as two great-circle legs that meet at the aircraft.
 * Lines climb to cruise height after departure and descend at the far end, like the flight does.
 */
export class RouteLayer {
  readonly mesh: Mesh<InstancedBufferGeometry, ShaderMaterial>;
  private a: InstancedBufferAttribute;
  private b: InstancedBufferAttribute;
  count = 0;
  constructor(private cap = 7000) {
    const g = new InstancedBufferGeometry();
    const v: number[] = [], idx: number[] = [];
    for (let i = 0; i <= SEG; i++) v.push(i / SEG, -1, 0, i / SEG, 1, 0);
    for (let i = 0; i < SEG; i++) idx.push(i * 2, i * 2 + 2, i * 2 + 1, i * 2 + 1, i * 2 + 2, i * 2 + 3);
    g.setAttribute("position", new BufferAttribute(new Float32Array(v), 3));
    g.setIndex(idx);
    this.a = new InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(DynamicDrawUsage);
    this.b = new InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(DynamicDrawUsage);
    g.setAttribute("aEnds", this.a);
    g.setAttribute("aInfo", this.b);
    g.instanceCount = 0;
    this.mesh = new Mesh(
      g,
      new ShaderMaterial({
        glslVersion: GLSL3, depthTest: false, depthWrite: false, transparent: true, blending: AdditiveBlending, side: 2,
        uniforms: { ...shared, uCatCol: { value: categoryColors }, uCat: { value: [1, 1, 1, 1, 1, 1] }, uAlpha: { value: 0.3 }, uWidth: { value: 1.6 }, uFlow: { value: 1 } },
        vertexShader: /* glsl */ `
${GEO}
${WIDEN}
${CURVE}
uniform vec3 uCatCol[6]; uniform float uCat[6]; uniform float uWidth;
in vec4 aEnds; /* lon/lat A, lon/lat B */
in vec4 aInfo; /* s0, s1, km, category + flown*8 + seed fraction */
out float vSide; out float vS; out vec3 vCol; out float vVis; out float vKm; out float vFlown; out float vSeed;
float profile(float s, float km) {
  float climb = clamp(260.0 / km, 0.02, 0.4);
  return smoothstep(0.0, climb, s) * (1.0 - smoothstep(1.0 - climb, 1.0, s));
}
void main() {
  float info = floor(aInfo.w);
  int cat = int(mod(info, 8.0) + 0.5);
  if (uCat[cat] < 0.5) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec3 ua = onUnit(aEnds.xy), ub = onUnit(aEnds.zw);
  float w = 2.0 * asin(min(1.0, length(ub - ua) * 0.5));
  float t = position.x, e = 1.0 / ${SEG.toFixed(1)};
  float cruise = 0.00172 * uAltK;
  /* The direction comes from the next point, or at the far end from the one before. */
  float t1 = t > 1.0 - 0.5 * e ? t - e : t + e;
  vec3 p = along(ua, ub, w, aEnds.x, t, cruise * profile(mix(aInfo.x, aInfo.y, t), aInfo.z));
  vec3 q1 = along(ua, ub, w, aEnds.x, t1, cruise * profile(mix(aInfo.x, aInfo.y, t1), aInfo.z));
  gl_Position = t1 > t ? widen(p, p, q1, position.y, uWidth + 1.0) : widen(q1, p, p, position.y, uWidth + 1.0);
  vSide = position.y; vS = mix(aInfo.x, aInfo.y, t); vKm = aInfo.z;
  vCol = uCatCol[cat];
  vFlown = step(8.0, info);
  vSeed = fract(aInfo.w);
  vVis = facing(p);
}`,
        fragmentShader: /* glsl */ `
precision highp float;
uniform float uAlpha; uniform float uTime; uniform float uFlow; uniform float uWidth;
in float vSide; in float vS; in vec3 vCol; in float vVis; in float vKm; in float vFlown; in float vSeed; out vec4 outColor;
void main() {
  float d = abs(vSide) * (uWidth + 1.0);
  float line = exp(-d * d / (uWidth * uWidth * 0.32));
  /* A short comet runs the route from origin to destination. */
  float head = fract(uTime * (260.0 / max(vKm, 400.0)) + vSeed);
  float back = head - vS;
  float len = clamp(420.0 / vKm, 0.04, 0.3);
  float comet = back > 0.0 && back < len ? pow(1.0 - back / len, 2.5) : 0.0;
  float a = uAlpha * mix(0.55, 1.0, vFlown) + comet * uFlow * min(1.0, uAlpha * 3.2);
  outColor = vec4(mix(vCol, vec3(1.0), comet * 0.45) * a * line * vVis, 1.0);
}`,
      }),
    );
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 20;
  }
  get uniforms() { return this.mesh.material.uniforms; }
  begin() { this.count = 0; }
  add(l: Leg) {
    if (this.count >= this.cap) return;
    const i = this.count++;
    this.a.setXYZW(i, l.from[0] * DEG, l.from[1] * DEG, l.to[0] * DEG, l.to[1] * DEG);
    this.b.setXYZW(i, l.s0, l.s1, l.km, l.category + (l.flown ? 8 : 0) + ((l.id * 0.61803) % 1) * 0.98);
  }
  end() {
    this.mesh.geometry.instanceCount = this.count;
    for (const x of [this.a, this.b]) { x.clearUpdateRanges(); x.addUpdateRange(0, this.count * 4); x.needsUpdate = true; }
  }
}

export interface PathPoint { lon: number; lat: number; /** ft */ alt: number }

/** A single styled polyline, used for the selected flight, runways and similar. Points in degrees. */
export class PathLine {
  readonly mesh: Mesh<InstancedBufferGeometry, ShaderMaterial>;
  private cap = 0;
  constructor(opt: { color: Color; width: number; dashed?: boolean; flow?: boolean; order?: number; additive?: boolean; alpha?: number }) {
    const g = new InstancedBufferGeometry();
    g.setAttribute("position", new BufferAttribute(new Float32Array([0, -1, 0, 1, -1, 0, 1, 1, 0, 0, 1, 0]), 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    g.instanceCount = 0;
    this.mesh = new Mesh(
      g,
      new ShaderMaterial({
        glslVersion: GLSL3, depthTest: false, depthWrite: false, transparent: true, side: 2, blending: opt.additive === false ? NormalBlending : AdditiveBlending,
        uniforms: { ...shared, uColor: { value: opt.color }, uWidth: { value: opt.width }, uDash: { value: opt.dashed ? 1 : 0 }, uFlow: { value: opt.flow ? 1 : 0 }, uAlpha: { value: opt.alpha ?? 1 }, uSolid: { value: opt.additive === false ? 1 : 0 } },
        vertexShader: /* glsl */ `
${GEO}
${WIDEN}
uniform float uWidth;
in vec4 aA; in vec4 aB; /* lon, lat, altitude R, distance km */
in vec2 aSpan; /* lon of A relative to the line start is encoded by continuity: B.lon - A.lon, break flag */
out float vSide; out float vKm; out float vVis;
void main() {
  float da = wrapPi(aA.x - uCenter.x), db = da + aSpan.x;
  vec3 a = geoRel(da, aA.y, max(0.0, aA.z) * uAltK), b = geoRel(db, aB.y, max(0.0, aB.z) * uAltK);
  vec3 p = position.x < 0.5 ? a : b;
  vec3 dir = b - a;
  gl_Position = aSpan.y > 0.5 ? vec4(2.0, 2.0, 2.0, 1.0) : widen(p - dir, p, p + dir, position.y, uWidth * 2.2);
  vSide = position.y; vKm = mix(aA.w, aB.w, position.x);
  vVis = facing(p);
}`,
        fragmentShader: /* glsl */ `
precision highp float;
uniform vec3 uColor; uniform float uWidth; uniform float uDash; uniform float uFlow; uniform float uAlpha; uniform float uTime; uniform float uDist; uniform float uSolid;
in float vSide; in float vKm; in float vVis; out vec4 outColor;
void main() {
  float d = abs(vSide) * 2.2;
  float core = 1.0 - smoothstep(0.38, 0.62, d), halo = exp(-d * d * 1.3) * 0.38 * (1.0 - uSolid);
  float scale = max(3.0, uDist * 170.0);
  float dash = uDash > 0.5 ? smoothstep(0.42, 0.48, abs(fract(vKm / scale - uTime * 0.35) - 0.5) * 2.0 * 0.98) : 1.0;
  float pulse = uFlow > 0.5 ? pow(fract(vKm / (scale * 9.0) - uTime * 0.28), 6.0) : 0.0;
  float a = (core * mix(0.18, 1.0, dash) + halo) * uAlpha * vVis;
  vec3 c = mix(uColor, vec3(1.0), pulse * 0.8) * (1.0 + pulse);
  outColor = uSolid > 0.5 ? vec4(c, a) : vec4(c * a, 1.0);
}`,
      }),
    );
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = opt.order ?? 24;
  }
  get uniforms() { return this.mesh.material.uniforms; }

  /** Replace the geometry with one or more polylines. */
  set(lines: PathPoint[][]) {
    const total = lines.reduce((n, l) => n + Math.max(0, l.length - 1), 0);
    const g = this.mesh.geometry;
    if (total > this.cap) {
      this.cap = Math.max(64, Math.ceil(total * 1.5));
      g.setAttribute("aA", new InstancedBufferAttribute(new Float32Array(this.cap * 4), 4).setUsage(DynamicDrawUsage));
      g.setAttribute("aB", new InstancedBufferAttribute(new Float32Array(this.cap * 4), 4).setUsage(DynamicDrawUsage));
      g.setAttribute("aSpan", new InstancedBufferAttribute(new Float32Array(this.cap * 2), 2).setUsage(DynamicDrawUsage));
    }
    let k = 0;
    if (total) {
      const A = g.getAttribute("aA") as InstancedBufferAttribute, B = g.getAttribute("aB") as InstancedBufferAttribute, S = g.getAttribute("aSpan") as InstancedBufferAttribute;
      const R = 0.0003048 / 6371.0088;
      for (const l of lines) {
        let km = 0;
        for (let i = 0; i + 1 < l.length; i++) {
          const p = l[i], q = l[i + 1];
          const dx = wrapPi((q.lon - p.lon) * DEG), dy = (q.lat - p.lat) * DEG;
          const step = Math.hypot(dx * Math.cos(p.lat * DEG), dy) * 6371;
          A.setXYZW(k, p.lon * DEG, p.lat * DEG, p.alt * R, km);
          B.setXYZW(k, q.lon * DEG, q.lat * DEG, q.alt * R, km + step);
          S.setXY(k, dx, 0);
          km += step;
          k++;
        }
      }
      A.needsUpdate = B.needsUpdate = S.needsUpdate = true;
    }
    g.instanceCount = k;
    this.mesh.visible = k > 0;
  }
}

/** Sample a great circle densely enough to look curved at any zoom. */
export function greatCircle(a: { lat: number; lon: number }, b: { lat: number; lon: number }, n: number, alt: (t: number) => number): PathPoint[] {
  return Array.from({ length: n + 1 }, (_, i) => {
    const t = i / n;
    const [lat, lon] = interpolate(a.lat, a.lon, b.lat, b.lon, t);
    return { lat, lon, alt: alt(t) };
  });
}

/** Hairline geography: coastlines, borders, airspace. Input is flat [lon, lat, ...] degrees per line. */
export function hairlines(lines: number[][], color: Color, alpha: number, order: number): LineSegments<BufferGeometry, ShaderMaterial> {
  const pts: number[] = [];
  for (const l of lines)
    for (let i = 0; i + 3 < l.length; i += 2) {
      const lon = l[i], lat = l[i + 1], dLon = wrapPi((l[i + 2] - lon) * DEG) / DEG, dLat = l[i + 3] - lat;
      const n = Math.max(1, Math.ceil(Math.max(Math.abs(dLon), Math.abs(dLat)) / 2));
      for (let k = 0; k < n; k++) {
        // Third component keeps both ends of a segment on the same side of the antimeridian.
        const a = k / n, b = (k + 1) / n;
        pts.push((lon + dLon * a) * DEG, (lat + dLat * a) * DEG, 0, (lon + dLon * a) * DEG, (lat + dLat * b) * DEG, (dLon * (b - a)) * DEG);
      }
    }
  const g = new BufferGeometry();
  g.setAttribute("position", new BufferAttribute(new Float32Array(pts), 3));
  const m = new LineSegments(
    g,
    new ShaderMaterial({
      glslVersion: GLSL3, depthTest: false, depthWrite: false, transparent: true, blending: AdditiveBlending,
      uniforms: { ...shared, uColor: { value: color }, uAlpha: { value: alpha } },
      vertexShader: /* glsl */ `
${GEO}
out float vA;
void main() {
  float dlon = wrapPi(position.x - uCenter.x) + position.z;
  vec3 p = geoRel(dlon, position.y, 0.0);
  vA = facing(p);
  if (uMorph > 0.5 && abs(position.y) > 1.4844) vA = 0.0;
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}`,
      fragmentShader: /* glsl */ `
precision highp float;
uniform vec3 uColor; uniform float uAlpha; in float vA; out vec4 outColor;
void main() { outColor = vec4(uColor * uAlpha * vA, 1.0); }`,
    }),
  );
  m.frustumCulled = false;
  m.renderOrder = order;
  return m;
}
