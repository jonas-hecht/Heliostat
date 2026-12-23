import { describe, expect, it } from 'vitest';
import { payoff, payoffDays, type PayoffDay } from '../server/energy/payoff.ts';
import { App } from '../server/app.ts';
import { Db } from '../server/db.ts';
import { createServer } from '../server/http/server.ts';
import { LogSink } from '../server/log.ts';
import { defaultSettings, settingsSchema, withDefaults } from '../server/settings.ts';

const prices = { importEurPerKwh: 0.3, exportEurPerKwh: 0.1 };
const now = new Date(2026, 11, 23, 12).getTime();
const at = (y: number, m: number, d: number) => new Date(y, m - 1, d).getTime();

/** Complete days from `from` until today (incl.). Default: 10 kWh self-used, 5 kWh exported = 3.50 EUR/day. */
function days(from: number, f: (d: Date) => Partial<PayoffDay> = () => ({})): PayoffDay[] {
  const out: PayoffDay[] = [];
  for (let d = new Date(from); d.getTime() <= now; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
    out.push({ t: d.getTime(), pvKwh: 15, consumptionKwh: 12, importKwh: 2, exportKwh: 5, importCostEur: 0.6, exportRevenueEur: 0.5, complete: true, ...f(d) });
  }
  return out;
}
/** Days until the break-even at 3.50 EUR/day, the first day being day 1. */
const expected = (from: number, cost: number) => {
  const d = new Date(from);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + Math.ceil(cost / 3.5) - 1).getTime();
};

describe('payoff', () => {
  it('needs the costs', () => {
    expect(payoff(days(at(2025, 1, 1)), { costEur: 0, since: '' }, prices, now)).toBeNull();
  });

  it('projects the break-even from a full year of own data', () => {
    const from = at(2025, 6, 1);
    const p = payoff(days(from), { costEur: 7000, since: '' }, prices, now)!;
    expect(p.savedEur).toBeCloseTo(571 * 3.5);
    expect(p.annualEur).toBeCloseTo(365.25 * 3.5, 0);
    expect(p.rough).toBe(false);
    expect(p.breakEvenAt).toBe(expected(from, 7000));
    // chart: saved until today, projection from today to just after the break-even
    expect(new Set([p.t.length, p.saved.length, p.projected.length]).size).toBe(1);
    expect(p.t).toEqual([...p.t].sort((a, b) => a - b));
    const today = p.t.indexOf(at(2026, 12, 23));
    expect(p.saved[today]).toBe(p.savedEur);
    expect(p.projected[today]).toBe(p.savedEur);
    expect(p.projected.at(-1)!).toBeGreaterThan(7000);
  });

  it('finds a break-even in the past', () => {
    const from = at(2025, 1, 1);
    const p = payoff(days(from), { costEur: 350, since: '' }, prices, now)!;
    expect(p.breakEvenAt).toBe(at(2025, 4, 10));
    expect(p.projected.every((v) => v === null)).toBe(true);
  });

  it('does not extrapolate a few winter weeks to the whole year', () => {
    // 5 weeks with 3 kWh solar per day, all self-used
    const winter = days(at(2026, 11, 18), () => ({ pvKwh: 3, importKwh: 9, importCostEur: 2.7, exportKwh: 0, exportRevenueEur: 0 }));
    const p = payoff(winter, { costEur: 10_000, since: '' }, prices, now)!;
    expect(p.rough).toBe(true);
    expect(p.annualEur!).toBeGreaterThan(3 * 0.3 * 365 * 1.8);
    // but solar beyond the consumption only earns the feed-in price
    expect(p.annualEur!).toBeLessThan(3 * 0.3 * 365 * 4);
    expect(p.breakEvenAt).not.toBeNull();
  });

  it('makes no estimate with too little or incomplete data', () => {
    for (const d of [days(at(2026, 12, 1)), days(at(2026, 1, 1), () => ({ complete: false }))]) {
      const p = payoff(d, { costEur: 10_000, since: '' }, prices, now)!;
      expect(p).toMatchObject({ annualEur: null, breakEvenAt: null });
      expect(p.savedEur).toBeGreaterThan(0);
    }
  });

  it('estimates days without data since the start of operation, and ignores data before it', () => {
    const p = payoff(days(at(2025, 6, 1)), { costEur: 7000, since: '2024-06-01' }, prices, now)!;
    expect(p.estimatedDays).toBe(365);
    expect(p.breakEvenAt).toBe(expected(at(2024, 6, 1), 7000));
    const later = payoff(days(at(2025, 6, 1)), { costEur: 7000, since: '2025-12-23' }, prices, now)!;
    expect(later.savedEur).toBeCloseTo(366 * 3.5);
  });

  it('keeps the prices paid for the past and uses the current ones for the projection', () => {
    const d = days(at(2025, 6, 1), () => ({ importCostEur: 0.8 })); // was 0.40 EUR/kWh
    const p = payoff(d, { costEur: 7000, since: '' }, prices, now)!;
    expect(p.savedEur).toBeCloseTo(571 * 4.5);
    expect(p.annualEur).toBeCloseTo(365.25 * 3.5, 0);
  });

  it('handles systems that never pay off and a start in the future', () => {
    expect(payoff(days(at(2025, 6, 1)), { costEur: 1_000_000, since: '' }, prices, now)).toMatchObject({ breakEvenAt: null });
    expect(payoff([], { costEur: 1000, since: '2027-05-01' }, prices, now)).toMatchObject({ savedEur: 0, breakEvenAt: null });
  });
});

describe('payoff – data and API', () => {
  it('groups slots by local day and knows which days are complete', () => {
    const db = new Db(':memory:');
    const base = { batteryChargeKwh: 0, batteryDischargeKwh: 0, batterySoc: null, carSoc: null, source: 'live' as const };
    for (let i = 0; i < 96 + 20; i++) {
      const slot = at(2026, 12, 1) / 1000 + i * 900;
      db.upsertEnergy({ slot, ...base, pvKwh: 0.1, gridImportKwh: 0.05, gridExportKwh: 0.02, homeKwh: 0.1, carKwh: 0.03, importCostEur: 0.01, exportRevenueEur: 0.002 });
    }
    const d = payoffDays(db);
    expect(d.map((x) => [x.t, x.complete])).toEqual([[at(2026, 12, 1), true], [at(2026, 12, 2), false]]);
    expect(d[0].consumptionKwh).toBeCloseTo(96 * 0.13);
  });

  it('is part of the statistics only when the costs are set; old settings stay valid', async () => {
    const db = new Db(':memory:');
    const { system: _, ...old } = defaultSettings;
    expect(withDefaults(old)).toEqual({ settings: defaultSettings, problems: null });
    const app = new App({ db, logSink: new LogSink({ quiet: true }), version: 'test' });
    const server = await createServer({ app, adminPassword: 'x', staticDir: null });
    const stats = async () => (await server.inject({ url: '/api/stats' })).json() as { payoff?: unknown };
    expect(await stats()).not.toHaveProperty('payoff');
    app.saveSettings({ ...defaultSettings, system: { costEur: 12_000, since: '2024-05-01' } });
    expect((await stats()).payoff).toMatchObject({ costEur: 12_000 });
    expect(settingsSchema.safeParse({ ...defaultSettings, system: { costEur: 1, since: '2024-13-01' } }).success).toBe(false);
    await server.close();
  });
});
