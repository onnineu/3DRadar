import { useEffect, useMemo, useRef, useState } from "react";
import { icaoHex } from "../../shared/protocol.ts";
import type { Plane } from "../engine/aircraft.ts";
import { CATEGORY_HEX } from "../engine/palette.ts";
import { airlineOf, airportCode, flightNumber, ref, typeName, useReference, type Airport } from "../net/reference.ts";
import { normalizeText } from "../net/text.ts";
import { get } from "../state.ts";
import { Icon, app, engine, fmt } from "./bits.tsx";

interface Found { airports: Airport[]; planes: Plane[]; total: number; why: string }

/** Match against everything an aircraft or airport can be known by. */
export function find(query: string, planes: Iterable<Plane>): Found {
  const text = normalizeText(query.trim());
  const code = text.toUpperCase().replace(/[\s-]/g, "");
  const out: Found = { airports: [], planes: [], total: 0, why: "" };
  if (code.length < 2) return out;

  const words = text.split(/\s+/);
  const ap: { a: Airport; s: number }[] = [];
  for (const a of ref.airports) {
    let s = 0;
    if (a.iata === code || a.icao === code) s = 100;
    else if (code.length >= 3 && a.icao.startsWith(code)) s = 30 + a.size;
    else if (text.length >= 3 && words.every((w) => a.hay.includes(w))) s = 20 + a.size * 12 + (a.hay.startsWith(text) ? 8 : 0);
    if (s) ap.push({ a, s });
  }
  out.airports = ap.sort((x, y) => y.s - x.s).slice(0, 5).map((x) => x.a);

  // "AY5" is how passengers write FIN5: accept the ticket form too.
  const iata = /^([A-Z][A-Z0-9]|[0-9][A-Z])0*(\d{1,4}[A-Z]?)$/.exec(code);
  const asCallsign = new Set(iata ? (ref.iataAirline.get(iata[1]) ?? []).map((i) => i + iata[2]) : []);
  const airlineHits = new Set<string>();
  if (text.length >= 3) for (const [icao, [name]] of Object.entries(ref.airlines)) if (icao === code || normalizeText(name).includes(text)) airlineHits.add(icao);
  const typeHits = new Set<string>();
  for (const [t, d] of Object.entries(ref.types)) {
    const name = normalizeText(`${d.maker} ${d.model}`).replace(/[\s-]/g, "");
    if (t === code || (code.length >= 3 && name.includes(code.toLowerCase()))) typeHits.add(t);
  }
  const hits: { p: Plane; s: number }[] = [];
  for (const p of planes) {
    const reg = p.reg.replace(/-/g, "");
    let s = 0;
    if (p.callsign === code || asCallsign.has(p.callsign)) s = 100;
    else if (reg && reg === code) s = 96;
    else if (icaoHex(p.icao).toUpperCase() === code) s = 94;
    else if (code.length >= 3 && p.callsign.startsWith(code)) s = 70 - p.callsign.length;
    else if (code.length >= 3 && reg.startsWith(code)) s = 56;
    else if (typeHits.has(p.type)) s = p.type === code ? 48 : 44;
    else if (/^[A-Z]{3}\d/.test(p.callsign) && airlineHits.has(p.callsign.slice(0, 3))) s = 40;
    if (s) hits.push({ p, s });
  }
  hits.sort((a, b) => b.s - a.s || (a.p.callsign < b.p.callsign ? -1 : 1));
  out.total = hits.length;
  out.planes = hits.slice(0, 40).map((h) => h.p);
  return out;
}

export function Search() {
  const ready = useReference();
  const [q, setQ] = useState(""), [open, setOpen] = useState(false), [cursor, setCursor] = useState(0);
  const query = q;
  const box = useRef<HTMLDivElement>(null), input = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null);
  const found = useMemo<Found>(() => (ready && app.engine && open ? find(query, engine().planes.values()) : { airports: [], planes: [], total: 0, why: "" }), [query, ready, open]);
  const count = found.airports.length + found.planes.length;

  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "/" && !(e.target instanceof HTMLInputElement)) { e.preventDefault(); input.current?.focus(); } };
    const out = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    addEventListener("keydown", key);
    addEventListener("pointerdown", out);
    return () => { removeEventListener("keydown", key); removeEventListener("pointerdown", out); };
  }, []);
  useEffect(() => setCursor(0), [query]);
  useEffect(() => { list.current?.querySelector(".cursor")?.scrollIntoView({ block: "nearest" }); }, [cursor]);

  const choose = (i: number) => {
    const a = found.airports[i], p = found.planes[i - found.airports.length];
    if (a) engine().openAirport(a, true);
    else if (p) engine().select(p.icao, true);
    else return;
    setOpen(false);
    input.current?.blur();
  };
  const key = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") setCursor((c) => Math.min(count - 1, c + 1));
    else if (e.key === "ArrowUp") setCursor((c) => Math.max(0, c - 1));
    else if (e.key === "Enter") choose(cursor);
    else if (e.key === "Escape") { setOpen(false); input.current?.blur(); }
    else return;
    e.preventDefault();
  };
  const show = open && query.trim().length > 1;
  return (
    <div className="search" ref={box} role="search">
      <Icon name="search" size={16} />
      <input ref={input} value={q} placeholder="Flight, airline, registration, airport" aria-label="Search flights, airlines, registrations, aircraft models and airports" role="combobox" aria-expanded={show} aria-controls="results" autoComplete="off" spellCheck={false}
        onChange={(e) => { setQ(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)} onKeyDown={key} />
      {q ? <button type="button" aria-label="Clear search" onClick={() => { setQ(""); input.current?.focus(); }}><Icon name="close" size={14} /></button> : <kbd>/</kbd>}
      {show && (
        <div className="results panel" id="results" role="listbox" ref={list}>
          {found.airports.length > 0 && <h4>Airports</h4>}
          {found.airports.map((a, i) => (
            <button key={a.idx} type="button" role="option" aria-selected={cursor === i} className={cursor === i ? "cursor" : ""} onPointerEnter={() => setCursor(i)} onClick={() => choose(i)}>
              <b>{airportCode(a)}</b><span>{a.name}<small>{[a.city, ref.countries[a.country]].filter(Boolean).join(", ")}</small></span><em>{a.icao}</em>
            </button>
          ))}
          {found.planes.length > 0 && <h4>Aircraft<span>{found.total > found.planes.length ? `${found.planes.length} of ${fmt(found.total)}` : fmt(found.total)} {get().playback.on ? "found" : "tracked now"}</span></h4>}
          {found.planes.map((p, k) => {
            const i = k + found.airports.length, o = ref.airports[p.origin], d = ref.airports[p.dest], no = flightNumber(p.callsign);
            return (
              <button key={p.icao} type="button" role="option" aria-selected={cursor === i} className={cursor === i ? "cursor" : ""} onPointerEnter={() => setCursor(i)} onClick={() => choose(i)}>
                <i style={{ background: CATEGORY_HEX[p.category] }} /><span>{p.callsign || p.reg || icaoHex(p.icao).toUpperCase()}{no && <u>{no}</u>}<small>{[airlineOf(p.callsign)?.name, typeName(p.type) || p.type].filter(Boolean).join(", ") || "Type not known"}</small></span><em>{o && d ? `${airportCode(o)} \u2192 ${airportCode(d)}` : p.reg}</em>
              </button>
            );
          })}
          {count === 0 && <p>{ready ? `Nothing tracked right now matches \u201c${query.trim()}\u201d. The aircraft may be parked, out of receiver range, or not broadcasting.` : "Loading airports and airlines."}</p>}
        </div>
      )}
    </div>
  );
}
