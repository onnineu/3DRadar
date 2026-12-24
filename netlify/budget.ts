import type { ClosedMessage } from "../shared/protocol.ts";

const HOUR = 3_600_000, DAY = 24 * HOUR, WINDOW = 31;

export interface BudgetStore { load(): Promise<Record<string, number> | null>; save(days: Record<string, number>): Promise<unknown> }

/**
 * Netlify counts the time this server is awake against credits shared by every site of the account.
 * This keeps the total under a number of hours in any 31 days, so also in any billing month.
 */
export class Budget {
  private days: Record<string, number> = {};
  private since: number;

  private constructor(private store: BudgetStore, private hours: number, private now: () => number) { this.since = now() - performance.now(); }

  static async open(store: BudgetStore, hours: number, now = Date.now) {
    const b = new Budget(store, hours, now);
    b.days = (await store.load()) ?? {};
    return b;
  }

  private get used() { return this.recent().reduce((s, [, ms]) => s + ms, this.now() - this.since); }
  private recent() {
    const oldest = day(this.now() - (WINDOW - 1) * DAY);
    return Object.entries(this.days).filter(([d]) => d >= oldest).sort();
  }

  /** Adds the time since the last call. The previous server may still be writing, so start from what is stored. */
  async count() {
    const now = this.now(), spent = now - this.since;
    this.days = (await this.store.load()) ?? this.days;
    this.days[day(now)] = (this.days[day(now)] ?? 0) + spent;
    this.since = now;
    this.days = Object.fromEntries(this.recent());
    await this.store.save(this.days);
  }

  /** Null while there are hours left; otherwise when an hour or more will be free again. */
  closed(): ClosedMessage | null {
    let used = this.used;
    if (used < this.hours * HOUR) return null;
    let until = this.now() + DAY;
    for (const [d, ms] of this.recent()) {
      used -= ms;
      until = Date.parse(d) + WINDOW * DAY;
      if (used <= (this.hours - 1) * HOUR) break;
    }
    return { type: "closed", hours: this.hours, until };
  }
}

const day = (t: number) => new Date(t).toISOString().slice(0, 10);
