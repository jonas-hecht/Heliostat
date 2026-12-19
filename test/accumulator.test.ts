import { describe, expect, it } from 'vitest';
import type { EnergySlot } from '../server/db.ts';
import { EnergyAccumulator, slotOf, type PowerSample } from '../server/energy/accumulator.ts';

function make() {
  const written = new Map<number, { slot: EnergySlot; consumers: Record<string, number> }>();
  const acc = new EnergyAccumulator(
    { writeSlot: (slot, consumers) => written.set(slot.slot, { slot, consumers }), loadSlot: (s) => written.get(s) },
    () => ({ importEurPerKwh: 0.3, exportEurPerKwh: 0.1 }),
  );
  return { acc, written };
}

const T0 = Date.UTC(2026, 11, 19, 10, 0, 0);
const sample = (ts: number, p: Partial<PowerSample> = {}): PowerSample => ({
  ts,
  pvW: 0,
  gridW: 0,
  batteryW: 0,
  carW: 0,
  consumersW: {},
  batterySoc: 50,
  carSoc: null,
  counters: null,
  ...p,
});

describe('EnergyAccumulator', () => {
  it('integrates constant power over time', () => {
    const { acc } = make();
    for (let t = 0; t <= 600_000; t += 5000) acc.add(sample(T0 + t, { pvW: 6000, gridW: -2000, batteryW: -1000, carW: 2000 }));
    const s = acc.peek(slotOf(T0))!;
    // 10 minutes
    expect(s.pvKwh).toBeCloseTo(1, 6);
    expect(s.gridExportKwh).toBeCloseTo(2000 / 6000, 6);
    expect(s.batteryChargeKwh).toBeCloseTo(1000 / 6000, 6);
    // consumption = 6000 - 2000 - 1000 = 3000 W, of which car 2000 W
    expect(s.carKwh).toBeCloseTo(2000 / 6000, 6);
    expect(s.homeKwh).toBeCloseTo(1000 / 6000, 6);
    expect(s.exportRevenueEur).toBeCloseTo((2000 / 6000) * 0.1, 6);
    expect(s.importCostEur).toBe(0);
  });

  it('splits energy across slot boundaries', () => {
    const { acc } = make();
    const boundary = (slotOf(T0) + 900) * 1000;
    acc.add(sample(boundary - 30_000, { gridW: 3600 }));
    acc.add(sample(boundary + 30_000, { gridW: 3600 }));
    expect(acc.peek(slotOf(T0))!.gridImportKwh).toBeCloseTo(0.03, 6);
    expect(acc.peek(slotOf(boundary))!.gridImportKwh).toBeCloseTo(0.03, 6);
  });

  it('does not integrate across a gap without counters', () => {
    const { acc } = make();
    acc.add(sample(T0, { gridW: 3600 }));
    acc.add(sample(T0 + 10 * 60_000, { gridW: 3600 }));
    expect(acc.peek(slotOf(T0))!.gridImportKwh).toBe(0);
  });

  it('fills gaps from lifetime counters', () => {
    const { acc } = make();
    const c = (pv: number, imp: number) => ({ pvKwh: pv, gridImportKwh: imp, gridExportKwh: 10, batteryChargeKwh: 5, batteryDischargeKwh: 5 });
    acc.add(sample(T0, { counters: c(100, 50) }));
    acc.add(sample(T0 + 10 * 60_000, { counters: c(100.5, 50.2) }));
    const s = acc.peek(slotOf(T0))!;
    expect(s.pvKwh).toBeCloseTo(0.5, 6);
    expect(s.gridImportKwh).toBeCloseTo(0.2, 6);
    expect(s.homeKwh).toBeCloseTo(0.7, 6);
  });

  it('ignores implausible counter jumps (reset / garbage)', () => {
    const { acc } = make();
    const c = (pv: number) => ({ pvKwh: pv, gridImportKwh: 0, gridExportKwh: 0, batteryChargeKwh: 0, batteryDischargeKwh: 0 });
    acc.add(sample(T0, { counters: c(100) }));
    acc.add(sample(T0 + 120_000, { counters: c(5000) }));
    expect(acc.peek(slotOf(T0))!.pvKwh).toBe(0);
  });

  it('tracks consumers and persists on flush, continuing after a restart', () => {
    const { acc, written } = make();
    acc.add(sample(T0, { gridW: 2000, consumersW: { rod: 2000 } }));
    acc.add(sample(T0 + 60_000, { gridW: 2000, consumersW: { rod: 2000 } }));
    acc.flush(T0 + 60_000);
    const w = written.get(slotOf(T0))!;
    expect(w.consumers.rod).toBeCloseTo(2000 / 60_000, 6);

    // "restart": new accumulator, same sink → continues the slot
    const acc2 = new EnergyAccumulator(
      { writeSlot: (slot, consumers) => written.set(slot.slot, { slot, consumers }), loadSlot: (s) => written.get(s) },
      () => ({ importEurPerKwh: 0.3, exportEurPerKwh: 0.1 }),
    );
    acc2.add(sample(T0 + 120_000, { gridW: 2000 }));
    acc2.add(sample(T0 + 180_000, { gridW: 2000 }));
    expect(acc2.peek(slotOf(T0))!.gridImportKwh).toBeCloseTo(2 * (2000 / 60_000), 6);
  });
});
