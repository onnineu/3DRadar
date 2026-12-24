import assert from "node:assert/strict";
import { test } from "node:test";
import { Category, FLAG_EMERGENCY, FLAG_GEO_ALT, FLAG_GROUND, FLAG_MLAT, FLAG_NON_ICAO, Source } from "../shared/protocol.ts";
import "../server/reference-node.ts";
import { classify, worldTypes } from "../server/classify.ts";
import { airports, lookupRegistry, normaliseCallsign, resolveRoute } from "../server/reference.ts";
import { parseStates } from "../server/sources/opensky.ts";
import { parseReadsb } from "../server/sources/readsb.ts";
import { Store } from "../server/store.ts";
import { parseMetars, parseSigmets } from "../server/weather.ts";

const now = Date.now();
const ac = (o: object) => ({ hex: "461f2a", type: "adsb_icao", flight: "FIN5    ", r: "OH-LWA", t: "A359", alt_baro: 36000, gs: 480, track: 280, baro_rate: 0, lat: 61, lon: 20, seen_pos: 2.5, category: "A5", ...o });

test("readsb feed: units, ages and gaps", () => {
  const [a] = parseReadsb({ now, ac: [ac({})] }, Source.AdsbLol);
  assert.equal(a.fix, now - 2500);
  assert.equal(a.callsign, "FIN5");
  assert.equal(parseReadsb({ now: now / 1000, aircraft: [ac({})] }, Source.AdsbFi)[0].fix, now - 2500, "seconds are recognised");
  const [bare] = parseReadsb({ now, ac: [{ hex: "abc123", lat: 1, lon: 2, seen_pos: 0 }] }, Source.AdsbLol);
  assert.deepEqual([bare.alt, bare.gs, bare.track, bare.vr, bare.squawk], [null, null, null, null, null]);
});

test("readsb feed: flags and things that are not aircraft", () => {
  const list = parseReadsb({ now, ac: [
    ac({ hex: "~2a0001", type: "tisb_other" }), ac({ hex: "1", alt_baro: "ground" }), ac({ hex: "2", squawk: "7700" }), ac({ hex: "3", alt_baro: undefined, alt_geom: 1200 }),
    ac({ hex: "4", category: "C2" }), ac({ hex: "5", t: "TWR" }), ac({ hex: "6", lat: undefined }), ac({ hex: "7", squawk: "99x" }),
  ] }, Source.AdsbLol);
  assert.deepEqual(list.map((a) => a.icao), [0x12a0001, 1, 2, 3, 7]);
  assert.ok(list[0].nonIcao && list[0].flags & FLAG_MLAT);
  assert.ok(list[1].flags & FLAG_GROUND && list[1].vr === null);
  assert.ok(list[2].flags & FLAG_EMERGENCY);
  assert.ok(list[3].flags & FLAG_GEO_ALT && list[3].alt === 1200);
  assert.equal(list[4].squawk, null);
});

test("OpenSky states convert from metric", () => {
  const t = Math.floor(now / 1000);
  const [a, none] = [parseStates({ time: t, states: [["461f2a", "FIN5    ", "Finland", t - 3, t, 20, 61, 10972.8, false, 246.93, 280, -5.08, null, 11200, "2000", false, 0, 6]] })[0], parseStates({ time: t, states: null })];
  assert.equal(Math.round(a.alt!), 36000);
  assert.equal(Math.round(a.gs!), 480);
  assert.equal(Math.round(a.vr!), -1000);
  assert.equal(a.fix, (t - 3) * 1000);
  assert.equal(none.length, 0);
});

test("fusion keeps the newest fix and never goes back in time", () => {
  const store = new Store();
  const at = (age: number, lat: number, src: Source) => parseReadsb({ now, ac: [ac({ seen_pos: age, lat })] }, src);
  store.ingest(at(10, 61, Source.AdsbLol));
  store.ingest(at(30, 60.9, Source.AirplanesLive));
  assert.equal(store.aircraft.get(0x461f2a)!.lat, 61);
  store.ingest(at(1, 61.01, Source.AirplanesLive));
  assert.equal(store.aircraft.get(0x461f2a)!.lat, 61.01);
  assert.equal(store.aircraft.get(0x461f2a)!.source, Source.AirplanesLive);
  store.ingest(at(3600, 10, Source.AdsbFi));
  assert.equal(store.aircraft.get(0x461f2a)!.lat, 61.01, "hour-old data is ignored");
  assert.equal(new Store().ingest(at(3600, 10, Source.AdsbFi)), 0);
});

test("a non-ICAO address stays separate from the real one", () => {
  const store = new Store();
  store.ingest(parseReadsb({ now, ac: [ac({}), ac({ hex: "~461f2a", lat: 10 })] }, Source.AdsbLol));
  assert.equal(store.aircraft.size, 2);
  assert.ok(store.aircraft.get(0x1461f2a)!.flags & FLAG_NON_ICAO);
});

test("categories", () => {
  const c = (callsign: string, type: string, extra = {}) => classify({ callsign, type, reg: "", emitter: "", military: false, ...extra }).category;
  assert.equal(c("FIN5", "A359"), Category.Commercial);
  assert.equal(c("FDX123", "B77L"), Category.Cargo);
  assert.equal(c("N123AB", "C172"), Category.Private);
  assert.equal(c("RCH412", "C17", { military: true }), Category.Military);
  assert.equal(c("", "EC35"), Category.Helicopter);
  assert.equal(c("", ""), Category.Other, "unknown stays unknown");
});

test("one request covers the airliners first, then the most common types", () => {
  const all = worldTypes(1000);
  assert.equal(all.length, 1000);
  assert.equal(new Set(all).size, all.length);
  for (const t of ["A20N", "B738", "A359", "AT76", "C172", "EC35"]) assert.ok(all.includes(t), t);
  assert.ok(!all.includes("GND"));
});

test("routes come from the table only when they fit the position", () => {
  const code = (i: number) => airports[i][0];
  const near = resolveRoute("FIN5", 62, 10, 285);
  assert.ok(near?.plausible, "over Norway on the way west");
  assert.equal(code(near!.chain[near!.leg]), "EFHK");
  const far = resolveRoute("FIN5", -34, 151, 90);
  assert.ok(!far?.plausible, "not believable over Sydney");
  assert.equal(resolveRoute("ZZZ99999", 0, 0, 0), null);
  assert.equal(normaliseCallsign("FIN005"), "FIN5");
});

test("the registry finds a known airframe", () => {
  const r = lookupRegistry("461f2a");
  if (r) assert.match(r.reg, /^OH-/);
  assert.equal(lookupRegistry("000000"), null);
});

test("METAR file", () => {
  const csv = `No errors\nraw_text,station_id,observation_time,latitude,longitude,temp_c,dewpoint_c,wind_dir_degrees,wind_speed_kt,wind_gust_kt,visibility_statute_mi,altim_in_hg,wx_string,sky_cover,cloud_base_ft_agl,sky_cover,cloud_base_ft_agl,flight_category\n"EFHK 241420Z 22012KT, 9999",EFHK,2026-12-24T14:20:00.000Z,60.32,24.97,-3,-5,220,12,,6+,29.92,-SN,BKN,1200,OVC,3000,MVFR\nBAD,XXXX,,,,,,,,,,,,,,,,\n`;
  const [m, ...rest] = parseMetars(csv);
  assert.equal(rest.length, 0, "stations without a position are dropped");
  assert.equal(m.raw, "EFHK 241420Z 22012KT, 9999");
  assert.deepEqual([m.temp, m.wdir, m.wspd, m.gust, m.qnh, m.cat, m.clouds], [-3, 220, 12, null, 1013, "MVFR", "BKN 1200 ft, OVC 3000 ft"]);
  assert.throws(() => parseMetars("<html>down</html>"));
});

test("SIGMETs drop expired and shapeless areas", () => {
  const t = now / 1000, coords = [{ lat: 1, lon: 2 }, { lat: 3, lon: 4 }, { lat: 5, lon: 6 }];
  const list = parseSigmets([{ isigmetId: 1, hazard: "TS", validTimeTo: t + 60, coords }, { isigmetId: 2, validTimeTo: t - 60, coords }, { isigmetId: 3, coords: coords.slice(1) }, { airSigmetId: 4, hazard: "TURB", coords: [coords, coords] }]);
  assert.deepEqual(list.map((s) => s.id), ["1", "4", "4"]);
  assert.deepEqual(list[0].ring, [2, 1, 4, 3, 6, 5]);
});
