import { describe, expect, it } from 'vitest';
import { computeSurplus, SmartCharger, type SmartConfig } from '../server/control/smart.ts';

const cfg: SmartConfig = {
  minAmps: 6,
  maxAmps: 16,
  phases: 3,
  voltage: 230,
  enableDelayMs: 60_000,
  disableDelayMs: 180_000,
  supportSoc: null,
  staleStopMs: 300_000,
};
const MIN_POWER = 6 * 690; // 4140 W

describe('computeSurplus', () => {
  it('counts export as surplus', () => {
    expect(computeSurplus({ gridW: -5000, batteryW: 0, batterySoc: 50 }, 0, 0)).toBe(5000);
  });

  it('includes the current car power', () => {
    // car draws 4140 W, grid balanced → all of it is solar
    expect(computeSurplus({ gridW: 0, batteryW: 0, batterySoc: 50 }, 4140, 0)).toBe(4140);
  });

  it('counts home battery charging as available above the priority SoC', () => {
    expect(computeSurplus({ gridW: 0, batteryW: -3000, batterySoc: 60 }, 0, 40)).toBe(3000);
  });

  it('reserves home battery charging below the priority SoC', () => {
    expect(computeSurplus({ gridW: 0, batteryW: -3000, batterySoc: 30 }, 0, 40)).toBe(0);
  });

  it('subtracts battery discharge in any case', () => {
    expect(computeSurplus({ gridW: 0, batteryW: 2000, batterySoc: 30 }, 4140, 40)).toBe(2140);
    expect(computeSurplus({ gridW: 0, batteryW: 2000, batterySoc: 80 }, 4140, 40)).toBe(2140);
  });

  it('treats unknown battery SoC as no priority', () => {
    expect(computeSurplus({ gridW: 0, batteryW: -1000, batterySoc: null }, 0, 40)).toBe(1000);
  });
});

describe('SmartCharger', () => {
  it('starts only after the enable delay', () => {
    const s = new SmartCharger();
    expect(s.step(0, MIN_POWER + 100, 50, cfg)).toMatchObject({ active: false, pendingStart: true });
    expect(s.step(30_000, MIN_POWER + 100, 50, cfg)).toMatchObject({ active: false, pendingStart: true });
    expect(s.step(60_000, MIN_POWER + 100, 50, cfg)).toMatchObject({ active: true, amps: 6 });
  });

  it('resets the enable timer when the surplus drops', () => {
    const s = new SmartCharger();
    s.step(0, 5000, 50, cfg);
    s.step(30_000, 1000, 50, cfg);
    expect(s.step(61_000, 5000, 50, cfg).active).toBe(false);
    expect(s.step(121_000, 5000, 50, cfg).active).toBe(true);
  });

  it('computes amps from surplus and clamps to max', () => {
    const s = new SmartCharger();
    s.step(0, 8000, 50, cfg);
    expect(s.step(60_000, 8000, 50, cfg).amps).toBe(11); // 8000/690 = 11.6
    expect(s.step(70_000, 20_000, 50, cfg).amps).toBe(16);
  });

  it('keeps charging at min current during a short dip and stops after the disable delay', () => {
    const s = new SmartCharger();
    s.step(0, 6000, 50, cfg);
    s.step(60_000, 6000, 50, cfg);
    expect(s.step(70_000, 1000, 50, cfg)).toMatchObject({ active: true, amps: 6 });
    expect(s.step(200_000, 1000, 50, cfg)).toMatchObject({ active: true, amps: 6 });
    expect(s.step(250_000, 1000, 50, cfg)).toMatchObject({ active: false });
  });

  it('recovering surplus cancels the disable timer', () => {
    const s = new SmartCharger();
    s.step(0, 6000, 50, cfg);
    s.step(60_000, 6000, 50, cfg);
    s.step(70_000, 1000, 50, cfg);
    s.step(200_000, 6000, 50, cfg);
    expect(s.step(260_000, 1000, 50, cfg).active).toBe(true);
  });

  it('home battery above supportSoc bridges indefinitely', () => {
    const s = new SmartCharger();
    const c = { ...cfg, supportSoc: 40 };
    s.step(0, 6000, 50, c);
    s.step(60_000, 6000, 50, c);
    const r = s.step(10_000_000, 0, 50, c);
    expect(r).toMatchObject({ active: true, amps: 6 });
    expect(r.reason).toMatch(/bridges/);
    // battery drops below supportSoc → disable delay starts
    expect(s.step(10_010_000, 0, 39, c).active).toBe(true);
    expect(s.step(10_200_000, 0, 39, c).active).toBe(false);
  });

  it('home battery support does not start charging', () => {
    const s = new SmartCharger();
    expect(s.step(0, 0, 100, { ...cfg, supportSoc: 40 }).active).toBe(false);
    expect(s.step(100_000, 0, 100, { ...cfg, supportSoc: 40 }).active).toBe(false);
  });

  it('holds minimum current briefly when inverter data is missing, then pauses', () => {
    const s = new SmartCharger();
    s.step(0, 9000, 50, cfg);
    s.step(60_000, 9000, 50, cfg);
    expect(s.step(70_000, null, null, cfg)).toMatchObject({ active: true, amps: 6 });
    expect(s.step(60_000 + 300_000, null, null, cfg)).toMatchObject({ active: false });
  });

  it('does not start without inverter data', () => {
    const s = new SmartCharger();
    expect(s.step(0, null, null, cfg).active).toBe(false);
  });
});
