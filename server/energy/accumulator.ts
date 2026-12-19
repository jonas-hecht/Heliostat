import type { PriceSettings } from '../../shared/types.ts';
import { SLOT_SECONDS, type EnergySlot } from '../db.ts';
import type { InverterReading } from '../devices/goodwe.ts';

export interface PowerSample {
  ts: number;
  pvW: number;
  gridW: number;
  batteryW: number;
  carW: number;
  /** Power per consumer (plug id) */
  consumersW: Record<string, number>;
  batterySoc: number | null;
  carSoc: number | null;
  counters: InverterReading['counters'] | null;
}

interface SlotAcc {
  pv: number;
  imp: number;
  exp: number;
  chg: number;
  dis: number;
  home: number;
  car: number;
  consumers: Record<string, number>;
  batterySoc: number | null;
  carSoc: number | null;
}

export interface AccumulatorSink {
  /** Persist (insert or replace) a slot. Called repeatedly for the current slot. */
  writeSlot(slot: EnergySlot, consumers: Record<string, number>): void;
  /** Existing live data of a slot (to continue after a restart). */
  loadSlot(slot: number): { slot: EnergySlot; consumers: Record<string, number> } | undefined;
}

const SLOT_MS = SLOT_SECONDS * 1000;
/** Power samples further apart than this are not integrated (counters are used instead). */
export const MAX_INTEGRATION_GAP_MS = 60_000;
/** Gaps longer than this are not filled from counters (e.g. weeks of downtime). */
export const MAX_FILL_GAP_MS = 48 * 3600_000;
/** Plausibility limit for counter-based gap filling (kW). */
const MAX_PLAUSIBLE_KW = 40;

export function slotOf(ts: number): number {
  return Math.floor(ts / SLOT_MS) * SLOT_SECONDS;
}

/**
 * Integrates power samples into 15-minute energy slots.
 *  - Consecutive samples (≤ 60 s apart) are integrated (left Riemann sum, split at slot boundaries).
 *  - Larger gaps (inverter offline, restart) are filled from the inverter's lifetime energy counters,
 *    spread evenly over the gap. Without counters the gap stays empty rather than inventing data.
 */
export class EnergyAccumulator {
  private last: PowerSample | null = null;
  private slots = new Map<number, SlotAcc>();
  private dirty = new Set<number>();
  private readonly sink: AccumulatorSink;
  private readonly prices: () => PriceSettings;

  constructor(sink: AccumulatorSink, prices: () => PriceSettings, last?: PowerSample | null) {
    this.sink = sink;
    this.prices = prices;
    this.last = last ?? null;
  }

  lastSample(): PowerSample | null {
    return this.last;
  }

  add(s: PowerSample): void {
    const prev = this.last;
    if (prev && s.ts > prev.ts) {
      const dt = s.ts - prev.ts;
      if (dt <= MAX_INTEGRATION_GAP_MS) this.integrate(prev, prev.ts, s.ts);
      else this.fillGap(prev, s);
    }
    if (!prev || s.ts > prev.ts) this.last = s;
    const acc = this.acc(slotOf(s.ts));
    if (s.batterySoc !== null) acc.batterySoc = s.batterySoc;
    if (s.carSoc !== null) acc.carSoc = s.carSoc;
    this.dirty.add(slotOf(s.ts));
  }

  /** Write all changed slots to the sink and drop completed ones from memory. */
  flush(now: number): void {
    const current = slotOf(now);
    for (const slot of this.dirty) {
      const acc = this.slots.get(slot);
      if (acc) this.sink.writeSlot(this.toEnergySlot(slot, acc), acc.consumers);
    }
    this.dirty.clear();
    for (const slot of [...this.slots.keys()]) if (slot < current) this.slots.delete(slot);
  }

  /** Unflushed + flushed state of a slot, for live "today" figures. */
  peek(slot: number): EnergySlot | null {
    const acc = this.slots.get(slot);
    return acc ? this.toEnergySlot(slot, acc) : null;
  }

  private integrate(p: PowerSample, from: number, to: number): void {
    let t = from;
    while (t < to) {
      const slotEnd = (slotOf(t) + SLOT_SECONDS) * 1000;
      const end = Math.min(to, slotEnd);
      const h = (end - t) / 3600_000;
      const acc = this.acc(slotOf(t));
      const kwh = (w: number) => (w * h) / 1000;
      acc.pv += kwh(Math.max(0, p.pvW));
      acc.imp += kwh(Math.max(0, p.gridW));
      acc.exp += kwh(Math.max(0, -p.gridW));
      acc.dis += kwh(Math.max(0, p.batteryW));
      acc.chg += kwh(Math.max(0, -p.batteryW));
      const consumption = Math.max(0, p.pvW + p.gridW + p.batteryW);
      const car = Math.min(Math.max(0, p.carW), consumption);
      acc.car += kwh(car);
      acc.home += kwh(consumption - car);
      for (const [id, w] of Object.entries(p.consumersW)) {
        acc.consumers[id] = (acc.consumers[id] ?? 0) + kwh(Math.max(0, w));
      }
      this.dirty.add(slotOf(t));
      t = end;
    }
  }

  private fillGap(a: PowerSample, b: PowerSample): void {
    if (!a.counters || !b.counters || b.ts - a.ts > MAX_FILL_GAP_MS) return;
    const hours = (b.ts - a.ts) / 3600_000;
    const delta = (k: keyof InverterReading['counters']): number | null => {
      const x = a.counters![k];
      const y = b.counters![k];
      if (x === null || y === null) return null;
      const d = y - x;
      if (d < 0 || d > MAX_PLAUSIBLE_KW * hours) return null; // reset or garbage
      return d;
    };
    const pv = delta('pvKwh');
    const imp = delta('gridImportKwh');
    const exp = delta('gridExportKwh');
    const chg = delta('batteryChargeKwh');
    const dis = delta('batteryDischargeKwh');
    if (pv === null && imp === null && exp === null) return;
    const total = (pv ?? 0) + (imp ?? 0) - (exp ?? 0) + (dis ?? 0) - (chg ?? 0);
    const home = Math.max(0, total);

    // spread evenly across the gap
    const span = b.ts - a.ts;
    let t = a.ts;
    while (t < b.ts) {
      const end = Math.min(b.ts, (slotOf(t) + SLOT_SECONDS) * 1000);
      const f = (end - t) / span;
      const acc = this.acc(slotOf(t));
      acc.pv += (pv ?? 0) * f;
      acc.imp += (imp ?? 0) * f;
      acc.exp += (exp ?? 0) * f;
      acc.chg += (chg ?? 0) * f;
      acc.dis += (dis ?? 0) * f;
      acc.home += home * f;
      this.dirty.add(slotOf(t));
      t = end;
    }
  }

  private acc(slot: number): SlotAcc {
    let acc = this.slots.get(slot);
    if (!acc) {
      const existing = this.sink.loadSlot(slot);
      acc = existing && existing.slot.source === 'live'
        ? {
            pv: existing.slot.pvKwh,
            imp: existing.slot.gridImportKwh,
            exp: existing.slot.gridExportKwh,
            chg: existing.slot.batteryChargeKwh,
            dis: existing.slot.batteryDischargeKwh,
            home: existing.slot.homeKwh,
            car: existing.slot.carKwh,
            consumers: { ...existing.consumers },
            batterySoc: existing.slot.batterySoc,
            carSoc: existing.slot.carSoc,
          }
        : { pv: 0, imp: 0, exp: 0, chg: 0, dis: 0, home: 0, car: 0, consumers: {}, batterySoc: null, carSoc: null };
      this.slots.set(slot, acc);
    }
    return acc;
  }

  private toEnergySlot(slot: number, acc: SlotAcc): EnergySlot {
    const prices = this.prices();
    return {
      slot,
      pvKwh: acc.pv,
      gridImportKwh: acc.imp,
      gridExportKwh: acc.exp,
      batteryChargeKwh: acc.chg,
      batteryDischargeKwh: acc.dis,
      homeKwh: acc.home,
      carKwh: acc.car,
      importCostEur: acc.imp * prices.importEurPerKwh,
      exportRevenueEur: acc.exp * prices.exportEurPerKwh,
      batterySoc: acc.batterySoc,
      carSoc: acc.carSoc,
      source: 'live',
    };
  }
}
