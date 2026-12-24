import { BufferAttribute, BufferGeometry, ClampToEdgeWrapping, GLSL3, Group, LinearFilter, LinearMipmapLinearFilter, Mesh, NormalBlending, ShaderMaterial, Texture } from "three";
import { wrapPi } from "../../shared/geo.ts";
import { SURFACE, type SurfaceUniforms } from "./earth.ts";
import { picture } from "../net/images.ts";
import { GEO, shared } from "./glsl.ts";
import type { View } from "./view.ts";

const N = 16; // grid cells per tile edge
/** Tiles reach this many cells over their edges, so that no gap opens between a coarse one and a fine one. */
const LAP = 0.008;

interface Tile {
  key: string;
  z: number;
  x: number;
  y: number;
  state: "loading" | "ready" | "failed";
  texture: Texture | null;
  mesh: Mesh<BufferGeometry, ShaderMaterial> | null;
  shownAt: number;
  usedAt: number;
  retryAt: number;
  /** Sharper pictures on top hide all of this one that is on screen. */
  under: boolean;
}

const latOf = (y: number, z: number) => Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z)));

const VS = /* glsl */ `
${GEO}
uniform float uWest; uniform float uSpan; uniform float uRows[${N + 1}]; uniform vec2 uMerc; uniform float uHeight;
out vec2 vT; out vec2 vLL; out vec3 vUp; out vec3 vPos;
void main() {
  int row = int(position.y + 0.5);
  vec2 cell = position.xy + (step(${N - 0.5}, position.xy) - step(position.xy, vec2(0.5))) * ${LAP};
  float dlon = uWest + cell.x / float(${N}) * uSpan;
  float dlat = uRows[row], lat = uCenter.y + dlat, cl = cos(lat);
  float s = sin(dlon * 0.5); s = 2.0 * s * s;
  float d = sin(dlat * 0.5);
  vec3 g = vec3(cl * sin(dlon), sin(dlat) + s * uSC.x * cl, -2.0 * d * d - s * uSC.y * cl);
  vUp = g + vec3(0.0, 0.0, 1.0);
  g += uHeight * vUp;
  if (uMorph > 0.0) g = mix(g, vec3(dlon * uFlatK, (uMerc.x + cell.y / float(${N}) * uMerc.y) * uFlatK, uHeight), uMorph);
  vT = vec2(position.x, float(${N}) - position.y) / float(${N}); /* pictures start at the top */
  vLL = vec2(dlon, lat);
  vPos = g;
  gl_Position = projectionMatrix * viewMatrix * vec4(g, 1.0);
}`;

/** Loads and unpacks a picture away from the main thread where the browser can, so that the globe does not stutter. */
async function load(src: string): Promise<HTMLImageElement | ImageBitmap> {
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.src = await picture(src);
  try {
    await img.decode();
    return await createImageBitmap(img, { premultiplyAlpha: "none", colorSpaceConversion: "none" });
  } catch {
    if (img.complete && img.naturalWidth) return img;
    throw new Error("no picture");
  } finally {
    if (img.src.startsWith("blob:")) URL.revokeObjectURL(img.src);
  }
}

/** Quadtree of Web-Mercator imagery draped on the globe (or the unrolled map). */
export class TileLayer {
  readonly group = new Group();
  enabled = true;
  /** Set when the imagery source cannot be reached, so the UI can say so. */
  failing = false;
  loaded = 0;
  /** The pictures hide everything beneath them on screen. */
  covers = false;
  private polar = false;
  private born = 0;
  private spare: Mesh<BufferGeometry, ShaderMaterial>[] = [];
  private tiles = new Map<string, Tile>();
  private queue: Tile[] = [];
  private active = 0;
  private grid: BufferGeometry;
  private fragment: string;
  private errors = 0;

  constructor(private opt: { url: (z: number, x: number, y: number) => string; minZ: number; maxZ: number; overlay: boolean; surface: SurfaceUniforms; order: number; detail: number; /** Altitude below which pictures are used, and how many to keep in memory. */ from?: number; keep?: number }) {
    this.grid = new BufferGeometry();
    const p: number[] = [], idx: number[] = [];
    for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) p.push(i, j, 0);
    for (let j = 0; j < N; j++)
      for (let i = 0; i < N; i++) {
        const a = j * (N + 1) + i;
        idx.push(a, a + 1, a + N + 2, a, a + N + 2, a + N + 1);
      }
    this.grid.setAttribute("position", new BufferAttribute(new Float32Array(p), 3));
    this.grid.setIndex(idx);
    this.fragment = opt.overlay
      ? /* glsl */ `
${GEO}
uniform sampler2D uTex; uniform float uFade;
in vec2 vT; in vec2 vLL; in vec3 vUp; in vec3 vPos; out vec4 outColor;
void main() {
  if (uMorph > 0.5 && abs(vLL.x) > PI) discard;
  vec4 t = texture(uTex, vT);
  float rim = mix(smoothstep(0.02, 0.3, dot(normalize(vUp), normalize(uCam - vPos))), 1.0, uMorph);
  // Context, not the subject: keep it dark enough that aircraft stay readable on top.
  vec3 c = mix(vec3(dot(t.rgb, vec3(0.3, 0.6, 0.1))), t.rgb, 0.8) * 0.62;
  outColor = vec4(c, t.a * uFade * 0.62 * rim);
}`
      : /* glsl */ `
${GEO}
${SURFACE}
uniform sampler2D uTex; uniform float uFade;
in vec2 vT; in vec2 vLL; in vec3 vUp; in vec3 vPos; out vec4 outColor;
void main() {
  if (uMorph > 0.5 && abs(vLL.x) > PI) discard;
  vec2 uv = vec2((vLL.x + uCenter.x) / (2.0 * PI) + 0.5, vLL.y / PI + 0.5);
  outColor = vec4(shade(texture(uTex, vT).rgb, uv, normalize(vUp), vPos, smoothstep(0.05, 0.6, uDist), 1.0), uFade);
}`;
  }

  /** Forget everything, e.g. when the imagery source changes. */
  clear() {
    for (const t of this.tiles.values()) this.drop(t);
    this.tiles.clear();
    this.queue = [];
    this.failing = false;
    this.errors = 0;
    this.loaded = 0;
  }

  private drop(t: Tile) {
    t.texture?.dispose();
    if (t.mesh) { t.mesh.visible = false; t.mesh.material.uniforms.uTex.value = null; this.spare.push(t.mesh); }
    t.mesh = null;
    t.texture = null;
  }

  update(view: View, now: number) {
    this.group.visible = this.enabled;
    this.covers = this.polar = false;
    this.born = 0;
    if (!this.enabled) return;
    for (const t of this.tiles.values()) if (t.mesh) t.mesh.visible = false;
    const want: Tile[] = [];
    // Base texture is sharp enough from far away; only stream when it would look soft.
    if (this.opt.overlay || view.altitude < (this.opt.from ?? 2.2)) this.covers = this.visit(view, 0, 0, 0, want, now) && !this.polar && Math.abs(view.lat) < 1.48;
    want.sort((a, b) => a.z - b.z);
    this.queue = [];
    for (const t of want) {
      t.usedAt = now;
      if (t.under) continue;
      if (t.state === "ready") this.place(view, t, now);
      else if (t.state === "loading" && !t.texture && t.retryAt === 0) this.queue.push(t);
      else if (t.state === "failed" && now > t.retryAt) { t.state = "loading"; t.retryAt = 0; this.queue.push(t); }
    }
    this.pump();
    if (this.opt.keep) this.trim(now, this.opt.keep);
    else if (this.tiles.size > 420) this.evict(now);
  }

  /** Collects the pictures to draw. True when none of this square is left uncovered on screen. */
  private visit(view: View, z: number, x: number, y: number, want: Tile[], now: number): boolean {
    const n = 2 ** z;
    const west = (x / n) * 2 * Math.PI - Math.PI, span = (2 * Math.PI) / n;
    const north = latOf(y, z), south = latOf(y + 1, z);
    const size = Math.max(span * Math.cos((north + south) / 2), north - south);
    // Distance from the camera to the closest point of the tile.
    const dMid = wrapPi(west + span / 2 - view.lon);
    const nearLon = Math.abs(dMid) <= span / 2 ? view.lon : view.lon + dMid - Math.sign(dMid) * (span / 2);
    const nearLat = Math.max(south, Math.min(north, view.lat));
    const p = view.local(nearLon, nearLat, 0, [0, 0, 0]);
    const c = view.camera.position;
    const away = Math.hypot(p[0] - c.x, p[1] - c.y, p[2] - c.z);
    if (z > 1) {
      if (!this.onScreen(view, west, south, span, north - south, nearLon, nearLat)) return true;
      const flat = view.morph > 0.5;
      const ground = Math.hypot(p[0], p[1], p[2]);
      if (!flat && ground > view.radius() * 1.35 + 0.02 && view.dist < 1.2) {
        const horizon = Math.sqrt(2 * view.dist) * 1.2;
        if (view.pitch < 0.3 || ground > horizon) return true;
      }
      if (!flat && -p[2] > 1 - 1 / (1 + c.z) + 0.25) return true; // past the horizon
      if (flat && ground > view.radius() * 1.6 * view.flatK / Math.cos(view.lat) + 0.05) return true;
    }
    if (z === this.opt.minZ && (y === 0 || y === n - 1)) this.polar = true; // square maps end short of the poles
    const scale = view.morph > 0.5 ? view.flatK / Math.cos(view.lat) : 1;
    const split = z < this.opt.minZ || (z < this.opt.maxZ && (size * scale) / away > this.opt.detail);
    let t: Tile | undefined;
    if (z >= this.opt.minZ) {
      const key = `${z}/${x}/${y}`;
      t = this.tiles.get(key);
      if (!t) this.tiles.set(key, (t = { key, z, x, y, state: "loading", texture: null, mesh: null, shownAt: 0, usedAt: now, retryAt: 0, under: false }));
      want.push(t);
    }
    let hidden = split;
    if (split) for (let i = 0; i < 4; i++) hidden = this.visit(view, z + 1, x * 2 + (i & 1), y * 2 + (i >> 1), want, now) && hidden;
    if (!t) return hidden;
    t.under = hidden;
    return hidden || (t.mesh !== null && now - t.shownAt > 400);
  }

  private scr = { x: 0, y: 0, depth: 0, visible: false };
  private onScreen(view: View, west: number, south: number, span: number, tall: number, nearLon: number, nearLat: number): boolean {
    // Start from the closest point: the edges of a large square bulge between its corners.
    const near = view.project(nearLon, nearLat, 0, this.scr);
    if (near.depth <= 0) return true;
    let l = near.x, r = near.x, t = near.y, b = near.y, behind = 0;
    for (let i = 0; i <= 2; i++)
      for (let j = 0; j <= 2; j++) {
        const s = view.project(west + (span * i) / 2, south + (tall * j) / 2, 0, this.scr);
        if (s.depth <= 0) { behind++; continue; }
        l = Math.min(l, s.x); r = Math.max(r, s.x); t = Math.min(t, s.y); b = Math.max(b, s.y);
      }
    if (behind === 9) return false;
    if (behind) return true;
    return r > -60 && l < view.width + 60 && b > -60 && t < view.height + 60;
  }

  private place(view: View, t: Tile, now: number) {
    if (!t.mesh) {
      // A new picture has to be copied to the graphics card: spread them over frames.
      if (this.born >= (this.opt.keep ? 1 : 3)) return;
      this.born++;
      t.mesh = this.spare.pop() ?? this.make();
      const u = t.mesh.material.uniforms;
      u.uTex.value = t.texture;
      u.uSpan.value = (2 * Math.PI) / 2 ** t.z;
      t.mesh.renderOrder = this.opt.order + t.z * 0.01;
      t.shownAt = now;
    }
    const u = t.mesh.material.uniforms;
    const span = u.uSpan.value as number;
    const west = (t.x / 2 ** t.z) * 2 * Math.PI - Math.PI;
    u.uWest.value = wrapPi(west + span / 2 - view.lon) - span / 2;
    const rows = u.uRows.value as Float32Array;
    for (let j = 0; j <= N; j++) rows[j] = latOf(t.y + 1 - (j === 0 ? -LAP : j === N ? N + LAP : j) / N, t.z) - view.lat;
    const mercS = Math.PI * (1 - (2 * (t.y + 1)) / 2 ** t.z);
    u.uMerc.value = [mercS - shared.uMercY.value, (2 * Math.PI) / 2 ** t.z];
    u.uFade.value = Math.min(1, (now - t.shownAt) / 350);
    t.mesh.visible = true;
  }

  private make() {
    const mesh = new Mesh(
      this.grid,
      new ShaderMaterial({
        glslVersion: GLSL3, depthTest: false, depthWrite: false, transparent: true, blending: NormalBlending, vertexShader: VS, fragmentShader: this.fragment,
        uniforms: {
          ...shared, ...(this.opt.overlay ? {} : this.opt.surface),
          uTex: { value: null }, uFade: { value: 0 }, uWest: { value: 0 }, uSpan: { value: 1 }, uRows: { value: new Float32Array(N + 1) }, uMerc: { value: [0, 0] }, uHeight: { value: 0 },
        },
      }),
    );
    mesh.frustumCulled = false;
    this.group.add(mesh);
    return mesh;
  }

  private pump() {
    while (this.active < 8 && this.queue.length) {
      const t = this.queue.shift()!;
      const src = this.opt.url(t.z, t.x, t.y);
      if (!src) { t.state = "failed"; t.retryAt = performance.now() + 2000; continue; } // nothing published there (yet)
      this.active++;
      t.retryAt = Infinity;
      load(src).then((image) => {
        this.active--;
        if (this.tiles.get(t.key) !== t) { if ("close" in image) image.close(); return; }
        const tex = new Texture(image);
        tex.flipY = false;
        tex.wrapS = tex.wrapT = ClampToEdgeWrapping;
        tex.minFilter = LinearMipmapLinearFilter;
        tex.magFilter = LinearFilter;
        tex.anisotropy = 8;
        tex.onUpdate = () => { if ("close" in image) image.close(); };
        tex.needsUpdate = true;
        t.texture = tex;
        t.state = "ready";
        t.retryAt = 0;
        this.loaded++;
        this.errors = 0;
        this.failing = false;
      }, () => {
        this.active--;
        t.state = "failed";
        t.retryAt = performance.now() + 20000;
        if (++this.errors > 5 && this.loaded === 0) this.failing = true;
      });
    }
  }

  /** Large pictures: forget the ones out of sight, whatever their level. */
  private trim(now: number, keep: number) {
    const held = [...this.tiles.values()].filter((t) => t.texture);
    if (held.length <= keep) return;
    for (const t of held.filter((t) => now - t.usedAt > 1500).sort((a, b) => a.usedAt - b.usedAt).slice(0, held.length - keep)) { this.drop(t); this.tiles.delete(t.key); }
  }

  private evict(now: number) {
    const old = [...this.tiles.values()].filter((t) => now - t.usedAt > 4000 && t.z > this.opt.minZ).sort((a, b) => a.usedAt - b.usedAt);
    for (const t of old.slice(0, this.tiles.size - 320)) {
      this.drop(t);
      this.tiles.delete(t.key);
    }
  }
}
