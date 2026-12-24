/**
 * True in the build made by scripts/build-page.ts: a page of files with a recording of real traffic
 * inside, for places where a page may not contact any server. It never shows anything as live.
 */
export const RECORDING = import.meta.env?.VITE_RECORDING === "1";

/** Address of one of the app's own files, wherever the page is served from. */
export const file = (path: string) => (import.meta.env?.BASE_URL ?? "/") + path;
