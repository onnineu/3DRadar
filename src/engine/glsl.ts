import { Matrix3, Vector2, Vector3 } from "three";

/**
 * Uniforms shared by every material. All geometry is stored as longitude/latitude and placed by the
 * vertex shader in a frame whose origin is the point the camera looks at (x east, y north, z up).
 * That keeps float precision where it matters and lets the globe unroll into a flat map in place.
 */
export const shared = {
  uCenter: { value: new Vector2() }, // lon, lat of the view centre, radians
  uSC: { value: new Vector2(0, 1) }, // sin, cos of centre latitude
  uMercY: { value: 0 },
  uMorph: { value: 0 }, // 0 globe, 1 flat map
  uFlatK: { value: 1 },
  uCam: { value: new Vector3(0, 0, 3) },
  uPx: { value: 0.001 }, // world units per CSS pixel at depth 1
  uView: { value: new Vector2(1, 1) }, // viewport, CSS px
  uAltK: { value: 1 }, // altitude exaggeration
  uDist: { value: 3 },
  uTime: { value: 0 }, // seconds, animation only
  uNow: { value: 0 }, // seconds on the data clock
  uSun: { value: new Vector3(0, 0, 1) }, // sun direction in the local frame
  uDayNight: { value: 1 },
  uRot: { value: new Matrix3() }, // earth-fixed to local
};

export const GEO = /* glsl */ `
precision highp float;
precision highp int;
#define PI 3.14159265358979
uniform vec2 uCenter; uniform vec2 uSC; uniform float uMercY; uniform float uMorph; uniform float uFlatK;
uniform vec3 uCam; uniform float uPx; uniform vec2 uView; uniform float uAltK; uniform float uDist; uniform float uTime; uniform float uNow;
uniform vec3 uSun; uniform float uDayNight;

float wrapPi(float a) { return a - 2.0 * PI * floor((a + PI) / (2.0 * PI)); }
float merc(float lat) { return log(tan(PI * 0.25 + clamp(lat, -1.4844, 1.4844) * 0.5)); }

/* Unit vector away from the Earth's centre. Written with half-angle terms so nothing cancels near the view centre. */
vec3 geoUp(float dlon, float dlat, float cl) {
  float s = sin(dlon * 0.5); s = 2.0 * s * s;
  float d = sin(dlat * 0.5);
  return vec3(cl * sin(dlon), sin(dlat) + s * uSC.x * cl, 1.0 - 2.0 * d * d - s * uSC.y * cl);
}
vec3 geoRel(float dlon, float lat, float h) {
  float dlat = lat - uCenter.y, cl = cos(lat);
  float s = sin(dlon * 0.5); s = 2.0 * s * s;
  float d = sin(dlat * 0.5);
  vec3 g = vec3(cl * sin(dlon), sin(dlat) + s * uSC.x * cl, -2.0 * d * d - s * uSC.y * cl);
  g += h * (g + vec3(0.0, 0.0, 1.0));
  if (uMorph > 0.0) g = mix(g, vec3(dlon * uFlatK, (merc(lat) - uMercY) * uFlatK, h), uMorph);
  return g;
}
vec3 geo(float lon, float lat, float h) { return geoRel(wrapPi(lon - uCenter.x), lat, h); }

/* 1 in front of the globe, 0 behind it, with a soft edge at the limb. */
float facing(vec3 p) {
  vec3 c = uCam + vec3(0.0, 0.0, 1.0), q = p + vec3(0.0, 0.0, 1.0);
  vec3 d = q - c;
  float len = length(d);
  d /= len;
  float t = -dot(c, d);
  float near = length(c + d * t);
  float vis = t < len ? smoothstep(0.9955, 1.0005, near) : 1.0;
  if (uMorph > 0.5 && abs(p.x) > PI * uFlatK * 1.001) return 0.0; /* past the edge of the flat map */
  return mix(vis, 1.0, uMorph);
}
`;

