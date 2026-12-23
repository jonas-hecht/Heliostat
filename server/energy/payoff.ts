import type { PayoffStats, PriceSettings, SystemSettings } from '../../shared/types.ts';
import type { Db } from '../db.ts';
import { startOfLocalDay } from './stats.ts';

/** Energy balance of one local day. */
export interface PayoffDay {
  /** Start of the local day (ms). */
  t: number;
  pvKwh: number;
  consumptionKwh: number;
  importKwh: number;
  exportKwh: number;
  importCostEur: number;
  exportRevenueEur: number;
  /** (Almost) the whole day was recorded, so it may be used for the projection. */
  complete: boolean;
}

/** Fewer complete days than this say too little about a year. */
const MIN_DAYS = 30;
/** A calendar month with at least this many complete days is projected from its own data. */
const MIN_DAYS_PER_MONTH = 10;
const MAX_YEARS = 40;
/** 15-minute slots of a day that count as complete (a day has 92 to 100). */
const COMPLETE_SLOTS = 80;
/** Typical share of the yearly solar yield per month in Central Europe. */
const YIELD_SHARE = [0.025, 0.045, 0.085, 0.12, 0.135, 0.135, 0.135, 0.12, 0.09, 0.06, 0.03, 0.02];
const DAYS_IN_MONTH = [31, 28.25, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
/** Share of the daily consumption that solar and home battery can cover at most on a typical sunny day. */
const MAX_COVERAGE = 0.85;

/**
 * When the savings add up to the costs of the system.
 *
 * Saved = grid electricity that did not have to be bought (consumption − import) + feed-in revenue.
 * Recorded days count with the prices of that time; the projection uses today's prices. Days since
 * the start of operation without any data are estimated the same way as future days.
 */
export function payoff(days: PayoffDay[], system: SystemSettings, prices: PriceSettings, now: number): PayoffStats | null {
  if (system.costEur <= 0) return null;
  const today = startOfLocalDay(now);
  const start = parseLocalDate(system.since) ?? days[0]?.t ?? today;
  const recorded = days.filter((d) => d.t >= start && d.t <= today);
  const daily = projectDailySavings(recorded, prices, today);

  const byDay = new Map(recorded.map((d) => [d.t, d]));
  const t: number[] = [];
  const saved: (number | null)[] = [];
  const projected: (number | null)[] = [];
  let sum = 0;
  let price = prices.importEurPerKwh;
  let breakEvenAt: number | null = null;
  let estimatedDays = 0;

  let day = start;
  for (; day <= today; day = nextDay(day)) {
    const d = byDay.get(day);
    if (d) {
      // the price paid that day; with next to no import that day, the last known one
      if (d.importKwh >= 0.5 && d.importCostEur > 0) price = d.importCostEur / d.importKwh;
      sum += (d.consumptionKwh - d.importKwh) * price + d.exportRevenueEur;
    } else if (daily && day < today) {
      sum += daily.eur[new Date(day).getMonth()];
      estimatedDays++;
    }
    if (breakEvenAt === null && sum >= system.costEur) breakEvenAt = day;
    t.push(day);
    saved.push(round(sum));
    projected.push(null);
  }
  const savedEur = round(sum);

  const annualEur = daily ? round(daily.eur.reduce((a, eur, m) => a + eur * DAYS_IN_MONTH[m], 0)) : null;
  if (breakEvenAt === null && daily && annualEur! > 0) {
    const limit = new Date(day);
    limit.setFullYear(limit.getFullYear() + MAX_YEARS);
    const ft: number[] = [];
    const fv: number[] = [];
    // monthly points up to a bit after the break-even, so that the crossing is visible
    let end = limit.getTime();
    for (; day <= end; day = nextDay(day)) {
      const date = new Date(day);
      sum += daily.eur[date.getMonth()];
      const crossing = breakEvenAt === null && sum >= system.costEur;
      if (crossing) {
        breakEvenAt = day;
        date.setMonth(date.getMonth() + 6);
        end = date.getTime();
      }
      if (crossing || new Date(day).getDate() === 1) {
        ft.push(day);
        fv.push(round(sum));
      }
    }
    if (breakEvenAt !== null) {
      if (projected.length) projected[projected.length - 1] = savedEur; // connects both lines
      t.push(...ft);
      projected.push(...fv);
      saved.push(...ft.map(() => null));
    }
  }

  return { costEur: system.costEur, savedEur, annualEur, rough: daily?.rough ?? false, estimatedDays, breakEvenAt, t, saved, projected };
}

/** Expected savings (EUR) per day for each calendar month at today's prices. null = not enough data. */
function projectDailySavings(days: PayoffDay[], prices: PriceSettings, today: number): { eur: number[]; rough: boolean } | null {
  const yearAgo = new Date(today);
  yearAgo.setFullYear(yearAgo.getFullYear() - 1);
  const used = days.filter((d) => d.complete && d.t < today && d.t >= yearAgo.getTime());
  if (used.length < MIN_DAYS) return null;

  // what a whole year would yield, judging by the recorded days and the time of year they are from
  const share = used.reduce((a, d) => a + dayShare(new Date(d.t).getMonth()), 0);
  const annualPv = used.reduce((a, d) => a + d.pvKwh, 0) / share;
  const coverable = (used.reduce((a, d) => a + d.consumptionKwh, 0) / used.length) * MAX_COVERAGE;

  let rough = false;
  const eur = DAYS_IN_MONTH.map((_, m) => {
    const own = used.filter((d) => new Date(d.t).getMonth() === m);
    if (own.length >= MIN_DAYS_PER_MONTH) {
      const total = own.reduce(
        (a, d) => a + (d.consumptionKwh - d.importKwh) * prices.importEurPerKwh + d.exportKwh * prices.exportEurPerKwh,
        0,
      );
      return total / own.length;
    }
    rough = true;
    const pv = annualPv * dayShare(m);
    const selfUsed = Math.min(pv, coverable);
    return selfUsed * prices.importEurPerKwh + (pv - selfUsed) * prices.exportEurPerKwh;
  });
  return { eur, rough };
}

/** Recorded energy per local day. */
export function payoffDays(db: Db): PayoffDay[] {
  const slots = db.sql
    .prepare(
      `SELECT slot, pv_kwh AS pv, home_kwh + car_kwh AS cons, grid_import_kwh AS imp, grid_export_kwh AS exp,
              import_cost_eur AS cost, export_revenue_eur AS revenue
       FROM energy ORDER BY slot`,
    )
    .all() as Record<'slot' | 'pv' | 'cons' | 'imp' | 'exp' | 'cost' | 'revenue', number>[];
  const out: PayoffDay[] = [];
  let cur: PayoffDay | null = null;
  let end = -Infinity;
  let count = 0;
  for (const s of slots) {
    const ms = s.slot * 1000;
    if (!cur || ms >= end) {
      const t = startOfLocalDay(ms);
      end = nextDay(t);
      count = 0;
      cur = { t, pvKwh: 0, consumptionKwh: 0, importKwh: 0, exportKwh: 0, importCostEur: 0, exportRevenueEur: 0, complete: false };
      out.push(cur);
    }
    cur.pvKwh += s.pv;
    cur.consumptionKwh += s.cons;
    cur.importKwh += s.imp;
    cur.exportKwh += s.exp;
    cur.importCostEur += s.cost;
    cur.exportRevenueEur += s.revenue;
    cur.complete = ++count >= COMPLETE_SLOTS;
  }
  return out;
}

function dayShare(month: number): number {
  return YIELD_SHARE[month] / DAYS_IN_MONTH[month];
}

/** Start of the next local day (days with a clock change have 23 or 25 hours). */
function nextDay(t: number): number {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}

function parseLocalDate(s: string): number | null {
  if (!s) return null;
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}

function round(v: number): number {
  return Math.round(v * 100) / 100;
}
