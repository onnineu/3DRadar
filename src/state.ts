import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type { RecordingIndex } from "../shared/recording.ts";
import { RECORDING } from "./net/edition.ts";
import type { AircraftDetail, ClosedMessage, HistoryIndex, StatusMessage, TrackResponse } from "../shared/protocol.ts";

export interface Layers {
  aircraft: boolean; commercial: boolean; cargo: boolean; private: boolean; helicopter: boolean; military: boolean; other: boolean; ground: boolean;
  airports: boolean; majorAirports: boolean; routes: boolean; weather: boolean; radar: boolean; clouds: boolean; dayNight: boolean; airspace: boolean; borders: boolean;
}
export interface Settings {
  colorBy: "category" | "altitude"; imagery: "sentinel" | "bluemarble" | "off"; labels: boolean; clusters: boolean; autoRotate: boolean; units: "aviation" | "metric"; routeDensity: number; quality: "auto" | "high" | "low"; brightness: number;
}
export interface Link { state: "connecting" | "open" | "lost"; since: number; attempts: number }
export interface Playback { on: boolean; time: number; playing: boolean; speed: number; loading: boolean; gap: boolean; count: number }
export interface LayerInfo { clouds: string; weather: string; radar: string; imagery: string }

interface State {
  layers: Layers;
  settings: Settings;
  link: Link;
  /** Not using the server: this tab has been hidden for a while, or the server is closed. */
  resting: boolean;
  /** Set when the hosted version has no viewing hours left. */
  closed: ClosedMessage | null;
  status: StatusMessage | null;
  visible: number;
  airportsShown: number;
  routesShown: number;
  fps: number;
  selected: number | null;
  airport: number | null;
  following: boolean;
  flat: boolean;
  detail: AircraftDetail | null;
  track: TrackResponse | null;
  trackPending: boolean;
  history: HistoryIndex | null;
  /** The recording a page was built with; null in the live app. */
  recording: RecordingIndex | null;
  playback: Playback;
  info: LayerInfo;
  panel: "layers" | "settings" | null;
  booted: boolean;
}

const saved = <T extends object>(key: string, fallback: T): T => {
  try {
    return { ...fallback, ...JSON.parse(localStorage.getItem(key) ?? "{}") };
  } catch {
    return fallback;
  }
};

export const useApp = create<State>(() => ({
  layers: saved("fr3d.layers", {
    aircraft: true, commercial: true, cargo: true, private: true, helicopter: true, military: true, other: true, ground: true,
    airports: true, majorAirports: true, routes: true, weather: false, radar: false, clouds: true, dayNight: true, airspace: false, borders: true,
  }),
  settings: saved("fr3d.settings", { colorBy: "category", imagery: RECORDING ? "bluemarble" : "sentinel", labels: true, clusters: true, autoRotate: true, units: "aviation", routeDensity: 0.6, quality: "auto", brightness: 1 } as Settings),
  link: { state: "connecting", since: Date.now(), attempts: 0 },
  resting: false,
  closed: null,
  status: null,
  visible: 0,
  airportsShown: 0,
  routesShown: 0,
  fps: 60,
  selected: null,
  airport: null,
  following: false,
  flat: false,
  detail: null,
  track: null,
  trackPending: false,
  history: null,
  recording: null,
  playback: { on: false, time: 0, playing: false, speed: RECORDING ? 10 : 30, loading: false, gap: false, count: 0 },
  info: { clouds: "", weather: "", radar: "", imagery: "" },
  panel: null,
  booted: false,
}));

/** Some of the state. The component is drawn again only when one of these changes. */
export const useParts = <K extends keyof State>(...keys: K[]): Pick<State, K> => useApp(useShallow((s) => Object.fromEntries(keys.map((k) => [k, s[k]])) as Pick<State, K>));
/** Whether a recording is being shown, without following its clock. */
export const usePast = () => useApp((s) => s.playback.on);

export const set = useApp.setState;
export const get = useApp.getState;

const store = (key: string, v: object) => {
  try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* private mode: keep the setting for this session only */ }
};
export const setLayer = (k: keyof Layers, v: boolean) => { set((s) => ({ layers: { ...s.layers, [k]: v } })); store("fr3d.layers", get().layers); };
export const setSetting = <K extends keyof Settings>(k: K, v: Settings[K]) => { set((s) => ({ settings: { ...s.settings, [k]: v } })); store("fr3d.settings", get().settings); };
export const setPlayback = (p: Partial<Playback>) => set((s) => ({ playback: { ...s.playback, ...p } }));
export const setInfo = (p: Partial<LayerInfo>) => set((s) => ({ info: { ...s.info, ...p } }));
