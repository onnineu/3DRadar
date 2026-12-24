import {
  AdditiveBlending, BackSide, BufferAttribute, BufferGeometry, GLSL3, LinearFilter, LinearMipmapLinearFilter, Mesh, NoBlending, NormalBlending, Points,
  RepeatWrapping, ShaderMaterial, SphereGeometry, Texture, TextureLoader, type IUniform,
} from "three";
import { file } from "../net/edition.ts";
import { picture } from "../net/images.ts";
import { GEO, shared } from "./glsl.ts";

const loader = new TextureLoader();

export function loadTexture(url: string, done?: () => void): Texture {
  const t = new Texture();
  const fail = (e: unknown) => console.warn("texture unavailable", url, e);
  picture(url).then((src) => loader.load(src, (x) => { t.image = x.image; t.needsUpdate = true; done?.(); }, undefined, fail), fail);
  t.wrapS = RepeatWrapping;
  t.minFilter = LinearMipmapLinearFilter;
  t.magFilter = LinearFilter;
  t.anisotropy = 8;
  return t;
}

/** Surface look shared by the base globe and the streamed imagery, so tiles blend in without a seam. */
export const SURFACE = /* glsl */ `
uniform sampler2D uNight; uniform sampler2D uSurface; uniform float uExposure;

/* detail is 1 for streamed imagery, whose own coastlines are sharper than the water mask. */
vec3 shade(vec3 day, vec2 uv, vec3 up, vec3 pos, float relief, float detail) {
  vec3 surf = texture(uSurface, uv).rgb;
  float water = 1.0 - smoothstep(0.16, 0.42, surf.g);
  float close = 1.0 - smoothstep(0.02, 0.5, uDist);

  /* Relief from the elevation map: slope towards the sun. */
  vec2 px = vec2(1.0 / 2048.0, 1.0 / 1024.0);
  float hx = texture(uSurface, uv + vec2(px.x, 0.0)).r - texture(uSurface, uv - vec2(px.x, 0.0)).r;
  float hy = texture(uSurface, uv + vec2(0.0, px.y)).r - texture(uSurface, uv - vec2(0.0, px.y)).r;
  float slope = (hy - hx) * 2.6 * relief;

  float sun = dot(up, uSun);
  float lit = mix(1.0, smoothstep(-0.10, 0.22, sun), uDayNight);
  float lum = dot(day, vec3(0.299, 0.587, 0.114));

  /* Grade towards deep navy oceans and slightly cool, contrasty land. */
  vec3 land = mix(vec3(lum), day, 0.86);
  land = pow(land, vec3(1.12)) * vec3(0.94, 1.0, 1.06) * (1.0 + slope);
  vec3 sea = mix(vec3(0.010, 0.040, 0.098), vec3(0.035, 0.150, 0.290), smoothstep(0.03, 0.42, lum + day.b * 0.35));
  vec3 graded = mix(land, sea, water * mix(0.92, mix(0.85, 0.12, detail), close));

  vec3 dayCol = graded * (0.80 + 0.34 * clamp(mix(0.75, sun, uDayNight), 0.0, 1.0)) * uExposure;

  /* Sun glint on open water. */
  vec3 v = normalize(uCam - pos);
  vec3 hv = normalize(v + uSun);
  dayCol += water * uDayNight * pow(max(dot(up, hv), 0.0), 90.0) * vec3(0.50, 0.62, 0.72) * smoothstep(0.0, 0.3, sun) * 0.55 * (1.0 - uMorph);

  /* Night side: faint moonlit land so continents stay readable, plus city lights. */
  vec3 lights = texture(uNight, uv).rgb;
  float glow = max(0.0, max(lights.r, lights.g) - 0.10);
  vec3 moon = mix(land * vec3(0.19, 0.27, 0.42), sea * vec3(0.42, 0.55, 0.78), water * 0.95) * (0.85 + slope * 0.8);
  moon *= 1.0 + mix(0.9, 1.9, detail) * close;
  vec3 nightCol = moon + vec3(1.0, 0.76, 0.46) * pow(glow * 1.7, 1.25) * 1.9 * (1.0 - 0.94 * close);
  vec3 col = mix(nightCol, dayCol, lit);

  /* Thin warm band along the terminator. */
  float dusk = exp(-pow((sun - 0.02) / 0.09, 2.0)) * uDayNight;
  col += vec3(0.20, 0.085, 0.030) * dusk * (0.35 + lum) * 0.55;

  /* Looking through more air near the limb. */
  float rim = 1.0 - max(dot(up, v), 0.0);
  float air = mix(pow(rim, 2.6) * 0.95 + 0.045, 0.02, uMorph);
  air *= mix(0.42, 1.0, smoothstep(0.02, 0.9, uDist));
  vec3 airCol = mix(vec3(0.030, 0.105, 0.260), vec3(0.200, 0.520, 0.980), lit);
  return mix(col, airCol, clamp(air, 0.0, 1.0) * 0.82) + airCol * pow(rim, 5.0) * 0.34 * (1.0 - uMorph);
}
`;

export interface SurfaceUniforms extends Record<string, IUniform> { uNight: IUniform; uSurface: IUniform; uExposure: IUniform }

/** Longitude/latitude grid expressed relative to the view centre, so the flat map never has a seam. */
function relativeGrid(nx: number, ny: number): BufferGeometry {
  const g = new BufferGeometry();
  const pos = new Float32Array((nx + 1) * (ny + 1) * 3);
  const idx = new Uint32Array(nx * ny * 6);
  let k = 0;
  for (let j = 0; j <= ny; j++)
    for (let i = 0; i <= nx; i++) {
      pos[k++] = (i / nx - 0.5) * 2 * Math.PI;
      pos[k++] = (j / ny - 0.5) * Math.PI;
      pos[k++] = 0;
    }
  k = 0;
  for (let j = 0; j < ny; j++)
    for (let i = 0; i < nx; i++) {
      const a = j * (nx + 1) + i, b = a + 1, c = a + nx + 1, d = c + 1;
      idx.set([a, b, d, a, d, c], k);
      k += 6;
    }
  g.setAttribute("position", new BufferAttribute(pos, 3));
  g.setIndex(new BufferAttribute(idx, 1));
  return g;
}

const GRID_VS = /* glsl */ `
${GEO}
uniform float uHeight;
out vec2 vLL; out vec3 vUp; out vec3 vPos;
void main() {
  float dlon = position.x, lat = position.y;
  vec3 p = geoRel(dlon, lat, uHeight);
  vLL = vec2(dlon, lat);
  vUp = geoUp(dlon, lat - uCenter.y, cos(lat));
  vPos = p;
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}`;

export class Earth {
  readonly surface: SurfaceUniforms;
  readonly mesh: Mesh;
  readonly clouds: Mesh;
  readonly atmosphere: Mesh;
  readonly stars: Points;
  private cloudTex: { value: Texture };
  private infrared = { value: 0 };

  constructor(ready: () => void) {
    let left = 3;
    const one = () => { if (--left === 0) ready(); };
    const day = loadTexture(file("textures/earth-day.jpg"), one);
    this.surface = { uNight: { value: loadTexture(file("textures/earth-night.jpg"), one) }, uSurface: { value: loadTexture(file("textures/earth-surface.jpg"), one) }, uExposure: { value: 1 } };
    const grid = relativeGrid(288, 144);

    this.mesh = new Mesh(
      grid,
      new ShaderMaterial({
        // Marked transparent so it is sorted by renderOrder with everything else, after stars and atmosphere.
        glslVersion: GLSL3, depthTest: false, depthWrite: false, transparent: true, blending: NoBlending,
        uniforms: { ...shared, ...this.surface, uDay: { value: day }, uHeight: { value: 0 } },
        vertexShader: GRID_VS,
        fragmentShader: /* glsl */ `
${GEO}
uniform sampler2D uDay;
${SURFACE}
in vec2 vLL; in vec3 vUp; in vec3 vPos; out vec4 outColor;
void main() {
  if (uMorph > 0.5 && abs(vLL.y) > 1.4844) discard;
  vec2 uv = vec2((vLL.x + uCenter.x) / (2.0 * PI) + 0.5, vLL.y / PI + 0.5);
  outColor = vec4(shade(texture(uDay, uv).rgb, uv, normalize(vUp), vPos, 1.0, 0.0), 1.0);
}`,
      }),
    );

    this.cloudTex = { value: loadTexture(file("textures/clouds-static.jpg")) };
    this.clouds = new Mesh(
      grid,
      new ShaderMaterial({
        glslVersion: GLSL3, depthTest: false, depthWrite: false, transparent: true, blending: NormalBlending,
        uniforms: { ...shared, uClouds: this.cloudTex, uHeight: { value: 0.0035 }, uAlpha: { value: 1 }, uInfrared: this.infrared },
        vertexShader: GRID_VS,
        fragmentShader: /* glsl */ `
${GEO}
uniform sampler2D uClouds; uniform float uAlpha, uInfrared;
in vec2 vLL; in vec3 vUp; in vec3 vPos; out vec4 outColor;
void main() {
  if (uMorph > 0.5 && abs(vLL.y) > 1.4844) discard;
  vec2 uv = vec2((vLL.x + uCenter.x) / (2.0 * PI) + 0.5, vLL.y / PI + 0.5);
  float c = texture(uClouds, uv).r;
  float shadowed = texture(uClouds, uv + vec2(0.0012, 0.0012)).r;
  float sun = dot(normalize(vUp), uSun);
  float lit = mix(1.0, smoothstep(-0.12, 0.30, sun), uDayNight);
  float a = smoothstep(0.10, 0.85, c);
  if (uInfrared > 0.5) {
    // The live mosaic is infrared: cold ground is as bright as cloud. Keep only what stands out from its
    // surroundings, and nothing past the edge of what the geostationary satellites see.
    float w = 0.012;
    float mean = 0.25 * (textureLod(uClouds, uv + vec2(w, w), 6.0).r + textureLod(uClouds, uv + vec2(-w, w), 6.0).r + textureLod(uClouds, uv + vec2(w, -w), 6.0).r + textureLod(uClouds, uv - vec2(w), 6.0).r);
    a = smoothstep(0.12, 0.62, c - 0.78 * mean) * smoothstep(0.35, 0.80, c) * (1.0 - smoothstep(1.047, 1.257, abs(vLL.y)));
  }
  vec3 col = mix(vec3(0.10, 0.16, 0.27), vec3(0.80, 0.88, 0.97), lit) * (1.0 - 0.35 * max(0.0, shadowed - c));
  col += vec3(0.32, 0.12, 0.03) * exp(-pow((sun - 0.04) / 0.10, 2.0)) * uDayNight;
  vec3 v = normalize(uCam - vPos);
  float rim = mix(smoothstep(0.02, 0.35, dot(normalize(vUp), v)), 1.0, uMorph);
  float fade = smoothstep(0.05, 0.45, uDist);
  outColor = vec4(col, a * mix(0.30, 0.62, lit) * rim * fade * uAlpha);
}`,
      }),
    );

    this.atmosphere = new Mesh(
      new SphereGeometry(1.5, 96, 48),
      new ShaderMaterial({
        glslVersion: GLSL3, depthTest: false, depthWrite: false, transparent: true, blending: AdditiveBlending, side: BackSide,
        uniforms: { ...shared },
        vertexShader: /* glsl */ `
${GEO}
out vec3 vP;
void main() { vP = position - vec3(0.0, 0.0, 1.0); gl_Position = projectionMatrix * viewMatrix * vec4(vP, 1.0); }`,
        fragmentShader: /* glsl */ `
${GEO}
in vec3 vP; out vec4 outColor;
void main() {
  vec3 c = uCam + vec3(0.0, 0.0, 1.0);
  vec3 d = normalize(vP - uCam);
  float t = max(0.0, -dot(c, d));
  vec3 q = c + d * t;
  float h = length(q) - 1.0;
  float thin = mix(0.0022, 0.014, smoothstep(0.01, 0.7, uDist));
  float wide = mix(0.0080, 0.085, smoothstep(0.01, 0.7, uDist));
  float x = max(h, 0.0);
  float s = dot(normalize(q), uSun);
  float lit = mix(0.85, smoothstep(-0.45, 0.45, s), uDayNight);
  vec3 blue = mix(vec3(0.05, 0.16, 0.42), vec3(0.24, 0.60, 1.0), lit);
  vec3 dusk = vec3(0.95, 0.42, 0.16) * exp(-pow((s + 0.04) / 0.14, 2.0)) * uDayNight;
  vec3 col = (blue + dusk * 0.6) * exp(-x / thin) * mix(0.20, 0.62, lit) + blue * vec3(0.62, 0.80, 1.0) * exp(-x / wide) * mix(0.13, 0.40, lit);
  col = 1.0 - exp(-col * 1.25);
  outColor = vec4(col * (1.0 - uMorph) * step(-0.02, h), 1.0);
}`,
      }),
    );
    this.stars = makeStars();
    for (const o of [this.mesh, this.clouds, this.atmosphere, this.stars]) o.frustumCulled = false;
    this.stars.renderOrder = 0;
    this.atmosphere.renderOrder = 1;
    this.mesh.renderOrder = 2;
    this.clouds.renderOrder = 8;
  }

  setClouds(url: string, onLoad: () => void, onError: () => void) {
    picture(url).then((src) => loader.load(src, (t) => {
      t.wrapS = RepeatWrapping;
      t.minFilter = LinearMipmapLinearFilter;
      t.anisotropy = 4;
      this.cloudTex.value.dispose();
      this.cloudTex.value = t;
      this.infrared.value = 1;
      onLoad();
    }, undefined, onError), onError);
  }
}

/** Decorative star field. Denser along a tilted band to suggest the Milky Way. */
function makeStars(): Points {
  const n = 5200;
  const pos = new Float32Array(n * 3), look = new Float32Array(n * 2);
  let seed = 1337;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < n; i++) {
    const band = i < n * 0.45;
    const a = rnd() * 2 * Math.PI;
    let z = band ? (rnd() + rnd() + rnd() - 1.5) * 0.22 : rnd() * 2 - 1;
    z = Math.max(-1, Math.min(1, z));
    const r = Math.sqrt(1 - z * z);
    const x = r * Math.cos(a), y = r * Math.sin(a);
    const tilt = 1.05;
    pos.set([x, y * Math.cos(tilt) - z * Math.sin(tilt), y * Math.sin(tilt) + z * Math.cos(tilt)], i * 3);
    const mag = Math.pow(rnd(), band ? 7 : 4.5);
    look.set([0.7 + mag * 1.9, rnd()], i * 2);
  }
  const g = new BufferGeometry();
  g.setAttribute("position", new BufferAttribute(pos, 3));
  g.setAttribute("aLook", new BufferAttribute(look, 2));
  return new Points(
    g,
    new ShaderMaterial({
      glslVersion: GLSL3, depthTest: false, depthWrite: false, transparent: true, blending: AdditiveBlending,
      uniforms: { ...shared, uDpr: { value: 1 } },
      vertexShader: /* glsl */ `
${GEO}
uniform mat3 uRot; uniform float uDpr;
in vec2 aLook; out vec4 vC;
void main() {
  gl_Position = projectionMatrix * viewMatrix * vec4(uCam + uRot * position * 20.0, 1.0);
  gl_PointSize = aLook.x * uDpr * 1.25;
  float b = 0.20 + 0.42 * (aLook.x - 0.7);
  vC = vec4(mix(vec3(1.0, 0.86, 0.70), vec3(0.66, 0.82, 1.0), aLook.y), b * (1.0 - uMorph));
}`,
      fragmentShader: /* glsl */ `
precision highp float;
in vec4 vC; out vec4 outColor;
void main() { float d = length(gl_PointCoord - 0.5) * 2.0; outColor = vec4(vC.rgb * vC.a * (1.0 - smoothstep(0.1, 1.0, d)), 1.0); }`,
    }),
  );
}
