import { BufferAttribute, BufferGeometry, CustomBlending, GLSL3, OneFactor, OneMinusSrcAlphaFactor, Points, ShaderMaterial } from "three";
import { DEG } from "../../shared/geo.ts";
import { GEO, shared } from "./glsl.ts";

export interface PointSpec { lon: number; lat: number; size: number; rank: number; color: [number, number, number] }

/** Ground markers (airports, weather stations). `rank` 0..2 fades in as the camera descends. */
export class PointLayer {
  readonly points: Points<BufferGeometry, ShaderMaterial>;
  constructor(ring: boolean, order: number, dpr: { value: number }) {
    this.points = new Points(
      new BufferGeometry(),
      new ShaderMaterial({
        glslVersion: GLSL3, depthTest: false, depthWrite: false, transparent: true, blending: CustomBlending, blendSrc: OneFactor, blendDst: OneMinusSrcAlphaFactor,
        uniforms: { ...shared, uDpr: dpr, uRing: { value: ring ? 1 : 0 }, uRank: { value: [1, 1, 1] }, uScale: { value: 1 } },
        vertexShader: /* glsl */ `
${GEO}
uniform float uDpr; uniform float uRank[3]; uniform float uScale;
in vec3 aColor; in vec2 aMeta; out vec4 vC; out float vPx;
void main() {
  vec3 p = geo(position.x, position.y, 0.0);
  float a = uRank[int(aMeta.y + 0.5)] * facing(p);
  vPx = aMeta.x * uScale * uDpr;
  vC = vec4(aColor, a);
  gl_PointSize = vPx + 2.0;
  gl_Position = a < 0.01 ? vec4(2.0, 2.0, 2.0, 1.0) : projectionMatrix * viewMatrix * vec4(p, 1.0);
}`,
        fragmentShader: /* glsl */ `
precision highp float;
uniform float uRing; in vec4 vC; in float vPx; out vec4 outColor;
void main() {
  float d = length(gl_PointCoord - 0.5) * (vPx + 2.0), r = vPx * 0.5;
  float disc = 1.0 - smoothstep(r - 1.0, r + 0.5, d);
  float hole = uRing * (1.0 - smoothstep(r * 0.46, r * 0.46 + 1.0, d)) * 0.82;
  float a = disc * (1.0 - hole) * vC.a;
  outColor = vec4(vC.rgb * a, a * 0.9);
}`,
      }),
    );
    this.points.frustumCulled = false;
    this.points.renderOrder = order;
  }
  get uniforms() { return this.points.material.uniforms; }
  set(list: PointSpec[]) {
    const pos = new Float32Array(list.length * 3), col = new Float32Array(list.length * 3), meta = new Float32Array(list.length * 2);
    list.forEach((p, i) => {
      pos.set([p.lon * DEG, p.lat * DEG, 0], i * 3);
      col.set(p.color, i * 3);
      meta.set([p.size, p.rank], i * 2);
    });
    const g = this.points.geometry;
    g.setAttribute("position", new BufferAttribute(pos, 3));
    g.setAttribute("aColor", new BufferAttribute(col, 3));
    g.setAttribute("aMeta", new BufferAttribute(meta, 2));
  }
}
