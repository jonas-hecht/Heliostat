import { describe, expect, it } from 'vitest';
import type { CarSettings, ChargingSettings, Schedule } from '../shared/types.ts';
import { decide, type DecideInput } from '../server/control/decide.ts';
import { isoWeekday, MAX_RUN_MS, nextStart, runEnded, startsBetween } from '../server/control/schedule.ts';
import { defaultSettings } from '../server/settings.ts';

const sched = (p: Partial<Schedule> = {}): Schedule => ({
  id: 's1',
  enabled: true,
  days: [1, 2, 3, 4, 5, 6, 7],
  time: '06:30',
  targetSoc: 80,
  amps: 10,
  ...p,
});
const local = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();

describe('schedules', () => {
  it('isoWeekday maps Sunday to 7', () => {
    expect(isoWeekday(new Date(2026, 11, 20))).toBe(7); // Sun 20 Dec 2026
    expect(isoWeekday(new Date(2026, 11, 21))).toBe(1);
  });

  it('finds a start inside the interval exactly once', () => {
    const s = [sched()];
    expect(startsBetween(s, local(2026, 12, 19, 6, 29), local(2026, 12, 19, 6, 30))).toHaveLength(1);
    expect(startsBetween(s, local(2026, 12, 19, 6, 30), local(2026, 12, 19, 6, 31))).toHaveLength(0);
  });

  it('respects weekdays and enabled flag', () => {
    const weekdays = [sched({ days: [1, 2, 3, 4, 5] })];
    // Sat 19 Dec 2026
    expect(startsBetween(weekdays, local(2026, 12, 19), local(2026, 12, 20))).toHaveLength(0);
    expect(startsBetween(weekdays, local(2026, 12, 21), local(2026, 12, 22))).toHaveLength(1);
    expect(startsBetween([sched({ enabled: false })], local(2026, 12, 19), local(2026, 12, 20))).toHaveLength(0);
  });

  it('catches up at most two days', () => {
    expect(startsBetween([sched()], 0, local(2026, 12, 19, 12))).toHaveLength(2);
  });

  it('nextStart returns the next occurrence', () => {
    const n = nextStart([sched({ days: [1] })], local(2026, 12, 19, 12));
    expect(n?.at).toBe(local(2026, 12, 21, 6, 30));
  });

  it('runEnded handles target, unplug, timeout and removal', () => {
    const run = { scheduleId: 's1', startedAt: 0, targetSoc: 80, amps: 10, sawPluggedIn: true };
    const s = [sched()];
    expect(runEnded(run, 1000, s, { reached: true, pluggedIn: true, fresh: true })).toBe('target-reached');
    expect(runEnded(run, 1000, s, { reached: true, pluggedIn: true, fresh: false })).toBeNull();
    expect(runEnded(run, 1000, s, { reached: false, pluggedIn: false, fresh: true })).toBe('unplugged');
    expect(runEnded({ ...run, sawPluggedIn: false }, 1000, s, { reached: false, pluggedIn: false, fresh: true })).toBeNull();
    expect(runEnded(run, MAX_RUN_MS + 1, s, { reached: false, pluggedIn: true, fresh: true })).toBe('timeout');
    expect(runEnded(run, 1000, [], { reached: false, pluggedIn: true, fresh: true })).toBe('schedule-removed');
  });
});

describe('decide', () => {
  const car: CarSettings = { ...defaultSettings.car, enabled: true, minAmps: 6, maxAmps: 16 };
  const charging: ChargingSettings = { ...defaultSettings.charging };
  const noSmart = { active: false, amps: null, pendingStart: false, reason: 'waiting' };
  const input = (p: Partial<DecideInput> = {}): DecideInput => ({
    charging,
    car,
    carData: { pluggedIn: true, soc: 50, chargeLimitSoc: 80 },
    limitReached: false,
    smart: noSmart,
    run: null,
    manualTargetSoc: null,
    appStartedCharging: false,
    carCharging: false,
    surplusW: 0,
    ...p,
  });

  it('charge now uses max amps whatever the sun does, up to its target', () => {
    const solar = { ...charging, smartEnabled: true };
    expect(decide(input({ charging: solar, manualTargetSoc: 80 }))).toMatchObject({ mode: 'manual', charge: true, amps: 16 });
    expect(decide(input({ charging: solar, manualTargetSoc: 50 }))).toMatchObject({ mode: 'smart-wait', charge: false });
  });

  it('is hands-off when nothing is enabled', () => {
    expect(decide(input())).toMatchObject({ mode: 'hands-off', charge: null });
  });

  it('stops charging it started itself when demand ends', () => {
    expect(decide(input({ appStartedCharging: true }))).toMatchObject({ mode: 'stopped', charge: false });
  });

  it('does nothing when the car is not plugged in or at its limit', () => {
    expect(decide(input({ carData: { pluggedIn: false, soc: 10, chargeLimitSoc: 80 }, charging: { ...charging, minSoc: 20 } })).charge).toBeNull();
    expect(decide(input({ limitReached: true, carData: { pluggedIn: true, soc: 80, chargeLimitSoc: 80 }, charging: { ...charging, minSoc: 90 } })).charge).toBeNull();
  });

  it('min SoC charges with max amps regardless of smart mode', () => {
    expect(decide(input({ charging: { ...charging, minSoc: 60 } }))).toMatchObject({ mode: 'min-soc', charge: true, amps: 16 });
  });

  it('min SoC starts 3 % below, but then charges all the way', () => {
    const at = (soc: number, carCharging: boolean) =>
      decide(input({ charging: { ...charging, minSoc: 50 }, carData: { pluggedIn: true, soc, chargeLimitSoc: 80 }, carCharging })).mode;
    expect([at(48, false), at(47, false), at(49, true), at(50, true)]).toEqual(['hands-off', 'min-soc', 'min-soc', 'hands-off']);
  });

  it('schedule charges with its amps (clamped to the car limits)', () => {
    const run = { scheduleId: 's1', startedAt: 0, targetSoc: 70, amps: 10, sawPluggedIn: true };
    expect(decide(input({ run }))).toMatchObject({ mode: 'schedule', charge: true, amps: 10 });
    expect(decide(input({ run: { ...run, amps: 32 } })).amps).toBe(16);
    expect(decide(input({ run: { ...run, targetSoc: 50 } })).mode).toBe('hands-off');
  });

  it('smart charging uses surplus amps; the highest demand wins', () => {
    const smart = { active: true, amps: 12, pendingStart: false, reason: 'sun' };
    const c = { ...charging, smartEnabled: true };
    expect(decide(input({ charging: c, smart }))).toMatchObject({ mode: 'smart', amps: 12 });
    const run = { scheduleId: 's1', startedAt: 0, targetSoc: 70, amps: 8, sawPluggedIn: true };
    expect(decide(input({ charging: c, smart, run }))).toMatchObject({ mode: 'smart', amps: 12 });
    expect(decide(input({ charging: { ...c, minSoc: 60 }, smart, run }))).toMatchObject({ mode: 'min-soc', amps: 16 });
  });

  it('smart mode stops charging without surplus, but not during a pending start', () => {
    const c = { ...charging, smartEnabled: true };
    expect(decide(input({ charging: c, carCharging: true }))).toMatchObject({ mode: 'smart-wait', charge: false });
    expect(
      decide(input({ charging: c, carCharging: true, smart: { ...noSmart, pendingStart: true } })),
    ).toMatchObject({ mode: 'smart-wait', charge: null });
  });
});
