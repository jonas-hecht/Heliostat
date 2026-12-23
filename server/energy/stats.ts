import type { EnergyTotals, PlugSettings, StatsResponse } from '../../shared/types.ts';
import type { Db } from '../db.ts';

const TOTALS_SQL = `
  SELECT COALESCE(SUM(home_kwh), 0) AS home, COALESCE(SUM(car_kwh), 0) AS car, COALESCE(SUM(pv_kwh), 0) AS pv,
         COALESCE(SUM(grid_import_kwh), 0) AS imp, COALESCE(SUM(grid_export_kwh), 0) AS exp,
         COALESCE(SUM(battery_charge_kwh), 0) AS chg, COALESCE(SUM(battery_discharge_kwh), 0) AS dis,
         COALESCE(SUM(import_cost_eur), 0) AS cost, COALESCE(SUM(export_revenue_eur), 0) AS revenue,
         MIN(slot) AS first, MAX(slot) AS last
  FROM energy WHERE slot >= ? AND slot < ?`;

type TotalsRow = Record<'home' | 'car' | 'pv' | 'imp' | 'exp' | 'chg' | 'dis' | 'cost' | 'revenue', number> & {
  first: number | null;
  last: number | null;
};

function toTotals(r: TotalsRow): EnergyTotals {
  return {
    consumptionKwh: r.home + r.car,
    homeKwh: r.home,
    carKwh: r.car,
    pvKwh: r.pv,
    gridImportKwh: r.imp,
    gridExportKwh: r.exp,
    batteryChargeKwh: r.chg,
    batteryDischargeKwh: r.dis,
    importCostEur: r.cost,
    exportRevenueEur: r.revenue,
  };
}

/** Totals for [fromSec, toSec). */
export function totals(db: Db, fromSec: number, toSec: number): EnergyTotals {
  return toTotals(db.sql.prepare(TOTALS_SQL).get(fromSec, toSec) as TotalsRow);
}

/** Start of the local day containing `ts` (ms). */
export function startOfLocalDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Start (epoch s) of the last 15-minute slot in which the car's recorded SoC rose to 100 %.
 * Counts the moment it got full, not how long it then stayed there.
 */
function lastRiseToFull(db: Db): number | null {
  const r = db.sql
    .prepare(
      `SELECT MAX(slot) AS slot FROM (
         SELECT slot, car_soc, LAG(car_soc) OVER (ORDER BY slot) AS prev FROM energy WHERE car_soc IS NOT NULL
       ) WHERE car_soc >= 99.5 AND (prev IS NULL OR prev < 99.5)`,
    )
    .get() as { slot: number | null };
  return r.slot;
}

/**
 * Statistics over the complete timeline.
 * @param fullChargeAt last charge to 100 % the car itself reported as complete (ms). In the cold the
 *   usable SoC stays below 100 % then, so the recorded SoC alone would miss it.
 */
export function statistics(db: Db, plugs: PlugSettings[], fullChargeAt: number | null = null): StatsResponse {
  const row = db.sql.prepare(TOTALS_SQL).get(0, Number.MAX_SAFE_INTEGER) as TotalsRow;
  const consumerRows = db.sql
    .prepare('SELECT consumer_id AS id, SUM(kwh) AS kwh FROM consumer_energy GROUP BY consumer_id ORDER BY kwh DESC')
    .all() as { id: string; kwh: number }[];

  // Daily aggregation in local time: group slots by local day. Done in JS to get DST right.
  const slots = db.sql
    .prepare(
      `SELECT slot, home_kwh + car_kwh AS cons, pv_kwh AS pv, grid_import_kwh AS imp, grid_export_kwh AS exp,
              car_kwh AS car, battery_soc AS soc
       FROM energy ORDER BY slot`,
    )
    .all() as { slot: number; cons: number; pv: number; imp: number; exp: number; car: number; soc: number | null }[];

  const daily: StatsResponse['daily'] = { t: [], consumptionKwh: [], pvKwh: [], gridImportKwh: [], gridExportKwh: [], carKwh: [] };
  const soc: StatsResponse['soc'] = { t: [], soc: [] };
  let dayStart = -1;
  let dayEnd = -1;
  let i = -1;
  for (const s of slots) {
    const ms = s.slot * 1000;
    if (ms >= dayEnd) {
      dayStart = startOfLocalDay(ms);
      const next = new Date(dayStart);
      next.setDate(next.getDate() + 1);
      dayEnd = next.getTime();
      daily.t.push(dayStart);
      daily.consumptionKwh.push(0);
      daily.pvKwh.push(0);
      daily.gridImportKwh.push(0);
      daily.gridExportKwh.push(0);
      daily.carKwh.push(0);
      i++;
    }
    daily.consumptionKwh[i] += s.cons;
    daily.pvKwh[i] += s.pv;
    daily.gridImportKwh[i] += s.imp;
    daily.gridExportKwh[i] += s.exp;
    daily.carKwh[i] += s.car;
    if (s.soc !== null) {
      soc.t.push(ms);
      soc.soc.push(s.soc);
    }
  }
  for (const k of ['consumptionKwh', 'pvKwh', 'gridImportKwh', 'gridExportKwh', 'carKwh'] as const) {
    daily[k] = daily[k].map((v) => Math.round(v * 1000) / 1000);
  }

  const { avg: averageSoc } = db.sql.prepare('SELECT AVG(car_soc) AS avg FROM energy').get() as { avg: number | null };
  const fullSlot = lastRiseToFull(db);
  const lastFullChargeAt = Math.max(fullSlot === null ? 0 : fullSlot * 1000, fullChargeAt ?? 0) || null;

  const names = new Map(plugs.map((p) => [p.id, p.name]));
  return {
    from: row.first === null ? null : row.first * 1000,
    to: row.last === null ? null : row.last * 1000 + 900_000,
    totals: toTotals(row),
    // only configured plugs: energy of removed plugs stays in the database (and in the totals) but is not listed
    consumers: consumerRows.filter((c) => names.has(c.id)).map((c) => ({ id: c.id, name: names.get(c.id)!, kwh: c.kwh })),
    daily,
    soc,
    car: { averageSoc, lastFullChargeAt },
  };
}
