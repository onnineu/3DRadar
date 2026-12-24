import { Category, Icon } from "../shared/protocol.ts";
import { airlines, types, typesByFleetSize } from "./reference.ts";

/**
 * Freight-only operators whose names do not say so. Everyone with "cargo", "freight" etc. in the
 * airline register is caught by CARGO_NAME, so this list stays short and checkable.
 */
const CARGO = new Set(
  ("FDX UPS GTI CLX CKS KFS KII ABW BOX GEC DHK BCS DHX DAE BDA AHK ABX ATN CSS CYZ YZR MPH TAY NPT ICL CJT AJT WGN NCR CLU SOO MAL AZG VDA ADB AMF WIG CFS CPT BVN KMI MAA CVK JDL GSS RUN MNB ACP").split(" "),
);
const CARGO_NAME = /cargo|freight|\bparcel\b/i;

const set = (s: string) => new Set(s.split(" "));
const HEAVY_TWIN = set("A306 A30B A310 A332 A333 A337 A338 A339 A359 A35K A3ST B762 B763 B764 B772 B77L B773 B77W B778 B779 B788 B789 B78X MD11 DC10 L101 IL86");
const QUAD = set("A342 A343 A345 A346 A388 A124 A225 B741 B742 B743 B744 B748 B74S B74R B74D BLCF B701 B703 DC85 DC86 DC87 IL62 IL76 IL96 C17 C5M K35R K35E E3TF E3CF E6 B52");
const AIRLINER = set(
  "A318 A319 A320 A321 A19N A20N A21N BCS1 BCS3 B712 B721 B722 B732 B733 B734 B735 B736 B737 B738 B739 B37M B38M B39M B3XM B752 B753 MD80 MD81 MD82 MD83 MD87 MD88 MD90 DC91 DC92 DC93 DC94 DC95 " +
  "E135 E145 E45X E170 E75S E75L E190 E195 E290 E295 CRJ1 CRJ2 CRJ7 CRJ9 CRJX F28 F70 F100 RJ70 RJ85 RJ1H B461 B462 B463 SU95 AJ27 C919 T134 T154 T204 YK40 YK42 A148 A158",
);
const REGIONAL_PROP = set("AT43 AT44 AT45 AT46 AT72 AT73 AT75 AT76 DH8A DH8B DH8C DH8D SF34 SB20 D328 JS31 JS32 JS41 SW4 B190 E110 E120 F27 F50 AN24 AN26 AN28 AN30 AN32 L410 CN35 C295 C27J C130 C30J A140 A400 L188 CVLT SH33 SH36 SC7 DHC7 MA60 Y12");

const FIGHTER = set("F14 F15 F16 F18 F18H F18S F22 F35 F4 F5 A10 EUFI RFAL TOR MIR2 MG29 SU27 SU30 SU35 HAWK T38 M346 L39 AV8B GRIF F104 F117 B1 B2 A4 ALPH M339 T45 TEX2 PC21 PC9 KT1 T6");

export const isAirliner = (t: string) => HEAVY_TWIN.has(t) || QUAD.has(t) || AIRLINER.has(t) || REGIONAL_PROP.has(t);

export interface ClassifyInput { callsign: string; reg: string; type: string; emitter: string; military: boolean }

const norm = (s: string) => s.replace(/[^A-Z0-9]/g, "");

export function classify(a: ClassifyInput): { category: Category; icon: Icon } {
  const shape = types[a.type]?.[2] ?? "";
  const kind = shape[0] ?? "";
  const engine = shape[2] ?? "";
  const engines = Number(shape[1]) || 0;
  const heli = kind === "H" || a.emitter === "A7";
  const code = a.callsign.slice(0, 3);
  const airline = /^[A-Z]{3}\d/.test(a.callsign) ? airlines[code] : undefined;
  const ownReg = a.reg !== "" && norm(a.callsign) === norm(a.reg);

  let icon: Icon;
  if (heli) icon = Icon.Helicopter;
  else if (a.type === "GLID" || a.emitter === "B1" || a.emitter === "B4") icon = Icon.Glider;
  else if (a.type === "BALL" || a.type === "SHIP" || a.emitter === "B2") icon = Icon.Balloon;
  else if (a.emitter === "B6" || a.type === "DRON" || a.type === "Q9" || a.type === "Q4") icon = Icon.Drone;
  else if (FIGHTER.has(a.type) || (a.emitter === "A6" && a.military)) icon = Icon.Fighter;
  else if (QUAD.has(a.type)) icon = Icon.FourEngine;
  else if (HEAVY_TWIN.has(a.type)) icon = Icon.Heavy;
  else if (AIRLINER.has(a.type)) icon = Icon.Airliner;
  else if (REGIONAL_PROP.has(a.type) || (engine === "T" && engines >= 2)) icon = Icon.Turboprop;
  else if (engine === "J") icon = Icon.BizJet;
  else if (kind) icon = Icon.Light;
  else if (a.emitter === "A5") icon = Icon.Heavy;
  else if (a.emitter === "A3" || a.emitter === "A4") icon = Icon.Airliner;
  else if (a.emitter === "A2") icon = Icon.BizJet;
  else if (a.emitter === "A1") icon = Icon.Light;
  else icon = airline ? Icon.Airliner : Icon.Light;

  let category: Category;
  if (a.military) category = Category.Military;
  else if (heli) category = Category.Helicopter;
  else if (icon === Icon.Glider || icon === Icon.Balloon || icon === Icon.Drone) category = Category.Other;
  else if (airline && (CARGO.has(code) || CARGO_NAME.test(airline[0]))) category = Category.Cargo;
  else if (icon === Icon.Fighter) category = Category.Military;
  else if (airline && !ownReg && (isAirliner(a.type) || !a.type || icon === Icon.Airliner)) category = Category.Commercial;
  else if (isAirliner(a.type) && !ownReg) category = Category.Commercial;
  else if (a.type || ownReg || a.emitter === "A1" || a.emitter === "A2") category = Category.Private;
  else category = Category.Other;
  return { category, icon };
}

/** The types that make up nearly the whole world fleet: every airliner, then the rest by how many are registered. */
export function worldTypes(limit: number): string[] {
  const airliners = [...HEAVY_TWIN, ...QUAD, ...AIRLINER, ...REGIONAL_PROP];
  const rest = typesByFleetSize().filter((t) => types[t] && /^[A-Z0-9]{2,4}$/.test(t) && !/^(GND|TWR|SERV)$/.test(t));
  return [...new Set([...airliners, ...rest])].slice(0, limit);
}
