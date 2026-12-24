import { useEffect, useMemo, useRef, useState } from "react";
import { RECORDING } from "../net/edition.ts";
import { setPlayback, useApp, useParts } from "../state.ts";
import { IconButton, duration, engine, fmt, useTick, useWidth, utc, utcDay } from "./bits.tsx";

const SPEEDS = [1, 10, 30, 60, 120, 300];
const WINDOWS = [1, 6, 24];

export function Timeline() {
  const { history, playback: pb, status, link } = useParts("history", "playback", "status", "link");
  const flowing = link.state === "open" && status?.lastUpdate != null && Date.now() - status.lastUpdate < 60_000;
  const [el, width] = useWidth<HTMLDivElement>();
  const [hours, setHours] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const drag = useRef(false);
  const queued = useRef<number | null>(null);
  useTick(1000);
  useEffect(() => {
    const load = () => void engine().player.refresh();
    load();
    if (RECORDING) return;
    const id = setInterval(load, 30_000);
    return () => clearInterval(id);
  }, []);

  const retention = history?.retentionHours ?? 24;
  const first = history?.chunks[0]?.start ?? null;
  // A recording has its own ends; the live timeline always ends now.
  const now = (RECORDING && history?.chunks.at(-1)?.end) || Date.now();
  const recorded = first ? (now - first) / 3_600_000 : 0;
  const span = hours ?? (recorded > 6 ? 24 : recorded > 1 ? 6 : 1);
  const t1 = now, t0 = RECORDING && first ? first : now - span * 3_600_000;
  const H = 40;
  const x = (t: number) => ((t - t0) / (t1 - t0)) * width;
  const timeAt = (px: number) => t0 + (Math.max(0, Math.min(width, px)) / Math.max(1, width)) * (t1 - t0);

  const { runs, peak, points } = useMemo(() => {
    const points = (history?.chunks ?? []).flatMap((c) => c.times.map((t, i) => ({ t, n: c.counts[i] })));
    const runs: { t: number; n: number }[][] = [];
    points.forEach((p, i) => { if (!i || p.t - points[i - 1].t > 6 * 60_000) runs.push([]); runs.at(-1)!.push(p); });
    return { runs, points, peak: Math.max(1, ...points.map((p) => p.n)) };
  }, [history]);
  const y = (n: number) => H - 3 - (n / peak) * (H - 10);

  const ticks = useMemo(() => {
    const every = (width < 500 ? 2 : 1) * (t1 - t0 < 2 * 3_600_000 ? 10 : span <= 6 ? 60 : 180) * 60_000;
    const out: number[] = [];
    for (let t = Math.ceil(t0 / every) * every; t < t1; t += every) out.push(t);
    return out;
  }, [Math.floor(t0 / 20000), span, width < 500]);

  const seek = async (t: number) => {
    queued.current = t;
    const e = engine();
    if (!pb.on) { if (!(await e.enterPlayback(t))) return; }
    else await e.player.seek(t);
    if (queued.current === t) setPlayback({ time: e.player.time });
  };
  const at = pb.on ? pb.time : now;
  const usable = points.length > 1;
  const nearest = hover !== null && usable ? points.reduce((b, p) => (Math.abs(p.t - timeAt(hover)) < Math.abs(b.t - timeAt(hover)) ? p : b)) : null;
  const inGap = nearest && Math.abs(nearest.t - timeAt(hover!)) > 6 * 60_000;

  return (
    <footer className={`timeline${pb.on ? " past" : ""}${RECORDING ? " alone" : ""}`} aria-label="Timeline">
      <div className="transport">
        <IconButton icon="rewind" label="Play backwards" on={pb.on && pb.playing && pb.speed < 0} onClick={async () => { if (!pb.on && !(await engine().enterPlayback(now - 60_000))) return; setPlayback({ playing: true, speed: -Math.abs(pb.speed) }); }} />
        <IconButton icon={pb.on && pb.playing ? "pause" : "play"} label={pb.on && pb.playing ? "Pause" : pb.on ? "Play" : "Play the recording"} onClick={() => { if (!pb.on) void engine().enterPlayback(t0); else setPlayback({ playing: !pb.playing }); }} />
        <IconButton icon="forward" label="Play forwards" on={pb.on && pb.playing && pb.speed > 0} onClick={async () => { if (!pb.on && !(await engine().enterPlayback(t0))) return; setPlayback({ playing: true, speed: Math.abs(pb.speed) }); }} />
        <select aria-label="Playback speed" value={Math.abs(pb.speed)} onChange={(e) => setPlayback({ speed: Math.sign(pb.speed) * +e.target.value })}>{SPEEDS.map((s) => <option key={s} value={s}>{s}&times;</option>)}</select>
      </div>
      <div className="track">
        <div className="strip" ref={el} role="slider" tabIndex={0} aria-label="Moment shown" aria-valuemin={t0} aria-valuemax={t1} aria-valuenow={at} aria-valuetext={pb.on ? `${utcDay(at)} ${utc(at)} UTC, recorded` : "Live"}
          onPointerDown={(e) => { if (!usable) return; e.currentTarget.setPointerCapture(e.pointerId); drag.current = true; void seek(timeAt(e.nativeEvent.offsetX)); }}
          onPointerMove={(e) => { const px = e.clientX - e.currentTarget.getBoundingClientRect().left; setHover(px); if (drag.current) void seek(timeAt(px)); }}
          onPointerUp={() => { drag.current = false; }} onPointerCancel={() => { drag.current = false; }} onPointerLeave={() => setHover(null)}
          onKeyDown={(e) => { const s = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0; if (s && usable) { e.preventDefault(); e.stopPropagation(); void seek(at + s * 60_000); } }}>
          <svg width={width} height={H} aria-hidden="true">
            {ticks.map((t) => <line key={t} x1={x(t)} x2={x(t)} y1={0} y2={H} className="grid" />)}
            {runs.map((r, i) => <g key={i}><path className="area" d={`M${x(r[0].t)} ${H}${r.map((p) => `L${x(p.t).toFixed(1)} ${y(p.n).toFixed(1)}`).join("")}L${x(r.at(-1)!.t)} ${H}Z`} /><path className="line" d={r.map((p, k) => `${k ? "L" : "M"}${x(p.t).toFixed(1)} ${y(p.n).toFixed(1)}`).join("")} /></g>)}
            {hover !== null && usable && <line x1={hover} x2={hover} y1={0} y2={H} className="cross" />}
          </svg>
          <i className="head" style={{ left: `${Math.max(0, Math.min(100, ((at - t0) / (t1 - t0)) * 100))}%` }} />
          {!usable && <p>{status?.tracked ? "Recording has just started. The timeline fills as traffic is recorded." : "Nothing recorded yet."}</p>}
          {nearest && <output style={{ left: Math.min(Math.max(hover!, 70), width - 70) }}>{utcDay(timeAt(hover!))} {utc(timeAt(hover!))} UTC<small>{inGap ? "No recording here" : `${fmt(nearest.n)} aircraft`}</small></output>}
        </div>
        <div className="scale">{ticks.filter((t) => x(t) > 20 && x(t) < width - 20).map((t) => <span key={t} style={{ left: `${((t - t0) / (t1 - t0)) * 100}%` }}>{utc(t)}</span>)}</div>
      </div>
      {!RECORDING && <div className="mode-box">
        <div className="windows" role="group" aria-label="Timeline range">{WINDOWS.filter((w) => w <= retention).map((w) => <button key={w} type="button" aria-pressed={w === span} className={w === span ? "on" : ""} onClick={() => setHours(w)}>{w} h</button>)}</div>
        <button type="button" className={`live-btn${pb.on ? "" : flowing ? " on" : " dry"}`} onClick={() => engine().goLive()} disabled={!pb.on}><i />{pb.on ? "Return to LIVE" : "LIVE"}</button>
      </div>}
    </footer>
  );
}

/** Impossible to mistake for live: frame, banner and clock all change. */
export function PlaybackBanner() {
  const pb = useApp((s) => s.playback);
  if (!pb.on) return null;
  return (
    <>
      <div className="past-frame" aria-hidden="true" />
      <div className="past-banner" role="status">
        <b>{RECORDING ? "Recorded flights, not live" : "Historical playback"}</b><time>{utcDay(pb.time)} {utc(pb.time, true)} UTC</time>
        <span>{pb.loading ? "Loading recording" : pb.gap ? "Nothing was recorded here" : `${duration(Date.now() - pb.time)} ago, ${pb.playing ? `${pb.speed < 0 ? "rewinding" : "playing"} at ${Math.abs(pb.speed)}\u00d7` : "paused"}`}</span>
      </div>
    </>
  );
}
