import { useEffect, useRef, useState } from "react";
import { CATEGORY_LABEL } from "../../shared/protocol.ts";
import { ALTITUDE_HEX, CATEGORY_HEX } from "../engine/palette.ts";
import { RECORDING } from "../net/edition.ts";
import { set, setLayer, setSetting, useApp, type Layers, useParts, usePast } from "../state.ts";
import { Icon, IconButton, Toggle, ago, engine, fmt, useTick, utc } from "./bits.tsx";

/** "24 Dec 2026, 20:31 to 21:40 UTC" */
const spanOf = (times: number[]) => `${new Date(times[0]).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}, ${utc(times[0])} to ${utc(times.at(-1)!)} UTC`;

/** Overall health of what is on screen, in plain words. */
function useHealth(): { tone: "ok" | "warn" | "bad"; label: string; detail: string } {
  const { link, status, closed, recording } = useParts("link", "status", "closed", "recording"), past = usePast();
  useTick(1000);
  if (RECORDING) return { tone: "warn", label: "Recording", detail: recording ? spanOf(recording.times) : "" };
  if (past) return { tone: "warn", label: "Playback", detail: "Showing recorded positions, not live traffic" };
  if (closed) return { tone: "bad", label: "Closed", detail: "This month's viewing hours are used up" };
  if (link.state === "connecting") return { tone: "warn", label: "Connecting", detail: "Opening the live feed" };
  if (link.state === "lost") return { tone: "bad", label: "Connection lost", detail: "Reconnecting. Positions on screen are ageing" };
  if (!status) return { tone: "warn", label: "Connecting", detail: "Waiting for the first update" };
  const active = status.sources.filter((s) => s.state !== "off");
  const up = active.filter((s) => s.state === "ok" || s.state === "degraded");
  if (!status.tracked) return active.every((s) => s.state === "starting") ? { tone: "warn", label: "Acquiring", detail: "Waiting for the first positions" } : { tone: "bad", label: "No live data", detail: "None of the aviation networks is answering" };
  if (!up.length) return { tone: "bad", label: "Sources offline", detail: `Last position received ${status.lastUpdate ? ago(Date.now() - status.lastUpdate) : "never"}` };
  if ((status.medianAge ?? 0) > 120) return { tone: "warn", label: "Delayed", detail: `Half of all positions are over ${Math.round(status.medianAge! / 60)} min old` };
  return { tone: "ok", label: "Live", detail: `${up.length} of ${active.length} sources, typical position ${status.medianAge} s old` };
}

export function Brand() {
  const status = useApp((s) => s.status), past = usePast(), recorded = useApp((s) => s.playback.count);
  const [open, setOpen] = useState(false);
  const h = useHealth();
  const count = past ? recorded : (status?.tracked ?? 0);
  return (
    <header className="brand">
      <h1><svg viewBox="0 0 40 40" width="34" height="34" aria-hidden="true"><circle cx="20" cy="20" r="15" /><ellipse cx="20" cy="20" rx="6.4" ry="15" /><path d="M5 20h30" /><path className="arc" d="M3 29C12 34 30 28 36 8" /><path className="tip" d="m36 3 2.8 7.6-5.7-1.2z" /></svg>
        <span>Flight Radar <b>3D</b></span></h1>
      <p className="count"><strong>{count ? fmt(count) : "\u2014"}</strong> {past ? "aircraft in this recording" : "aircraft tracked now"}</p>
      <button type="button" className={`health ${h.tone}`} aria-expanded={open} onClick={() => setOpen(!open)}>
        <i /><b>{h.label}</b><span>{h.detail}</span><Icon name="chevron" size={14} />
      </button>
      {open && (RECORDING ? <AboutRecording /> : <Sources />)}
    </header>
  );
}

/** Asks for the adsb.lol key the hosted version needs. */
function KeyForm({ kind }: { kind: "any" | "requested" }) {
  const [key, setKey] = useState(""), [busy, setBusy] = useState(false), [note, setNote] = useState("");
  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setNote("Checking the key with adsb.lol");
    try {
      const r = await fetch("/api/key", { method: "POST", body: key.trim() });
      setNote(r.ok ? "Key accepted. Aircraft appear in a few seconds." : ((await r.json()) as { error: string }).error);
    } catch { setNote("Could not reach the server. Try again."); }
    setBusy(false);
  };
  return (
    <form className="key-form" onSubmit={send}>
      <h3>Live aircraft need a free adsb.lol key</h3>
      <ol>
        {kind === "requested"
          ? <li>Ask for one at <a href="https://www.adsb.lol/request" target="_blank" rel="noreferrer">adsb.lol/request</a>. An <i>anonymous</i> key does not work here: adsb.lol does not allow those through Cloudflare.</li>
          : <li>Get one at <a href="https://www.adsb.lol/mmb" target="_blank" rel="noreferrer">adsb.lol/mmb</a>. An <i>anonymous</i> key needs no account and lasts 30 days.</li>}
        <li>Paste the key here. The server keeps it and shows it to nobody.</li>
      </ol>
      <div><input value={key} onChange={(e) => setKey(e.target.value)} placeholder="sk-lol-" aria-label="adsb.lol key" autoComplete="off" autoCapitalize="off" spellCheck={false} /><button type="submit" disabled={busy || !key.trim()}>Save key</button></div>
      {note && <p role="status">{note}</p>}
    </form>
  );
}

function AboutRecording() {
  const r = useApp((s) => s.recording);
  if (!r) return null;
  return (
    <div className="sources panel">
      <p>These are the positions of real aircraft on {spanOf(r.times)}, received by volunteers of the <a href="https://www.adsb.lol" target="_blank" rel="noreferrer">adsb.lol</a> network and recorded {r.times.length} times. No aircraft is made up, and nothing here is live: this page cannot contact any server. At its end the recording starts again.</p>
      <p>Between two recorded positions a marker moves along a straight line from one to the other. Oceans, deserts and some countries have gaps, and not every aircraft broadcasts its position.</p>
      <p>The recording is a database under the <a href="https://opendatacommons.org/licenses/odbl/1-0/" target="_blank" rel="noreferrer">ODbL 1.0</a> licence, as is the adsb.lol data it was made from.</p>
    </div>
  );
}

function Sources() {
  const status = useApp((s) => s.status);
  useTick(1000);
  if (!status) return <div className="sources panel"><p>No status received yet.</p></div>;
  return (
    <div className="sources panel">
      <table>
        <thead><tr><th>Source</th><th>Newest fix for</th><th>Last answer</th></tr></thead>
        <tbody>
          {status.sources.map((s) => (
            <tr key={s.id} className={s.state}>
              <td><i className={`dot ${s.state}`} />{s.label}<small>{s.detail}</small></td>
              <td>{fmt(s.aircraft)}</td>
              <td>{s.lastOk ? ago(Date.now() - s.lastOk) : "None yet"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>Coverage depends on volunteer receivers on the ground. Oceans, deserts and some countries have gaps, and not every aircraft broadcasts its position.</p>
    </div>
  );
}

export function Stats() {
  const { visible, airportsShown, routesShown, status, settings } = useParts("visible", "airportsShown", "routesShown", "status", "settings"), past = usePast(), recorded = useApp((s) => s.playback.count);
  const [open, setOpen] = useState(innerWidth > 1100);
  useTick(1000);
  const counts = [0, 0, 0, 0, 0, 0];
  if (open && engineReady()) for (const p of engine().planes.values()) counts[p.category]++;
  const layers = useApp((s) => s.layers);
  const keys: (keyof Layers)[] = ["commercial", "cargo", "private", "helicopter", "military", "other"];
  return (
    <section className={`stats${open ? "" : " shut"}`} aria-label="Global statistics">
      <dl>
        <div><dt>In view</dt><dd>{fmt(visible)}</dd></div>
        <div><dt>{past ? "In recording" : "Tracked by sources"}</dt><dd>{fmt(past ? recorded : (status?.tracked ?? 0))}</dd></div>
        <div><dt>Airports shown</dt><dd>{fmt(airportsShown)}</dd></div>
        <div><dt>Routes drawn</dt><dd>{fmt(routesShown)}</dd></div>
        <Clock />
      </dl>
      {settings.colorBy === "category" ? (
        <ul>
          {keys.map((k, i) => (
            <li key={k}><button type="button" className={layers[k] ? "" : "off"} aria-pressed={layers[k]} onClick={() => setLayer(k, !layers[k])} title={layers[k] ? `Hide ${CATEGORY_LABEL[i].toLowerCase()}` : `Show ${CATEGORY_LABEL[i].toLowerCase()}`}><i style={{ background: CATEGORY_HEX[i] }} />{CATEGORY_LABEL[i]}<b>{fmt(counts[i])}</b></button></li>
          ))}
        </ul>
      ) : (
        <div className="ramp"><i style={{ background: `linear-gradient(90deg, ${ALTITUDE_HEX.join(",")})` }} /><span>Ground</span><span>22,500 ft</span><span>45,000 ft</span></div>
      )}
      <button type="button" className="fold" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide statistics" : "Statistics"}</button>
    </section>
  );
}
/** On its own, as a recording's clock moves several times a second. */
function Clock() {
  const at = useApp((s) => (s.playback.on ? s.playback.time : s.status?.lastUpdate));
  return <div><dt>{usePast() ? "Recorded at" : "Last update"}</dt><dd>{at ? `${utc(at, true)} UTC` : "None yet"}</dd></div>;
}
const engineReady = () => { try { return Boolean(engine()?.planes); } catch { return false; } };

export function ViewControls() {
  const flat = useApp((s) => s.flat);
  return (
    <nav className="view-controls" aria-label="View">
      <button type="button" className="mode" onClick={() => engine().setFlat(!flat)} title={flat ? "Wrap the map back into a globe" : "Unroll the globe into a flat map"}><span className={flat ? "" : "on"}>3D</span><span className={flat ? "on" : ""}>2D</span></button>
      <IconButton icon="home" label="Global view (H)" onClick={() => engine().home()} />
      <IconButton icon="north" label="Point north and level the view (N)" onClick={() => engine().view.resetNorth()} />
      <IconButton icon="plus" label="Zoom in (+)" onClick={() => engine().view.zoom(0.55)} />
      <IconButton icon="minus" label="Zoom out (-)" onClick={() => engine().view.zoom(1.8)} />
    </nav>
  );
}

export function LayersPanel() {
  const { layers: l, info } = useParts("layers", "info");
  const t = (k: keyof Layers, label: string, swatch?: string, note?: string, disabled?: boolean) => <Toggle key={k} label={label} on={l[k]} swatch={swatch} note={note} disabled={disabled} onChange={(v) => setLayer(k, v)} />;
  return (
    <Drawer title="Map layers">
      <h3>Traffic</h3>
      {t("aircraft", RECORDING ? "Aircraft" : "Live aircraft")}
      <div className="nest">
        {t("commercial", "Commercial flights", CATEGORY_HEX[0], undefined, !l.aircraft)}
        {t("cargo", "Cargo flights", CATEGORY_HEX[1], undefined, !l.aircraft)}
        {t("private", "Private and general aviation", CATEGORY_HEX[2], undefined, !l.aircraft)}
        {t("helicopter", "Helicopters", CATEGORY_HEX[3], undefined, !l.aircraft)}
        {t("military", "Military", CATEGORY_HEX[4], undefined, !l.aircraft)}
        {t("other", "Other and unclassified", CATEGORY_HEX[5], undefined, !l.aircraft)}
        {t("ground", "Aircraft on the ground", undefined, undefined, !l.aircraft)}
      </div>
      {t("routes", "Flight routes", undefined, "Great-circle lines between published airports")}
      <h3>Airports and airspace</h3>
      {t("majorAirports", "Major international airports")}
      {t("airports", "All airports", undefined, "Smaller fields appear as you zoom in")}
      {t("airspace", "Airspace boundaries", "#9d8cff", "Flight information regions")}
      {t("borders", "Coastlines and borders")}
      <h3>Weather and light</h3>
      {t("weather", "Weather conditions", undefined, info.weather || "Airport reports and hazard areas")}
      {RECORDING ? <Toggle label="Rain radar" on={false} disabled note="Not in this version" onChange={() => {}} /> : t("radar", "Rain radar", undefined, info.radar || "Latest composite where radar exists")}
      {t("clouds", "Cloud coverage", undefined, info.clouds)}
      {t("dayNight", "Day and night lighting")}
      {l.weather && <ul className="key"><li><i style={{ background: "#59eb8c" }} />Good</li><li><i style={{ background: "#5c9eff" }} />Marginal</li><li><i style={{ background: "#ff615c" }} />Poor</li><li><i style={{ background: "#ff5ceb" }} />Very poor</li><li><i className="line" />Hazard area</li></ul>}
    </Drawer>
  );
}

export function SettingsPanel() {
  const { settings: s, info, fps } = useParts("settings", "info", "fps");
  return (
    <Drawer title="Settings">
      <Choice label="Units" value={s.units} options={[["aviation", "ft, kt, NM"], ["metric", "m, km/h, km"]]} onChange={(v) => setSetting("units", v)} />
      <Choice label="Colour aircraft by" value={s.colorBy} options={[["category", "Category"], ["altitude", "Altitude"]]} onChange={(v) => setSetting("colorBy", v)} />
      <Choice label="Close-up imagery" value={s.imagery} options={RECORDING ? [["bluemarble", "Blue Marble"], ["off", "Off"]] : [["sentinel", "Sentinel-2"], ["bluemarble", "Blue Marble"], ["off", "Off"]]} onChange={(v) => setSetting("imagery", v)} />
      {info.imagery && <p className="warn-text">{info.imagery}</p>}
      <Choice label="Rendering quality" value={s.quality} options={[["auto", "Auto"], ["high", "High"], ["low", "Low"]]} onChange={(v) => setSetting("quality", v)} />
      <label className="range">Route density<input type="range" min="0.1" max="1" step="0.05" value={s.routeDensity} onChange={(e) => setSetting("routeDensity", +e.target.value)} /></label>
      <label className="range">Earth brightness<input type="range" min="0.6" max="1.6" step="0.05" value={s.brightness} onChange={(e) => setSetting("brightness", +e.target.value)} /></label>
      <Toggle label="Aircraft labels when zoomed in" on={s.labels} onChange={(v) => setSetting("labels", v)} />
      <Toggle label="Cluster counts when zoomed out" on={s.clusters} onChange={(v) => setSetting("clusters", v)} />
      <Toggle label="Turn slowly until first touched" on={s.autoRotate} onChange={(v) => setSetting("autoRotate", v)} />
      <p className="fine">Rendering at {fps} frames per second. Drag to turn the globe; after a quick drag it glides on for a moment. Scroll or pinch to zoom, double-click to go closer. Tilt and turn by dragging with the right button, or with two fingers. Press / to search, H for the global view.</p>
      <h3>Data</h3>
      <p className="fine">Positions: {RECORDING ? "adsb.lol (ODbL 1.0)" : "OpenSky Network, adsb.lol (ODbL 1.0, recordings included), airplanes.live, adsb.fi"}. Routes and airlines: Virtual Radar Server standing data. Registry: tar1090-db. Airports: OurAirports. Airspace: VAT-Spy project (CC BY-SA 4.0). Imagery: NASA Blue Marble{RECORDING ? "" : "; Sentinel-2 cloudless by EOX, contains modified Copernicus Sentinel data 2020"}; night lights by Solar System Scope (CC BY 4.0). Clouds: Matt Eason, contains modified EUMETSAT data. Weather: aviationweather.gov{RECORDING ? "" : ", RainViewer"}. Not for navigation.</p>
    </Drawer>
  );
}

function Choice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <fieldset className="choice"><legend>{label}</legend>
      <div>{options.map(([v, text]) => <button key={v} type="button" aria-pressed={v === value} className={v === value ? "on" : ""} onClick={() => onChange(v)}>{text}</button>)}</div>
    </fieldset>
  );
}

function Drawer({ title, children }: { title: string; children: React.ReactNode }) {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const out = (e: PointerEvent) => { if (!el.current?.contains(e.target as Node) && !(e.target as Element).closest?.(".top-right")) set({ panel: null }); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopImmediatePropagation(); set({ panel: null }); } };
    addEventListener("pointerdown", out, true);
    addEventListener("keydown", esc, true);
    return () => { removeEventListener("pointerdown", out, true); removeEventListener("keydown", esc, true); };
  }, []);
  return <div className="drawer panel" ref={el} role="dialog" aria-label={title}><header><h2>{title}</h2><IconButton icon="close" label={`Close ${title.toLowerCase()}`} onClick={() => set({ panel: null })} /></header><div className="scroll">{children}</div></div>;
}

/** Full-width message for states where the globe alone would be misleading. */
export function Notice() {
  const { status, link, booted, closed } = useParts("status", "link", "booted", "closed"), past = usePast();
  useTick(1000);
  if (!booted || past) return null;
  if (closed) return <div className="notice bad" role="status"><b>Live viewing is closed until {new Date(closed.until).toLocaleDateString("en-GB", { day: "numeric", month: "long" })}</b><span>This free site can be open for {closed.hours} hours in any 31 days, and they are used up. Aircraft still on screen are at their last known positions.</span></div>;
  if (link.state === "lost" && link.attempts > 2) return <div className="notice bad" role="status"><b>Lost contact with the server</b><span>Trying again automatically. Aircraft on screen are at their last known positions.</span></div>;
  if (!status || status.tracked) return null;
  const active = status.sources.filter((s) => s.state !== "off"), kind = active.find((s) => s.needsKey)?.needsKey;
  if (!active.some((s) => s.state === "down" || s.state === "limited")) return null;
  return (
    <div className="notice bad" role="status">
      <b>No live positions are arriving</b>
      <span>The globe stays empty rather than showing made-up traffic. Retrying automatically.</span>
      <ul>{active.map((s) => <li key={s.id}><i className={`dot ${s.state}`} />{s.label}: {s.detail}</li>)}</ul>
      {kind && <KeyForm kind={kind} />}
    </div>
  );
}
