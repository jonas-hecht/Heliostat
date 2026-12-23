import { describe, expect, it } from 'vitest';
import { Db } from '../server/db.ts';
import { statistics } from '../server/energy/stats.ts';

describe('car statistics', () => {
  const base = { pvKwh: 0, gridImportKwh: 0, gridExportKwh: 0, batteryChargeKwh: 0, batteryDischargeKwh: 0, homeKwh: 0, carKwh: 0, importCostEur: 0, exportRevenueEur: 0, batterySoc: null };
  const withSocs = (socs: (number | null)[]) => {
    const db = new Db(':memory:');
    socs.forEach((carSoc, i) => db.upsertEnergy({ slot: (i + 1) * 900, ...base, carSoc, source: 'live' }));
    return db;
  };

  it('averages the SoC and finds when the car last became full', () => {
    // full at slot 2 and again at slot 5, where it stayed for a while
    expect(statistics(withSocs([80, 100, null, 60, 100, 100, 100, 70]), []).car).toEqual({ averageSoc: 610 / 7, lastFullChargeAt: 5 * 900_000 });
  });

  it('prefers a later full charge reported by the car, and copes with no data', () => {
    expect(statistics(withSocs([100, 80]), [], 9_000_000).car.lastFullChargeAt).toBe(9_000_000);
    expect(statistics(withSocs([null]), []).car).toEqual({ averageSoc: null, lastFullChargeAt: null });
  });
});
