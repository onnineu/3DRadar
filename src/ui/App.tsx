import { useEffect, useRef, useState } from "react";
import type { Metar, Sigmet } from "../../shared/protocol.ts";
import { Engine } from "../engine/engine.ts";
import { loadReference } from "../net/reference.ts";
import { api } from "../net/api.ts";
import { RECORDING } from "../net/edition.ts";
import { preload } from "../net/recording.ts";
import { set, setInfo, useApp, useParts, usePast } from "../state.ts";
import { Brand, LayersPanel, Notice, SettingsPanel, Stats, ViewControls } from "./Hud.tsx";
import { AircraftPanel, AirportPanel } from "./Panel.tsx";
import { Search } from "./Search.tsx";
import { PlaybackBanner, Timeline } from "./Timeline.tsx";
import { IconButton, ago, app, utc } from "./bits.tsx";

export function App() {
  const gl = useRef<HTMLCanvasElement>(null), over = useRef<HTMLCanvasElement>(null);
  const [failure, setFailure] = useState("");
  const [up, setUp] = useState(false);
  const { panel, selected, airport, booted, following } = useParts("panel", "selected", "airport", "booted", "following"), past = usePast();

  useEffect(() => {
    let e: Engine;
    try {
      e = new Engine(gl.current!, over.current!);
    } catch (err) {
      console.error(err);
      setFailure("This browser could not start WebGL 2, which the globe needs. Turn on hardware acceleration or try a current version of Chrome, Edge, Firefox or Safari.");
      return;
    }
    app.engine = e;
    if (import.meta.env.DEV || new URLSearchParams(location.search).has("debug")) Object.assign(window, { engine: e });
    const reference = loadReference();
    if (RECORDING) reference.then(() => e.enterPlayback(0)).then((ok) => { if (!ok) throw new Error("no recording"); setUp(true); void preload(); }).catch(() => setFailure("The recorded flights did not load. Check the connection and reload the page."));
    else { e.link.connect(); setUp(true); }
    reference.then(() => e.onReference(), () => setFailure("The airport and airline tables did not load. Check the connection and reload the page."));
    return () => { e.dispose(); app.engine = null; setUp(false); };
  }, []);

  useWeather(up);

  return (
    <div className={`app${selected !== null || airport !== null ? " with-detail" : ""}${following ? " following" : ""}${past ? " past" : ""}`}>
      <canvas ref={gl} aria-label={`Interactive globe with ${RECORDING ? "recorded" : "live"} aircraft`} />
      <canvas ref={over} className="over" aria-hidden="true" />
      <div className="shade" aria-hidden="true" />
      <div className={`curtain${booted ? " gone" : ""}`} />
      {RECORDING && !up && !failure && <div className="opening" role="status">Loading the recorded flights</div>}
      {failure && <div className="failure" role="alert">{failure}</div>}
      {up && <>
        <PlaybackBanner />
        <Brand />
        <div className="top-right">
          <Search />
          <IconButton icon="layers" label="Map layers" on={panel === "layers"} onClick={() => set({ panel: panel === "layers" ? null : "layers" })} />
          <IconButton icon="sliders" label="Settings" on={panel === "settings"} onClick={() => set({ panel: panel === "settings" ? null : "settings" })} />
          {panel === "layers" && <LayersPanel />}
          {panel === "settings" && <SettingsPanel />}
        </div>
        <Notice />
        <ViewControls />
        <Stats />
        {selected !== null ? <AircraftPanel key={selected} icao={selected} /> : airport !== null ? <AirportPanel key={airport} index={airport} /> : null}
        <Timeline />
      </>}
    </div>
  );
}

/** Fetch weather only while its layers are on. */
function useWeather(up: boolean) {
  const { weather, radar, clouds } = useApp((s) => s.layers);
  useEffect(() => {
    if (!up || !clouds) return;
    const load = () => app.engine?.loadClouds();
    load();
    const id = setInterval(load, 60 * 60_000);
    return () => clearInterval(id);
  }, [up, clouds]);
  useEffect(() => {
    if (!up || !weather) return;
    const load = async () => {
      const grab = async <T,>(u: string) => { const r = await api(u); if (!r.ok) throw new Error(String(r.status)); return (await r.json()) as T; };
      const [m, s] = await Promise.allSettled([grab<{ at: number; metars: Metar[] }>("/api/weather/metars"), grab<{ at: number; sigmets: Sigmet[] }>("/api/weather/sigmets")]);
      const metars = m.status === "fulfilled" ? m.value.metars : [], sigmets = s.status === "fulfilled" ? s.value.sigmets : [];
      app.engine?.setWeather(metars, sigmets);
      setInfo({ weather: m.status === "fulfilled" ? `${metars.length.toLocaleString("en-US")} airport reports, ${sigmets.length} hazard areas, fetched ${utc(m.value.at)} UTC` : "Weather service unreachable" });
    };
    void load();
    const id = setInterval(load, 5 * 60_000);
    return () => clearInterval(id);
  }, [up, weather]);
  useEffect(() => {
    if (!up || !radar || RECORDING) return;
    const load = () => api("/api/weather/radar").then((r) => (r.ok ? r.json() : Promise.reject())).then((r: { time: number; frame: string } | null) => { app.engine?.setRadar(r?.frame ?? ""); setInfo({ radar: r ? `RainViewer, ${ago(Date.now() - r.time)}` : "No radar frame published" }); }, () => setInfo({ radar: "Radar service unreachable" }));
    void load();
    const id = setInterval(load, 5 * 60_000);
    return () => clearInterval(id);
  }, [up, radar]);
}
