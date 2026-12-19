import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CarSettings, ChargingSettings } from '../shared/types.ts';
import type { BodyControllerState, ChargeState } from '../server/devices/tesla.ts';
import { TeslaError } from '../server/devices/tesla.ts';
import { nullLogger } from '../server/log.ts';
import { CarController, type CarVehicle, type SiteInfo } from '../server/services/car.ts';
import { defaultSettings } from '../server/settings.ts';

// A fake car – never talks to a real vehicle.
class FakeCar implements CarVehicle {
  calls: string[] = [];
  sleep: 'awake' | 'asleep' = 'asleep';
  port: 'open' | 'closed' = 'open';
  cs: ChargeState = {
    timestamp: 0,
    chargingState: 'Stopped',
    pluggedIn: true,
    charging: false,
    soc: 50,
    chargeLimitSoc: 80,
    requestedAmps: 16,
    maxAmps: 16,
    actualAmps: 0,
    voltage: 230,
    phases: 3,
    powerW: 0,
    energyAddedKwh: 0,
    chargePortLatch: 'Engaged',
    cable: 'IEC',
  };

  async bodyControllerState(): Promise<BodyControllerState> {
    this.calls.push('bcs');
    return { sleep: this.sleep, chargePort: this.port, userPresent: false, locked: true };
  }
  async chargeState(): Promise<ChargeState> {
    this.calls.push('read');
    if (this.sleep === 'asleep') throw new TeslaError('asleep', 'vehicle is sleeping');
    const amps = this.cs.charging ? this.cs.requestedAmps : 0;
    return { ...this.cs, actualAmps: amps, powerW: amps * 690 };
  }
  private cmd(name: string) {
    this.calls.push(name);
    this.sleep = 'awake'; // every command wakes the car – like the real proxy
  }
  async wakeUp() {
    this.cmd('wake');
  }
  async chargeStart() {
    this.cmd('start');
    this.cs = { ...this.cs, charging: true, chargingState: 'Charging' };
  }
  async chargeStop() {
    this.cmd('stop');
    this.cs = { ...this.cs, charging: false, chargingState: 'Stopped' };
  }
  async setChargingAmps(a: number) {
    this.cmd(`amps:${a}`);
    this.cs = { ...this.cs, requestedAmps: a };
  }
  async setChargeLimit(p: number) {
    this.cmd(`limit:${p}`);
    this.cs = { ...this.cs, chargeLimitSoc: p };
  }

  /** Commands that wake / keep the car awake */
  wakingCalls(): string[] {
    return this.calls.filter((c) => c !== 'bcs' && c !== 'read');
  }
}

const carSettings: CarSettings = { ...defaultSettings.car, enabled: true, proxyUrl: 'http://proxy', vin: 'VIN', minAmps: 6, maxAmps: 16 };

function setup(charging: Partial<ChargingSettings> = {}, startAt = new Date(2026, 11, 19, 10, 0).getTime()) {
  let now = startAt;
  const fake = new FakeCar();
  let site: SiteInfo['site'] | (() => SiteInfo['site']) = { gridW: 300, batteryW: 0, batterySoc: 50 };
  const ctl = new CarController({
    car: carSettings,
    charging: { ...defaultSettings.charging, ...charging },
    log: nullLogger,
    site: () => ({ site: typeof site === 'function' ? site() : site }),
    onChange: () => {},
    persist: () => {},
    factory: () => fake,
    now: () => now,
  });
  ctl.start();
  return {
    ctl,
    fake,
    advance: async (ms: number, step = 5000) => {
      const end = now + ms;
      while (now < end) {
        now = Math.min(end, now + step);
        await ctl.tick();
      }
    },
    setSite: (s: SiteInfo['site'] | (() => SiteInfo['site'])) => (site = s),
    /** Simple plant model: grid = house + car − PV */
    setPlant: (pvW: number, houseW: number) =>
      (site = () => ({ gridW: houseW + (fake.cs.charging ? fake.cs.requestedAmps * 690 : 0) - pvW, batteryW: 0, batterySoc: 50 })),
    now: () => now,
  };
}

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
afterEach(() => vi.useRealTimers());

describe('CarController – never wakes the car unnecessarily', () => {
  it('only checks the sleep state while the car sleeps (no surplus, no schedule)', async () => {
    const t = setup({ smartEnabled: true });
    await t.advance(3 * 3600_000);
    expect(t.fake.wakingCalls()).toEqual([]);
    expect(t.fake.calls.filter((c) => c === 'read')).toHaveLength(0);
  });

  it('does not wake for min SoC', async () => {
    const t = setup({ minSoc: 90 });
    await t.advance(3600_000);
    expect(t.fake.wakingCalls()).toEqual([]);
  });

  it('does not wake for smart charging when the charge port is closed', async () => {
    const t = setup({ smartEnabled: true, enableDelaySec: 60 });
    t.fake.port = 'closed';
    t.setSite({ gridW: -8000, batteryW: 0, batterySoc: 50 });
    await t.advance(3600_000);
    expect(t.fake.wakingCalls()).toEqual([]);
  });

  it('does not wake for smart charging when the car is not known to be plugged in', async () => {
    const t = setup({ smartEnabled: true, enableDelaySec: 60 });
    t.setSite({ gridW: -8000, batteryW: 0, batterySoc: 50 });
    await t.advance(3600_000); // never seen awake → pluggedIn unknown
    expect(t.fake.wakingCalls()).toEqual([]);
  });

  it('stops reading charge data when idle so the car can fall asleep', async () => {
    const t = setup({ smartEnabled: true });
    t.fake.sleep = 'awake';
    t.fake.cs = { ...t.fake.cs, pluggedIn: false, chargingState: 'Disconnected', chargePortLatch: '' };
    t.fake.port = 'closed';
    await t.advance(30 * 60_000);
    const reads = t.fake.calls.filter((c) => c === 'read').length;
    expect(reads).toBeLessThanOrEqual(2); // on wake-up + one follow-up
    expect(t.fake.wakingCalls()).toEqual([]);
  });

  it('does not send commands while asleep even if it wants to stop charging', async () => {
    const t = setup({ smartEnabled: true });
    await t.advance(10 * 60_000);
    expect(t.fake.wakingCalls()).toEqual([]);
  });
});

describe('CarController – wakes only for schedules and the smart threshold', () => {
  it('wakes once when a schedule starts and charges to the target', async () => {
    const t = setup({ schedules: [{ id: 's', enabled: true, days: [1, 2, 3, 4, 5, 6, 7], time: '10:30', targetSoc: 70, amps: 10 }] });
    await t.advance(29 * 60_000);
    expect(t.fake.wakingCalls()).toEqual([]);
    await t.advance(5 * 60_000);
    expect(t.fake.wakingCalls()).toContain('wake');
    expect(t.fake.wakingCalls()).toContain('amps:10');
    expect(t.fake.wakingCalls()).toContain('start');
    expect(t.ctl.decision.mode).toBe('schedule');
    // reaches target → stop
    t.fake.cs = { ...t.fake.cs, soc: 70 };
    await t.advance(3 * 60_000);
    expect(t.fake.wakingCalls()).toContain('stop');
    expect(t.fake.wakingCalls().filter((c) => c === 'wake')).toHaveLength(1);
  });

  it('does not wake for a schedule when the charge port is closed', async () => {
    const t = setup({ schedules: [{ id: 's', enabled: true, days: [1, 2, 3, 4, 5, 6, 7], time: '10:30', targetSoc: 70, amps: 10 }] });
    t.fake.port = 'closed';
    await t.advance(3 * 3600_000);
    expect(t.fake.wakingCalls()).toEqual([]);
  });

  it('wakes a schedule at most twice if the car turns out not to be plugged in', async () => {
    const t = setup({ schedules: [{ id: 's', enabled: true, days: [1, 2, 3, 4, 5, 6, 7], time: '10:30', targetSoc: 70, amps: 10 }] });
    t.fake.cs = { ...t.fake.cs, pluggedIn: false, chargingState: 'Disconnected' };
    await t.advance(40 * 60_000);
    // after the wake it reads "not plugged in"; then let it sleep again
    t.fake.sleep = 'asleep';
    await t.advance(5 * 3600_000);
    expect(t.fake.wakingCalls().filter((c) => c === 'wake').length).toBeLessThanOrEqual(1);
  });

  it('wakes for smart charging after the enable delay when plugged in, then charges with surplus amps', async () => {
    const t = setup({ smartEnabled: true, enableDelaySec: 60, disableDelaySec: 180 });
    // learn that the car is plugged in: it wakes by itself briefly (e.g. plug-in), then sleeps
    t.fake.sleep = 'awake';
    await t.advance(20_000);
    expect(t.ctl.state.pluggedIn).toBe(true);
    t.fake.sleep = 'asleep';
    await t.advance(60_000);
    const before = t.fake.wakingCalls().length;
    expect(before).toBe(0);

    t.setSite({ gridW: -6000, batteryW: 0, batterySoc: 50 });
    await t.advance(30_000);
    expect(t.fake.wakingCalls()).toEqual([]); // still within enable delay
    await t.advance(60_000);
    expect(t.fake.wakingCalls()).toContain('wake');
    await t.advance(60_000);
    expect(t.fake.wakingCalls()).toContain('start');
    expect(t.fake.wakingCalls()).toContain('amps:8'); // 6000 W / 690 W/A
  });

  it('smart wake has a cooldown', async () => {
    const t = setup({ smartEnabled: true, enableDelaySec: 0 });
    t.fake.sleep = 'awake';
    await t.advance(20_000);
    t.fake.sleep = 'asleep';
    t.setSite({ gridW: -6000, batteryW: 0, batterySoc: 50 });
    // simulate the car going back to sleep immediately after every wake
    const origWake = t.fake.wakeUp.bind(t.fake);
    t.fake.wakeUp = async () => {
      await origWake();
      t.fake.sleep = 'asleep';
    };
    await t.advance(10 * 60_000);
    expect(t.fake.calls.filter((c) => c === 'wake')).toHaveLength(1);
  });
});

describe('CarController – charging control while awake', () => {
  it('stops charging the car started on its own when smart charging has no surplus', async () => {
    const t = setup({ smartEnabled: true });
    t.fake.sleep = 'awake';
    t.fake.cs = { ...t.fake.cs, charging: true, chargingState: 'Charging', actualAmps: 16, powerW: 11000 };
    t.setSite({ gridW: 11000, batteryW: 0, batterySoc: 50 });
    await t.advance(20_000);
    expect(t.fake.wakingCalls()).toContain('stop');
  });

  it('is hands-off when smart charging is disabled', async () => {
    const t = setup({ smartEnabled: false });
    t.fake.sleep = 'awake';
    t.fake.cs = { ...t.fake.cs, charging: true, chargingState: 'Charging', actualAmps: 16, powerW: 11000 };
    await t.advance(5 * 60_000);
    expect(t.fake.wakingCalls()).toEqual([]);
    expect(t.ctl.decision.mode).toBe('hands-off');
  });

  it('charges with max amps below min SoC when awake', async () => {
    const t = setup({ minSoc: 60 });
    t.fake.sleep = 'awake';
    t.fake.cs = { ...t.fake.cs, requestedAmps: 8 };
    await t.advance(20_000);
    expect(t.fake.wakingCalls()).toEqual(['amps:16', 'start']);
  });

  it('follows the surplus, adjusting amps at most every 30 s', async () => {
    const t = setup({ smartEnabled: true, enableDelaySec: 0 });
    t.fake.sleep = 'awake';
    t.setPlant(6500, 500); // 6000 W surplus
    await t.advance(20_000);
    expect(t.fake.wakingCalls()).toEqual(['amps:8', 'start']);
    t.setPlant(9000, 500); // 8500 W surplus → 12 A
    const ampsCalls = () => t.fake.wakingCalls().filter((c) => c.startsWith('amps:'));
    await t.advance(5 * 60_000);
    expect(ampsCalls()).toEqual(['amps:8', 'amps:12']);
    t.setPlant(4000, 500); // 3500 W < min power 4140 W → min current, then stop after the disable delay
    await t.advance(60_000);
    expect(ampsCalls().at(-1)).toBe('amps:6');
    await t.advance(5 * 60_000);
    expect(t.fake.wakingCalls().at(-1)).toBe('stop');
  });
});

describe('CarController – charge limit', () => {
  it('sets the limit immediately when awake', async () => {
    const t = setup();
    t.fake.sleep = 'awake';
    await t.advance(10_000);
    await expect(t.ctl.setChargeLimit(90)).resolves.toEqual({ applied: true, pending: false });
    expect(t.fake.calls).toContain('limit:90');
  });

  it('queues the limit while asleep and applies it when the car wakes by itself', async () => {
    const t = setup();
    await t.advance(10_000);
    await expect(t.ctl.setChargeLimit(90)).resolves.toEqual({ applied: false, pending: true });
    await t.advance(10 * 60_000);
    expect(t.fake.wakingCalls()).toEqual([]);
    t.fake.sleep = 'awake';
    await t.advance(30_000);
    expect(t.fake.calls).toContain('limit:90');
    expect(t.ctl.state.pendingChargeLimitSoc).toBeNull();
  });
});
