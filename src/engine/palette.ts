import { Color } from "three";

/** One colour per aircraft category; the same values drive the legend in the interface. */
export const CATEGORY_HEX = ["#5fdcff", "#ffa04a", "#f1f7ff", "#7df0c2", "#ff7686", "#8ea6c0"] as const;

/** Altitude ramp, ground to FL450. */
export const ALTITUDE_HEX = ["#ff8a3d", "#ffd166", "#9be870", "#3ddbd9", "#4aa8ff", "#9b8cff"] as const;

export const categoryColors = CATEGORY_HEX.map((h) => { const c = new Color(); c.setStyle(h, ""); return c; });
export const altitudeColors = ALTITUDE_HEX.map((h) => { const c = new Color(); c.setStyle(h, ""); return c; });
