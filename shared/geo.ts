export const DEG = Math.PI / 180;
export const EARTH_KM = 6371.0088;
export const NM_KM = 1.852;
export const EARTH_NM = EARTH_KM / NM_KM;
export const FT_KM = 0.0003048;

export const wrapPi = (a: number) => {
  a = (a + Math.PI) % (2 * Math.PI);
  return a < 0 ? a + Math.PI : a - Math.PI;
};
export const wrap180 = (a: number) => wrapPi(a * DEG) / DEG;

/** Central angle between two points in degrees, returned in radians. */
export function angle(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const s1 = Math.sin(((lat2 - lat1) * DEG) / 2);
  const s2 = Math.sin(((lon2 - lon1) * DEG) / 2);
  return 2 * Math.asin(Math.min(1, Math.sqrt(s1 * s1 + Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * s2 * s2)));
}
export const distanceKm = (lat1: number, lon1: number, lat2: number, lon2: number) => angle(lat1, lon1, lat2, lon2) * EARTH_KM;

/** Initial great-circle bearing, degrees true. */
export function bearing(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const p1 = lat1 * DEG, p2 = lat2 * DEG, dl = (lon2 - lon1) * DEG;
  const b = Math.atan2(Math.sin(dl) * Math.cos(p2), Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl)) / DEG;
  return (b + 360) % 360;
}

/** Point a fraction t along the great circle from A to B, [lat, lon] in degrees. */
export function interpolate(lat1: number, lon1: number, lat2: number, lon2: number, t: number): [number, number] {
  const d = angle(lat1, lon1, lat2, lon2);
  if (d < 1e-9) return [lat1, lon1];
  const a = Math.sin((1 - t) * d) / Math.sin(d), b = Math.sin(t * d) / Math.sin(d);
  const c1 = Math.cos(lat1 * DEG), c2 = Math.cos(lat2 * DEG);
  const x = a * c1 * Math.cos(lon1 * DEG) + b * c2 * Math.cos(lon2 * DEG);
  const y = a * c1 * Math.sin(lon1 * DEG) + b * c2 * Math.sin(lon2 * DEG);
  const z = a * Math.sin(lat1 * DEG) + b * Math.sin(lat2 * DEG);
  return [Math.atan2(z, Math.hypot(x, y)) / DEG, Math.atan2(y, x) / DEG];
}

/** Subsolar point, [lat, lon] in degrees. Low-precision NOAA series, good to ~0.01 deg. */
export function subsolar(ms: number): [number, number] {
  const n = ms / 86400000 + 2440587.5 - 2451545;
  const L = (280.46 + 0.9856474 * n) * DEG;
  const g = (357.528 + 0.9856003 * n) * DEG;
  const lam = L + (1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * DEG;
  const eps = (23.439 - 4e-7 * n) * DEG;
  const ra = Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam));
  const dec = Math.asin(Math.sin(eps) * Math.sin(lam));
  const gmst = (280.46061837 + 360.98564736629 * n) * DEG;
  return [dec / DEG, wrapPi(ra - gmst) / DEG];
}

/**
 * How well a position fits a leg: 0 is on the great circle, larger is further off.
 * Values above 1 mean the aircraft is implausibly far from any sensible routing.
 */
export function legMisfit(lat: number, lon: number, aLat: number, aLon: number, bLat: number, bLon: number): number {
  const leg = distanceKm(aLat, aLon, bLat, bLon);
  const via = distanceKm(aLat, aLon, lat, lon) + distanceKm(lat, lon, bLat, bLon);
  // Real routings bend for wind, airspace and vectors: allow 12 % plus a fixed 160 km.
  return (via - leg) / (leg * 0.12 + 160);
}
