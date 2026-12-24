import { useEffect, useMemo, useState, type ReactNode } from "react";
import { DEG, distanceKm } from "../../shared/geo.ts";
import { CATEGORY_LABEL, FLAG_EMERGENCY, FLAG_GEO_ALT, FLAG_GROUND, FLAG_MLAT, SOURCE_LABEL, icaoHex, type Metar, type TrackResponse } from "../../shared/protocol.ts";
import type { Plane } from "../engine/aircraft.ts";
import { CATEGORY_HEX } from "../engine/palette.ts";
import { airlineOf, airportCode, flightNumber, loadRunways, ref, typeName, type Airport } from "../net/reference.ts";
import { api } from "../net/api.ts";
import { RECORDING } from "../net/edition.ts";
import { get, set, useParts, usePast } from "../state.ts";
import { Field, Icon, IconButton, ago, altitude, climb, distance, duration, engine, fmt, speed, useTick, useWidth, utc } from "./bits.tsx";

const SQUAWKS: Record<string, string> = { "7500": "Unlawful interference", "7600": "Radio failure", "7700": "General emergency" };

function phase(p: Plane, toGo: number | null): string {
  if (p.flags & FLAG_GROUND) return (p.gs ?? 0) > 4 ? "Moving on the ground" : "On the ground";
  if ((p.vr ?? 0) > 400) return "Climbing";
  if ((p.vr ?? 0) < -400) return toGo !== null && toGo < 80 ? "On approach" : "Descending";
  return (p.alt ?? 0) > 20000 ? "Cruising" : "In flight";
}

/** Loads the details that are not part of the live stream. */
function useDetail(icao: number, callsign: string) {
  const [photo, setPhoto] = useState<{ src: string; link: string; photographer: string } | null>(null);
  const hex = icao & 0x1000000 ? `~${icaoHex(icao)}` : icaoHex(icao);
  useEffect(() => {
    const stop = new AbortController();
    const opt = { signal: stop.signal };
    setPhoto(null);
    const q = new URLSearchParams();
    const p = engine().planes.get(icao);
    if (get().playback.on && p) { q.set("lat", String(p.lat)); q.set("lon", String(p.lon)); q.set("callsign", p.callsign); }
    const detail = () => api(`/api/aircraft/${hex}?${q}`, opt).then((r) => (r.ok ? r.json() : null)).then((d) => { if (get().selected === icao) set({ detail: d }); }, () => {});
    const track = () => api(`/api/aircraft/${hex}/track`, opt).then((r) => (r.ok ? r.json() : null)).then((t) => { if (get().selected === icao) set({ track: t, trackPending: false }); }, () => { if (!stop.signal.aborted) set({ trackPending: false }); });
    set({ trackPending: true });
    void detail();
    void track();
    // Asked from the browser, which is how Planespotters offers this API to web pages.
    if (icao < 0x1000000 && !RECORDING)
      fetch(`https://api.planespotters.net/pub/photos/hex/${hex}`, { ...opt, referrerPolicy: "origin" }).then((r) => (r.ok ? r.json() : null)).then((r) => { const f = r?.photos?.[0]; if (f) setPhoto({ src: (f.thumbnail_large ?? f.thumbnail).src, link: f.link, photographer: f.photographer }); }, () => {});
    const a = setInterval(detail, 5000), b = setInterval(track, 20000);
    return () => { stop.abort(); clearInterval(a); clearInterval(b); };
  }, [icao, callsign]);
  return [photo, setPhoto] as const;
}

export function AircraftPanel({ icao }: { icao: number }) {
  useTick(400);
  const { detail, following, track, trackPending } = useParts("detail", "following", "track", "trackPending"), past = usePast();
  const p = engine().planes.get(icao);
  const [photo, setPhoto] = useDetail(icao, p?.callsign ?? "");
  if (!p)
    return (
      <Shell title={icaoHex(icao).toUpperCase()} subtitle="Signal lost">
        <p className="lead">{past ? "This aircraft is not in the recording at this moment." : "No position has been received for a while, so it is no longer on the map. It may have landed or flown out of receiver range."}</p>
      </Shell>
    );
  const now = engine().now(), w = engine().whereIs(p), lat = w.lat / DEG, lon = w.lon / DEG;
  const airline = airlineOf(p.callsign), number = flightNumber(p.callsign);
  const o = ref.airports[p.origin], d = ref.airports[p.dest];
  const reg = detail?.icao === icaoHex(icao) ? detail.registry : null;
  const live = (!past && detail?.live) || null;
  const flown = o ? distanceKm(o.lat, o.lon, lat, lon) : null, toGo = d ? distanceKm(lat, lon, d.lat, d.lon) : null;
  const air = !(p.flags & FLAG_GROUND);
  const eta = air && toGo !== null && p.gs && p.gs > 120 ? now + (toGo / (p.gs * 1.852)) * 3_600_000 : null;
  const departed = departure(track, o);
  const type = ref.types[p.type];
  const age = (now - p.fix) / 1000;
  const chain = detail?.route && detail.route.chain.length > 2 ? detail.route.chain.map((i) => airportCode(ref.airports[i])).join(" \u2192 ") : null;
  const num = (k: string) => (typeof live?.[k] === "number" ? (live[k] as number) : null);
  const v = <T,>(x: T | null, f: (x: T) => [string, string]) => (x === null ? { value: null } : (([value, unit]) => ({ value, unit }))(f(x)));

  return (
    <Shell
      title={p.callsign || p.reg || icaoHex(icao).toUpperCase()}
      subtitle={airline?.name ?? reg?.operator ?? CATEGORY_LABEL[p.category]}
      color={CATEGORY_HEX[p.category]}
      badge={number && number !== p.callsign ? number : undefined}
    >
      {p.flags & FLAG_EMERGENCY ? <p className="alert">{p.squawk && SQUAWKS[p.squawk] ? `Squawking ${p.squawk}: ${SQUAWKS[p.squawk].toLowerCase()}` : "Emergency status broadcast"}</p> : null}
      {photo && <figure><img src={photo.src} alt={`${p.reg || "Aircraft"} photographed by ${photo.photographer}`} onError={() => setPhoto(null)} /><figcaption><a href={photo.link} target="_blank" rel="noreferrer">Photo: {photo.photographer}, Planespotters.net</a></figcaption></figure>}

      <div className="journey">
        <Stop a={o} label="From" /><Stop a={d} label="To" right />
        {o && d && flown !== null && toGo !== null ? (
          <div className="progress" style={{ "--p": flown / Math.max(1, flown + toGo) } as React.CSSProperties}><i /><Icon name="plane" size={16} /></div>
        ) : <p>{p.callsign ? "No published route matches this callsign and position." : "Without a callsign the route cannot be looked up."}</p>}
      </div>

      <div className="actions">
        <button type="button" className={`follow${following ? " on" : ""}`} onClick={() => engine().follow(!following)}><Icon name="target" size={17} />{following ? "STOP FOLLOWING" : "FOLLOW AIRCRAFT"}</button>
        {o && d && <button type="button" onClick={() => engine().showRoute()}><Icon name="route" size={17} />Show route</button>}
      </div>

      <Section title={RECORDING ? "Flight data" : "Live flight data"} note={past ? "Recorded" : age > 90 ? `Delayed, ${ago(age * 1000).replace(" ago", " old")}` : undefined}>
        <Field label={p.flags & FLAG_GEO_ALT ? "Altitude (GPS)" : "Altitude"} {...(air ? v(w.altFt, altitude) : { value: "On the ground" })} />
        <Field label="Ground speed" {...v(p.gs, speed)} />
        <Field label="Track" value={p.track === null ? null : `${String(Math.round(p.track) % 360).padStart(3, "0")}\u00b0`} />
        <Field label="Vertical speed" {...v(air ? p.vr : null, climb)} />
        <Field label="Latitude" value={`${Math.abs(lat).toFixed(4)}\u00b0 ${lat < 0 ? "S" : "N"}`} />
        <Field label="Longitude" value={`${Math.abs(lon).toFixed(4)}\u00b0 ${lon < 0 ? "W" : "E"}`} />
        <Field label="Squawk" value={p.squawk} />
        <Field label="Last position" value={past ? `${utc(p.fix, true)} UTC` : ago(age * 1000)} hint="Between fixes the marker moves along the last reported track and speed" />
        <Field wide label="Position source" value={`${SOURCE_LABEL[p.source]}${p.flags & FLAG_MLAT ? ", multilateration" : ""}${w.coasting ? (past ? ", held at the last one received" : ", held at last estimate") : ""}`} />
      </Section>

      <Altitude track={track} pending={trackPending} now={now} />

      <Section title="Flight">
        <Field label="Flight number" value={number} hint="Derived from the callsign" />
        <Field label="Callsign" value={p.callsign || null} />
        <Field label="Airline" value={airline?.name} wide />
        <Field label="Status" value={phase(p, toGo)} hint="Worked out from speed, height and climb rate" />
        <Field label="Departed" value={departed ? `${utc(departed)} UTC` : null} hint="First airborne position received near the origin" />
        <Field label="Estimated arrival" value={eta ? `${utc(eta)} UTC` : null} hint="Remaining great-circle distance at the current ground speed" />
        <Field label="Scheduled times" value={null} hint="None of the open data sources publishes schedules" />
      </Section>

      <Section title="Journey">
        <Field wide label="Departure point" value={o ? `${o.name} (${o.icao})` : null} />
        <Field wide label="Destination" value={d ? `${d.name} (${d.icao})` : null} />
        {chain && <Field wide label="Full routing" value={chain} />}
        <Field label="Route length" {...v(o && d ? distanceKm(o.lat, o.lon, d.lat, d.lon) : null, distance)} hint="Great circle" />
        <Field label="Flown" {...v(flown, distance)} hint="Straight-line distance from the origin" />
        <Field label="Remaining" {...v(toGo, distance)} />
        <Field label="Time airborne" value={departed && air ? duration(now - departed) : null} />
        {o && d && <p className="fine">Route from the community-maintained VRS database, checked against the aircraft&rsquo;s position. The dashed line is a great-circle estimate, not the filed plan.</p>}
      </Section>

      <Section title="Aircraft">
        <Field label="Manufacturer" value={type?.maker ?? reg?.manufacturer} />
        <Field label="Model" value={type?.model ?? reg?.model} />
        <Field label="Registration" value={p.reg || reg?.reg} />
        <Field label="ICAO address" value={`${p.icao & 0x1000000 ? "~" : ""}${icaoHex(icao).toUpperCase()}`} />
        <Field label="Type code" value={p.type} />
        <Field label="Category" value={CATEGORY_LABEL[p.category]} />
        <Field label="Built" value={reg?.year} />
        <Field label="Wake class" value={type ? ({ L: "Light", M: "Medium", H: "Heavy", J: "Super", "L/M": "Light or medium" }[type.wake] ?? type.wake) : null} />
        <Field wide label="Operator" value={reg?.operator || airline?.name || (detail?.privacy ? "Withheld (privacy listing)" : p.category === 2 ? "Private owners are not shown" : null)} />
      </Section>

      {live && ["nav_altitude_mcp", "mach", "ias", "true_heading", "wd", "oat"].some((k) => num(k) !== null) && (
        <Section title="Avionics broadcast">
          {num("nav_altitude_mcp") !== null && <Field label="Selected altitude" {...v(num("nav_altitude_mcp"), altitude)} />}
          {num("mach") !== null && <Field label="Mach" value={num("mach")!.toFixed(3)} />}
          {num("ias") !== null && <Field label="Indicated airspeed" {...v(num("ias"), speed)} />}
          {num("true_heading") !== null && <Field label="True heading" value={`${Math.round(num("true_heading")!)}\u00b0`} />}
          {num("wd") !== null && num("ws") !== null && <Field label="Wind" value={`${num("wd")}\u00b0 at ${speed(num("ws")!).join(" ")}`} />}
          {num("oat") !== null && <Field label="Outside air" value={num("oat")} unit={"\u00b0C"} />}
        </Section>
      )}
    </Shell>
  );
}

/** Take-off time, only when the track really starts at the origin. */
function departure(track: TrackResponse | null, o: Airport | undefined): number | null {
  const pts = track?.points;
  if (!pts?.length || !o) return null;
  const i = pts.findIndex((q) => !q.ground);
  if (i < 0) return null;
  const q = pts[i];
  return distanceKm(q.lat, q.lon, o.lat, o.lon) < 25 && (pts[0].ground || (q.alt ?? 1e9) < 6000) ? q.t : null;
}

function Stop({ a, label, right }: { a: Airport | undefined; label: string; right?: boolean }) {
  return (
    <button type="button" className={`stop${right ? " right" : ""}`} disabled={!a} onClick={() => a && engine().openAirport(a, true)}>
      <small>{label}</small><b>{a ? airportCode(a) : "\u2014"}</b><span>{a ? a.city || a.name : "Unknown"}</span>
    </button>
  );
}

function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return <section><h3>{title}{note && <span>{note}</span>}</h3><dl>{children}</dl></section>;
}

function Shell({ title, subtitle, badge, color, children }: { title: string; subtitle?: string; badge?: string; color?: string; children: ReactNode }) {
  return (
    <aside className="detail panel" style={{ "--accent": color ?? "#5fdcff" } as React.CSSProperties} aria-label={title}>
      <header><div><h2>{title}{badge && <span>{badge}</span>}</h2>{subtitle && <p>{subtitle}</p>}</div><IconButton icon="close" label="Close panel (Esc)" onClick={() => engine().select(null)} /></header>
      <div className="scroll">{children}</div>
    </aside>
  );
}

/** Altitude over the flight so far, from received positions only. */
function Altitude({ track, pending, now }: { track: TrackResponse | null; pending: boolean; now: number }) {
  const [el, width] = useWidth<HTMLDivElement>();
  const [at, setAt] = useState<number | null>(null);
  const pts = useMemo(() => (track?.points ?? []).filter((q) => q.t <= now && (q.alt !== null || q.ground)).map((q) => ({ t: q.t, alt: q.ground ? 0 : q.alt! })), [track, Math.floor(now / 5000)]);
  if (pts.length < 3 || pts.at(-1)!.t - pts[0].t < 60_000)
    return <section><h3>Altitude profile</h3><p className="fine">{pending && !track ? "Loading the track so far." : "Not enough positions received yet to draw a profile."}</p></section>;
  const H = 92, L = 40, B = 18, T = 8, t0 = pts[0].t, t1 = pts.at(-1)!.t;
  const step = [2000, 5000, 10000, 15000].find((s) => Math.max(...pts.map((q) => q.alt)) <= s * 3) ?? 20000, top = step * 3;
  const x = (t: number) => L + ((t - t0) / (t1 - t0)) * Math.max(1, width - L - 6), y = (a: number) => T + (1 - Math.min(a, top) / top) * (H - T - B);
  // A silence longer than 20 minutes breaks the line: nothing was received there.
  const runs: (typeof pts)[] = [[]];
  pts.forEach((q, i) => { if (i && q.t - pts[i - 1].t > 20 * 60_000) runs.push([]); runs.at(-1)!.push(q); });
  const line = (r: typeof pts) => r.map((q, i) => `${i ? "L" : "M"}${x(q.t).toFixed(1)} ${y(q.alt).toFixed(1)}`).join("");
  const near = at === null ? null : pts.reduce((b, q) => (Math.abs(x(q.t) - at) < Math.abs(x(b.t) - at) ? q : b));
  const label = (a: number) => (get().settings.units === "metric" ? `${fmt((a * 0.3048) / 1000, 1)} km` : a ? `${a / 1000}k ft` : "0");
  return (
    <section>
      <h3>Altitude profile<span>{track!.sources.join(" and ")}</span></h3>
      <div className="chart" ref={el} onPointerMove={(e) => setAt(e.clientX - e.currentTarget.getBoundingClientRect().left)} onPointerLeave={() => setAt(null)}>
        <svg width={width} height={H} role="img" aria-label={`Altitude from ${utc(t0)} to ${utc(t1)} UTC, now ${fmt(pts.at(-1)!.alt)} feet`}>
          {[0, 1, 2, 3].map((k) => <g key={k}><line x1={L} x2={width - 6} y1={y(k * step)} y2={y(k * step)} className="grid" /><text x={L - 6} y={y(k * step) + 3} textAnchor="end">{label(k * step)}</text></g>)}
          {runs.filter((r) => r.length > 1).map((r, i) => <g key={i}><path d={`${line(r)}L${x(r.at(-1)!.t).toFixed(1)} ${y(0)}L${x(r[0].t).toFixed(1)} ${y(0)}Z`} className="area" /><path d={line(r)} className="line" /></g>)}
          <text x={L} y={H - 4}>{utc(t0)}</text><text x={width - 6} y={H - 4} textAnchor="end">{utc(t1)} UTC</text>
          {near && <g><line x1={x(near.t)} x2={x(near.t)} y1={T} y2={H - B} className="cross" /><circle cx={x(near.t)} cy={y(near.alt)} r="4" /></g>}
        </svg>
        {near && <output style={{ left: Math.min(Math.max(x(near.t), 60), width - 60) }}>{altitude(near.alt).join(" ")}<small>{utc(near.t)} UTC</small></output>}
      </div>
    </section>
  );
}

/** Reports arrive in statute miles whatever the station; most of the world thinks in kilometres. */
function visibility(vis: string): { value: string | null; unit?: string } {
  const mi = parseFloat(vis);
  if (!Number.isFinite(mi)) return { value: null };
  const km = mi * 1.609344;
  return { value: `${fmt(km, km < 5 ? 1 : 0)}${vis.includes("+") ? " or more" : ""}`, unit: "km" };
}

export function AirportPanel({ index }: { index: number }) {
  useTick(2000);
  const a = ref.airports[index];
  const [wx, setWx] = useState<{ metar: Metar | null; taf: string } | "error" | null>(null);
  const [, ready] = useState(0);
  useEffect(() => {
    setWx(null);
    const stop = new AbortController();
    api(`/api/weather/airport/${a.icao}`, { signal: stop.signal }).then((r) => (r.ok ? r.json() : Promise.reject(r.status))).then(setWx, () => { if (!stop.signal.aborted) setWx("error"); });
    void loadRunways().then(() => ready((n) => n + 1));
    return () => stop.abort();
  }, [index]);
  const arrivals: { p: Plane; km: number }[] = [], departures: typeof arrivals = [], onField: Plane[] = [];
  for (const p of engine().planes.values()) {
    const here = p.flags & FLAG_GROUND && Math.abs(p.lat - a.lat) < 0.06 && Math.abs(p.lon - a.lon) < 0.12;
    if (here) onField.push(p);
    else if (p.dest === index) arrivals.push({ p, km: distanceKm(p.lat, p.lon, a.lat, a.lon) });
    else if (p.origin === index) departures.push({ p, km: distanceKm(p.lat, p.lon, a.lat, a.lon) });
  }
  arrivals.sort((x, y) => x.km - y.km);
  departures.sort((x, y) => x.km - y.km);
  const m = wx && wx !== "error" ? wx.metar : null;
  const runways = ref.runways?.[index] ?? [];
  return (
    <Shell title={airportCode(a)} badge={a.iata ? a.icao : undefined} subtitle={a.name}>
      <p className="lead">{[a.city, ref.countries[a.country]].filter(Boolean).join(", ")}</p>
      <div className="actions"><button type="button" onClick={() => engine().openAirport(a, true)}><Icon name="target" size={17} />Zoom to airport</button></div>
      <Section title={RECORDING ? "Traffic at this moment" : "Traffic now"}>
        <Field label="Inbound" value={fmt(arrivals.length)} /><Field label="Outbound" value={fmt(departures.length)} /><Field label="On the ground" value={fmt(onField.length)} hint="Only aircraft whose transponder is on and within receiver range" />
      </Section>
      <Flights title="Next to arrive" list={arrivals} other={(p) => ref.airports[p.origin]} arrow="from" />
      <Flights title="Just departed" list={departures} other={(p) => ref.airports[p.dest]} arrow="to" />
      <Section title="Weather" note={m ? `${utc(m.t)} UTC` : undefined}>
        {wx === null ? <p className="fine">Loading the latest report.</p> : wx === "error" ? <p className="fine">The weather service is not answering. Try again in a minute.</p> : !m ? <p className="fine">This airport does not publish a weather report.</p> : <>
          <Field label="Conditions" value={{ VFR: "Good (VFR)", MVFR: "Marginal (MVFR)", IFR: "Poor (IFR)", LIFR: "Very poor (LIFR)" }[m.cat] ?? null} />
          <Field label="Wind" value={m.wspd === null ? null : m.wspd === 0 ? "Calm" : `${m.wdir ? `${String(m.wdir).padStart(3, "0")}\u00b0` : "Variable"} at ${speed(m.wspd).join(" ")}${m.gust ? `, gusts ${speed(m.gust)[0]}` : ""}`} />
          <Field label="Temperature" value={m.temp === null ? null : fmt(m.temp)} unit={"\u00b0C"} />
          <Field label="Pressure" value={m.qnh} unit="hPa" />
          <Field label="Visibility" {...visibility(m.vis)} />
          <Field label="Cloud" value={m.clouds || "None reported"} />
          <pre>{m.raw}</pre>{wx.taf && <pre>{wx.taf}</pre>}</>}
      </Section>
      <Section title="Airport">
        <Field label="Elevation" value={altitude(a.elev)[0]} unit={altitude(a.elev)[1]} />
        <Field label="Position" value={`${Math.abs(a.lat).toFixed(3)}\u00b0${a.lat < 0 ? "S" : "N"} ${Math.abs(a.lon).toFixed(3)}\u00b0${a.lon < 0 ? "W" : "E"}`} />
        {runways.map((r) => <Field key={r[6] + r[7]} label={`Runway ${r[6]}/${r[7]}`} value={altitude(r[4])[0]} unit={altitude(r[4])[1]} />)}
        {!runways.length && <p className="fine">No runway survey data for this airport.</p>}
      </Section>
    </Shell>
  );
}

function Flights({ title, list, other, arrow }: { title: string; list: { p: Plane; km: number }[]; other: (p: Plane) => Airport | undefined; arrow: string }) {
  if (!list.length) return null;
  return (
    <section><h3>{title}</h3><ul className="flights">
      {list.slice(0, 6).map(({ p, km }) => <li key={p.icao}><button type="button" onClick={() => engine().select(p.icao, true)}><i style={{ background: CATEGORY_HEX[p.category] }} /><b>{p.callsign}</b><span title={typeName(p.type)}>{arrow} {other(p) ? airportCode(other(p)!) : "unknown"}</span><em>{distance(km).join(" ")}</em></button></li>)}
    </ul></section>
  );
}
