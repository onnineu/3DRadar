import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { Engine } from "../engine/engine.ts";
import { get } from "../state.ts";

/** The running engine. Set once when the canvas mounts. */
export const app: { engine: Engine | null } = { engine: null };
export const engine = () => app.engine!;

/** Re-render on a timer, for values that change continuously. */
export function useTick(ms: number) {
  const [, bump] = useState(0);
  useEffect(() => {
    const id = setInterval(() => bump((n) => n + 1), ms);
    return () => clearInterval(id);
  }, [ms]);
}

const PATHS: Record<string, ReactNode> = {
  search: <><circle cx="10.5" cy="10.5" r="6" /><path d="m15 15 5 5" /></>,
  layers: <><path d="m12 3 9 5-9 5-9-5z" /><path d="m3 12.5 9 5 9-5" /><path d="m3 17 9 5 9-5" /></>,
  sliders: <><path d="M4 7h9M19 7h1M4 17h1M11 17h9" /><circle cx="16" cy="7" r="2.5" /><circle cx="8" cy="17" r="2.5" /></>,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  home: <><circle cx="12" cy="12" r="8.5" /><ellipse cx="12" cy="12" rx="3.6" ry="8.5" /><path d="M3.5 12h17" /></>,
  north: <path d="m12 3 5 17-5-4-5 4z" />,
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  play: <path d="M7 4.500v15l12-7.500z" fill="currentColor" />,
  pause: <path d="M8 5v14M16 5v14" strokeWidth="3" />,
  rewind: <path d="M12 6v12l-9-6zM21 6v12l-9-6z" fill="currentColor" />,
  forward: <path d="M12 6v12l9-6zM3 6v12l9-6z" fill="currentColor" />,
  target: <><circle cx="12" cy="12" r="6" /><path d="M12 2v5M12 17v5M2 12h5M17 12h5" /></>,
  route: <><circle cx="5" cy="18" r="2.2" /><circle cx="19" cy="6" r="2.2" /><path d="M7 17C15 15 9 8 17 6.5" /></>,
  plane: <path d="M12 2c1 0 1.5 1.4 1.5 3v4.500L21 14v2l-7.5-2.300V19l2 1.500V22L12 21l-3.5 1v-1.500l2-1.500v-5.300L3 16v-2l7.5-4.500V5c0-1.6.500-3 1.5-3z" fill="currentColor" stroke="none" />,
  chevron: <path d="m8 10 4 4 4-4" />,
};
export const Icon = ({ name, size = 18 }: { name: keyof typeof PATHS | string; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{PATHS[name]}</svg>
);

export function IconButton({ icon, label, on, onClick, children }: { icon?: string; label: string; on?: boolean; onClick: () => void; children?: ReactNode }) {
  return (
    <button type="button" className={`icon-btn${on ? " on" : ""}`} aria-label={label} title={label} aria-pressed={on} onClick={onClick}>
      {icon ? <Icon name={icon} /> : children}
    </button>
  );
}

export function Toggle({ label, on, onChange, swatch, note, disabled }: { label: string; on: boolean; onChange: (v: boolean) => void; swatch?: string; note?: string; disabled?: boolean }) {
  return (
    <label className={`toggle${disabled ? " disabled" : ""}`}>
      <input type="checkbox" checked={on} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <i className="switch" />
      {swatch && <i className="swatch" style={{ background: swatch }} />}
      <span>{label}{note && <small>{note}</small>}</span>
    </label>
  );
}

/** One labelled value. Missing values say so rather than disappearing. */
export function Field({ label, value, unit, wide, hint }: { label: string; value: ReactNode; unit?: string; wide?: boolean; hint?: string }) {
  const none = value === null || value === undefined || value === "";
  return (
    <div className={`field${wide ? " wide" : ""}`} title={hint}>
      <dt>{label}</dt>
      <dd className={none ? "none" : ""}>{none ? "Not available" : <>{value}{unit && <em>{unit}</em>}</>}</dd>
    </div>
  );
}

/* ---------- Formatting ---------- */

export const fmt = (n: number, digits = 0) => n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
export const metric = () => get().settings.units === "metric";
export const altitude = (ft: number): [string, string] => (metric() ? [fmt(Math.round((ft * 0.3048) / 10) * 10), "m"] : [fmt(Math.round(ft / 25) * 25), "ft"]);
export const speed = (kt: number): [string, string] => (metric() ? [fmt(kt * 1.852), "km/h"] : [fmt(kt), "kt"]);
export const climb = (fpm: number): [string, string] => {
  const v = metric() ? fpm * 0.00508 : fpm;
  return [`${v > 0 ? "+" : ""}${fmt(v, metric() ? 1 : 0)}`, metric() ? "m/s" : "ft/min"];
};
export const distance = (km: number): [string, string] => (metric() ? [fmt(km), "km"] : [fmt(km / 1.852), "NM"]);

export const utc = (ms: number, seconds = false) => new Date(ms).toISOString().slice(11, seconds ? 19 : 16);
export const utcDay = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min ago`;
}
export function duration(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}

/** Element size, tracked. */
export function useWidth<T extends HTMLElement>() {
  const [w, setW] = useState(0);
  // A callback ref, because the element may appear long after the component does.
  const attach = useCallback((el: T | null) => {
    if (!el) return;
    setW(el.clientWidth);
    const o = new ResizeObserver(([e]) => setW(e.contentRect.width));
    o.observe(el);
    return () => o.disconnect();
  }, []);
  return [attach, w] as const;
}
