import { RECORDING, file } from "./edition.ts";
import { get } from "../state.ts";

/**
 * Where map pictures come from. Our own server passes them through its disk cache. A build for a
 * host without one (VITE_DIRECT_IMAGES=1) loads them from their publishers, which all allow that.
 */
const direct = import.meta.env.VITE_DIRECT_IMAGES === "1";

let radarFrame = "";
/** Returns true when a newer radar picture has been published. */
export function setRadarFrame(url: string): boolean {
  if (url === radarFrame) return false;
  radarFrame = url;
  return true;
}

export const cloudsUrl = RECORDING ? file("recording/clouds.jpg") : direct ? "https://clouds.matteason.co.uk/images/4096x2048/clouds.jpg" : "/api/clouds.jpg";

/** Address of one map tile, or "" when there is none (yet). */
export function tileUrl(set: string, z: number, x: number, y: number): string {
  if (RECORDING) return get().recording?.tiles.includes(`${z}/${x}/${y}`) ? file(`tiles/${z}-${x}-${y}.jpg`) : "";
  if (set === "radar") return !radarFrame ? "" : direct ? `${radarFrame}/256/${z}/${x}/${y}/2/1_1.png` : `/api/tiles/radar/${z}/${x}/${y}?${radarFrame.split("/").at(-1)}`;
  if (!direct) return `/api/tiles/${set}/${z}/${x}/${y}`;
  if (set === "sentinel") return `https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2020_3857/default/g/${z}/${y}/${x}.jpg`;
  return z > 8 ? "" : `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/BlueMarble_ShadedRelief_Bathymetry/default/GoogleMapsCompatible_Level8/${z}/${y}/${x}.jpeg`;
}

/** Pictures that come with the page are fetched like its other files: some viewers let WebGL use them only that way. */
export async function picture(url: string): Promise<string> {
  if (!RECORDING) return url;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return URL.createObjectURL(await r.blob());
}
