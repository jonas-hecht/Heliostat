import type { CarDecision, CarSettings, ChargingSettings } from '../../shared/types.ts';
import type { ScheduleRun } from './schedule.ts';
import type { SmartResult } from './smart.ts';

/** Charging that has ended is resumed only this many % lower: at rest the SoC easily drops by 1 %. */
export const RESUME_DELTA = 3;

export interface DecideInput {
  charging: ChargingSettings;
  car: CarSettings;
  /** Latest known car data (may be old if the car sleeps). */
  carData: { pluggedIn: boolean | null; soc: number | null; chargeLimitSoc: number | null } | null;
  /** The car is as full as its limit allows. */
  limitReached: boolean;
  smart: SmartResult;
  run: ScheduleRun | null;
  /** "Charge now" was requested: charge to this SoC. null = not requested. */
  manualTargetSoc: number | null;
  /** Heliostat has to stop the current charging when there is no demand. */
  appStartedCharging: boolean;
  /** The car is currently charging (as far as we know). */
  carCharging: boolean;
  surplusW: number | null;
}

/**
 * Combines charge-now, min-SoC, schedule and smart charging into one decision. Independent modes are OR-ed;
 * the highest requested current wins.
 */
export function decide(input: DecideInput): CarDecision {
  const { charging, car, carData, smart, run } = input;
  const base = { activeScheduleId: run?.scheduleId ?? null, surplusW: input.surplusW };

  if (!carData || carData.pluggedIn === null) {
    return { ...base, mode: 'idle', charge: null, amps: null, reason: 'Car state unknown' };
  }
  if (!carData.pluggedIn) {
    return { ...base, mode: 'idle', charge: null, amps: null, reason: 'Car not plugged in' };
  }
  const soc = carData.soc;
  const limit = carData.chargeLimitSoc;
  if (input.limitReached) {
    return { ...base, mode: 'idle', charge: null, amps: null, reason: `Charge limit of ${limit}% reached` };
  }

  const demands: { mode: CarDecision['mode']; amps: number; reason: string }[] = [];
  if (input.manualTargetSoc !== null && (soc === null || soc < input.manualTargetSoc)) {
    demands.push({ mode: 'manual', amps: car.maxAmps, reason: `Charging to ${input.manualTargetSoc}% with ${car.maxAmps} A` });
  }
  const minSocStart = input.carCharging ? charging.minSoc : charging.minSoc - RESUME_DELTA + 1;
  if (charging.minSoc > 0 && soc !== null && soc < minSocStart) {
    demands.push({ mode: 'min-soc', amps: car.maxAmps, reason: `Below minimum SoC (${soc}% < ${charging.minSoc}%)` });
  }
  if (run && (soc === null || soc < run.targetSoc)) {
    const amps = Math.min(Math.max(run.amps, car.minAmps), car.maxAmps);
    demands.push({ mode: 'schedule', amps, reason: `Charging to ${run.targetSoc}% with ${amps} A` });
  }
  if (charging.smartEnabled && smart.active && smart.amps !== null) {
    demands.push({ mode: 'smart', amps: smart.amps, reason: smart.reason });
  }

  if (demands.length > 0) {
    const best = demands.reduce((a, b) => (b.amps > a.amps ? b : a));
    return { ...base, mode: best.mode, charge: true, amps: best.amps, reason: best.reason };
  }
  if (charging.smartEnabled) {
    if (smart.pendingStart && input.carCharging) {
      // Surplus is sufficient but the start delay is still running – don't stop just to restart.
      return { ...base, mode: 'smart-wait', charge: null, amps: null, reason: smart.reason };
    }
    return { ...base, mode: 'smart-wait', charge: false, amps: null, reason: smart.reason };
  }
  if (input.appStartedCharging) {
    return { ...base, mode: 'stopped', charge: false, amps: null, reason: 'No charging demand anymore' };
  }
  return {
    ...base,
    mode: 'hands-off',
    charge: null,
    amps: null,
    reason: 'Smart charging is off – Heliostat does not interfere',
  };
}
