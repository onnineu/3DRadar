import {
  type Aircraft, type Identity, type Position, Category, Icon, Source, U16_NONE,
  FLAG_GROUND, FLAG_NON_ICAO, FLAG_PRIVACY, icaoHex,
} from "../shared/protocol.ts";
import { distanceKm } from "../shared/geo.ts";
import { classify } from "./classify.ts";
import { config } from "./config.ts";
import { lookupRegistry, resolveRoute } from "./reference.ts";

/** One observation from one source, before fusion. Missing values are null, never guessed. */
export interface Observation {
  icao: number;
  nonIcao: boolean;
  source: Source;
  fix: number;
  lat: number;
  lon: number;
  alt: number | null;
  gs: number | null;
  track: number | null;
  vr: number | null;
  squawk: string | null;
  flags: number;
  callsign: string;
  reg: string;
  type: string;
  emitter: string;
  military: boolean;
  privacy: boolean;
  extra: Record<string, number | string> | null;
}

export interface Tracked extends Aircraft {
  emitter: string;
  military: boolean;
  extra: Record<string, number | string> | null;
  extraAt: number;
  posRev: number;
  idRev: number;
  routeAt: number;
  /** Flat [t, lat, lon, alt|NaN, ground] tuples of positions this server has seen. */
  trail: number[];
}

const AIR_TTL = 15 * 60_000;
const GROUND_TTL = 5 * 60_000;
const ROUTE_RECHECK = 3 * 60_000;
const TRAIL_STRIDE = 5;
const TRAIL_MAX = config.trailPoints * TRAIL_STRIDE;

export class Store {
  readonly aircraft = new Map<number, Tracked>();
  private rev = 1;
  private removedLog: { rev: number; icao: number }[] = [];
  lastUpdate: number | null = null;

  get revision() { return this.rev; }

  ingest(list: Observation[]): number {
    const now = Date.now();
    let accepted = 0;
    this.rev++;
    for (const o of list) {
      const ttl = o.flags & FLAG_GROUND ? GROUND_TTL : AIR_TTL;
      if (now - o.fix > ttl || o.fix > now + 10_000) continue;
      const cur = this.aircraft.get(o.icao);
      // Newest fix wins, whichever network it came from. Sub-second differences are clock noise.
      if (cur && o.fix <= cur.fix + 500) {
        this.fillIdentity(cur, o);
        continue;
      }
      if (cur && this.impossible(cur, o)) continue;
      const a = cur ?? this.create(o);
      const wasGround = (a.flags & FLAG_GROUND) !== 0;
      a.lat = o.lat;
      a.lon = o.lon;
      a.fix = o.fix;
      a.source = o.source;
      a.alt = o.alt;
      a.gs = o.gs;
      a.track = o.track ?? (o.gs !== null && o.gs < 5 ? a.track : null);
      a.vr = o.vr;
      a.squawk = o.squawk ?? a.squawk;
      a.flags = o.flags | (o.nonIcao ? FLAG_NON_ICAO : 0) | (o.privacy || a.flags & FLAG_PRIVACY ? FLAG_PRIVACY : 0);
      if (o.extra) { a.extra = o.extra; a.extraAt = o.fix; }
      a.posRev = this.rev;
      this.fillIdentity(a, o);
      this.refreshRoute(a, now);
      this.appendTrail(a, wasGround);
      accepted++;
    }
    if (accepted) this.lastUpdate = now;
    return accepted;
  }

  private create(o: Observation): Tracked {
    const reg = o.nonIcao ? null : lookupRegistry(icaoHex(o.icao));
    const a: Tracked = {
      icao: o.icao, lat: 0, lon: 0, fix: 0, alt: null, gs: null, track: null, vr: null, squawk: null,
      source: o.source, flags: reg?.privacy ? FLAG_PRIVACY : 0, callsign: "", reg: reg?.reg ?? "", type: reg?.type ?? "",
      category: Category.Other, icon: Icon.Airliner, origin: U16_NONE, dest: U16_NONE,
      emitter: "", military: reg?.military ?? false, extra: null, extraAt: 0, posRev: 0, idRev: this.rev, routeAt: 0, trail: [],
    };
    this.aircraft.set(o.icao, a);
    return a;
  }

  private fillIdentity(a: Tracked, o: Observation) {
    const callsign = o.callsign || a.callsign;
    const reg = o.reg || a.reg;
    const type = o.type || a.type;
    const emitter = o.emitter || a.emitter;
    const military = a.military || o.military;
    if (a.idRev !== this.rev && callsign === a.callsign && reg === a.reg && type === a.type && emitter === a.emitter && military === a.military) return;
    if (callsign !== a.callsign) a.routeAt = 0;
    Object.assign(a, { callsign, reg, type, emitter, military });
    Object.assign(a, classify(a));
    a.idRev = this.rev;
  }

  private refreshRoute(a: Tracked, now: number) {
    if (now - a.routeAt < ROUTE_RECHECK) return;
    a.routeAt = now;
    const r = a.callsign ? resolveRoute(a.callsign, a.lat, a.lon, a.track) : null;
    const origin = r?.plausible ? r.chain[r.leg] : U16_NONE;
    const dest = r?.plausible ? r.chain[r.leg + 1] : U16_NONE;
    if (origin !== a.origin || dest !== a.dest) {
      a.origin = origin;
      a.dest = dest;
      a.idRev = this.rev;
    }
  }

  /** Reject single-sample position jumps no aircraft could fly (bad CPR decodes, address clashes). */
  private impossible(a: Tracked, o: Observation): boolean {
    const dt = (o.fix - a.fix) / 3_600_000;
    if (dt > 0.1) return false;
    return distanceKm(a.lat, a.lon, o.lat, o.lon) > 10 + dt * 2800;
  }

  private appendTrail(a: Tracked, wasGround: boolean) {
    const t = a.trail;
    const n = t.length;
    const ground = (a.flags & FLAG_GROUND) !== 0;
    if (n) {
      const dt = a.fix - t[n - TRAIL_STRIDE];
      const dAlt = Math.abs((a.alt ?? 0) - (Number.isNaN(t[n - 2]) ? (a.alt ?? 0) : t[n - 2]));
      if (dt < 12_000 || (dt < 60_000 && dAlt < 400 && ground === wasGround && this.straight(a))) return;
    }
    t.push(a.fix, a.lat, a.lon, a.alt ?? NaN, ground ? 1 : 0);
    if (t.length > TRAIL_MAX) t.splice(0, TRAIL_STRIDE * Math.ceil(config.trailPoints / 10));
  }

  private straight(a: Tracked): boolean {
    const t = a.trail, n = t.length;
    if (n < 2 * TRAIL_STRIDE || a.track === null) return true;
    const k = Math.cos((a.lat * Math.PI) / 180);
    const h1 = Math.atan2((t[n - 3] - t[n - 8]) * k, t[n - 4] - t[n - 9]);
    const h2 = Math.atan2((a.lon - t[n - 3]) * k, a.lat - t[n - 4]);
    return Math.abs(Math.sin(h2 - h1)) < 0.05;
  }

  prune() {
    const now = Date.now();
    this.rev++;
    for (const [icao, a] of this.aircraft)
      if (now - a.fix > (a.flags & FLAG_GROUND ? GROUND_TTL : AIR_TTL)) {
        this.aircraft.delete(icao);
        this.removedLog.push({ rev: this.rev, icao });
      }
    if (this.removedLog.length > 40000) this.removedLog.splice(0, 20000);
  }

  changedSince(rev: number): { positions: Position[]; identities: Identity[]; removed: number[] } {
    const positions: Position[] = [], identities: Identity[] = [];
    for (const a of this.aircraft.values()) {
      if (a.posRev > rev) positions.push(a);
      if (a.idRev > rev) identities.push(a);
    }
    const removed: number[] = [];
    for (let i = this.removedLog.length - 1; i >= 0 && this.removedLog[i].rev > rev; i--)
      if (!this.aircraft.has(this.removedLog[i].icao)) removed.push(this.removedLog[i].icao);
    return { positions, identities, removed };
  }

  stats() {
    const now = Date.now();
    const ages: number[] = [];
    let withRoute = 0;
    const bySource = [0, 0, 0, 0];
    for (const a of this.aircraft.values()) {
      ages.push(now - a.fix);
      bySource[a.source]++;
      if (a.origin !== U16_NONE) withRoute++;
    }
    ages.sort((x, y) => x - y);
    const q = (p: number) => (ages.length ? Math.round(ages[Math.min(ages.length - 1, Math.floor(ages.length * p))] / 1000) : null);
    return { tracked: this.aircraft.size, withRoute, medianAge: q(0.5), p95Age: q(0.95), bySource };
  }
}
