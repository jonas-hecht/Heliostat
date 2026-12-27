import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppNotification, CarSettings, ChargingSettings } from '../shared/types.ts';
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
    // like the real car: charging ends at the charge limit
    if (this.cs.charging && this.cs.soc + this.usableGap >= this.cs.chargeLimitSoc) this.cs = { ...this.cs, charging: false, chargingState: 'Complete' };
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
  failLimit = false;
  /** How far the usable SoC stays below the SoC the car compares with its limit. */
  usableGap = 0;

  async chargeStart() {
    this.cmd('start');
    if (this.cs.soc >= this.cs.chargeLimitSoc) throw new TeslaError('command', 'complete');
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
    if (this.failLimit) throw new TeslaError('command', 'unauthorized');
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
  const notes: (AppNotification & { shownInApp: boolean })[] = [];
  let site: SiteInfo['site'] | (() => SiteInfo['site']) = { gridW: 300, batteryW: 0, batterySoc: 50 };
  const ctl = new CarController({
    car: carSettings,
    charging: { ...defaultSettings.charging, ...charging },
    log: nullLogger,
    site: () => ({ site: typeof site === 'function' ? site() : site }),
    onChange: () => {},
    notify: (n, o) => notes.push({ ...n, ...o }),
    persist: () => {},
    factory: () => fake,
    now: () => now,
  });
  ctl.start();
  return {
    ctl,
    fake,
    notes,
    types: () => notes.map((n) => n.type),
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

  it('a closed charge port does not mean unplugged (Model 3 reports it closed with the cable in)', async () => {
    const t = setup({ schedules: [{ id: 's', enabled: true, days: [1, 2, 3, 4, 5, 6, 7], time: '10:30', targetSoc: 70, amps: 10 }] });
    t.fake.sleep = 'awake';
    await t.advance(20_000);
    expect(t.ctl.state.pluggedIn).toBe(true);
    t.fake.port = 'closed';
    t.fake.sleep = 'asleep';
    await t.advance(5 * 60_000);
    expect(t.ctl.state.pluggedIn).toBe(true);
    // the schedule still wakes the car and charges
    await t.advance(30 * 60_000);
    expect(t.fake.wakingCalls()).toEqual(['wake', 'amps:10', 'start']);
  });

  it.each([
    { pluggedIn: false, chargingState: 'Complete', expected: true },
    { pluggedIn: true, chargingState: 'Disconnected', expected: false },
  ])('repairs a stored pluggedIn=$pluggedIn that contradicts the stored state $chargingState', ({ pluggedIn, chargingState, expected }) => {
    const ctl = new CarController({
      car: carSettings,
      charging: defaultSettings.charging,
      log: nullLogger,
      site: () => ({ site: null }),
      onChange: () => {},
      persist: () => {},
      persisted: { car: { pluggedIn, chargingState }, chargePort: 'closed', appStartedCharging: false, run: null, lastScheduleCheck: 0, lastSmartWake: 0 },
      factory: () => new FakeCar(),
    });
    expect(ctl.state.pluggedIn).toBe(expected);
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

  it('continues to the charge limit after min SoC when solar charging is off', async () => {
    const t = setup({ minSoc: 50 });
    t.fake.sleep = 'awake';
    t.fake.cs = { ...t.fake.cs, soc: 35, chargeLimitSoc: 60 };
    await t.advance(20_000);
    expect(t.fake.wakingCalls()).toEqual(['start']);
    t.fake.cs = { ...t.fake.cs, soc: 50 };
    await t.advance(10 * 60_000);
    expect(t.fake.wakingCalls()).toEqual(['start']);
    expect(t.fake.cs.charging).toBe(true);
    t.fake.cs = { ...t.fake.cs, soc: 60 };
    await t.advance(10 * 60_000);
    expect(t.fake.cs.chargingState).toBe('Complete');
    expect(t.fake.wakingCalls()).toEqual(['start']);
  });

  it('stops after min SoC to wait for surplus when solar charging is on', async () => {
    const t = setup({ minSoc: 50, smartEnabled: true });
    t.fake.sleep = 'awake';
    t.fake.cs = { ...t.fake.cs, soc: 35, chargeLimitSoc: 60 };
    await t.advance(20_000);
    t.fake.cs = { ...t.fake.cs, soc: 50 };
    await t.advance(10 * 60_000);
    expect(t.fake.wakingCalls().at(-1)).toBe('stop');
  });

  it('still stops at the schedule target when min SoC started the charging', async () => {
    const schedules = [{ id: 's1', enabled: true, days: [0, 1, 2, 3, 4, 5, 6], time: '10:01', targetSoc: 55, amps: 10 }];
    const t = setup({ minSoc: 50, schedules });
    await t.advance(60_000);
    t.fake.sleep = 'awake';
    t.fake.cs = { ...t.fake.cs, soc: 35 };
    await t.advance(60_000);
    expect(t.fake.cs.charging).toBe(true);
    t.fake.cs = { ...t.fake.cs, soc: 55 };
    await t.advance(10 * 60_000);
    expect(t.fake.wakingCalls().at(-1)).toBe('stop');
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

describe('CarController – schedules raise the charge limit and restore it afterwards', () => {
  const schedules = [{ id: 's', enabled: true, days: [1, 2, 3, 4, 5, 6, 7], time: '10:30', targetSoc: 80, amps: 16 }];
  const atLimit = (t: ReturnType<typeof setup>) => (t.fake.cs = { ...t.fake.cs, soc: 53, chargeLimitSoc: 50, chargingState: 'Complete' });

  it('raises the limit to the target, charges, and restores the normal limit once charging stopped', async () => {
    const t = setup({ schedules });
    atLimit(t);
    await t.advance(34 * 60_000);
    const calls = t.fake.wakingCalls();
    expect(calls).toEqual(['wake', 'limit:80', 'start']);
    expect(t.ctl.state.scheduleLimit).toEqual({ raisedTo: 80, restoreTo: 50 });
    expect(t.ctl.decision.mode).toBe('schedule');

    t.fake.cs = { ...t.fake.cs, soc: 80 }; // target reached – the car stops at the raised limit
    await t.advance(3 * 60_000);
    expect(t.fake.wakingCalls().slice(3)).toEqual(['limit:50']);
    expect(t.fake.cs.chargeLimitSoc).toBe(50);
    expect(t.ctl.state.scheduleLimit).toBeNull();
    expect(t.ctl.state.chargeLimitSoc).toBe(50);
  });

  it('does not touch the limit when the target is below the car limit', async () => {
    const t = setup({ schedules: [{ ...schedules[0], targetSoc: 70 }] }); // car limit 80
    await t.advance(34 * 60_000);
    expect(t.fake.wakingCalls().filter((c) => c.startsWith('limit'))).toEqual([]);
    expect(t.ctl.state.scheduleLimit).toBeNull();
  });

  it('keeps a limit changed in the car (Tesla app) during the schedule instead of restoring', async () => {
    const t = setup({ schedules });
    atLimit(t);
    await t.advance(34 * 60_000);
    t.fake.cs = { ...t.fake.cs, chargeLimitSoc: 90 }; // changed in the Tesla app
    await t.advance(60_000);
    expect(t.ctl.state.scheduleLimit).toBeNull();
    t.fake.cs = { ...t.fake.cs, soc: 80 };
    await t.advance(3 * 60_000);
    expect(t.fake.wakingCalls().filter((c) => c.startsWith('limit'))).toEqual(['limit:80']);
    expect(t.fake.cs.chargeLimitSoc).toBe(90);
  });

  it('a limit set in Heliostat during the schedule becomes the limit restored afterwards', async () => {
    const t = setup({ schedules });
    atLimit(t);
    await t.advance(34 * 60_000);
    await expect(t.ctl.setChargeLimit(60)).resolves.toEqual({ applied: false, pending: false, afterSchedule: true });
    await t.advance(60_000);
    expect(t.fake.cs.chargeLimitSoc).toBe(80); // still raised while the schedule runs
    t.fake.cs = { ...t.fake.cs, soc: 80 };
    await t.advance(3 * 60_000);
    expect(t.fake.cs.chargeLimitSoc).toBe(60);
    expect(t.ctl.state.scheduleLimit).toBeNull();
  });

  it('gives up once if the car refuses the new limit (no retry loop, no start attempts)', async () => {
    const t = setup({ schedules });
    atLimit(t);
    t.fake.failLimit = true;
    await t.advance(2 * 3600_000);
    const calls = t.fake.wakingCalls();
    expect(calls.filter((c) => c.startsWith('limit'))).toHaveLength(1);
    expect(calls).not.toContain('start');
    expect(t.ctl.state.scheduleLimit).toBeNull();
  });

  it('restores the limit only when the car is awake again – it does not wake the car for it', async () => {
    const t = setup({ schedules });
    atLimit(t);
    await t.advance(34 * 60_000);
    // unplugged before the target was reached and asleep right away
    t.fake.cs = { ...t.fake.cs, pluggedIn: false, charging: false, chargingState: 'Disconnected' };
    t.fake.sleep = 'asleep';
    await t.advance(3 * 3600_000);
    expect(t.fake.wakingCalls()).toEqual(['wake', 'limit:80', 'start']);
    expect(t.fake.cs.chargeLimitSoc).toBe(80);
    expect(t.ctl.state.scheduleLimit).toEqual({ raisedTo: 80, restoreTo: 50 });
    t.fake.sleep = 'awake'; // woken by the user
    await t.advance(60_000);
    expect(t.fake.cs.chargeLimitSoc).toBe(50);
    expect(t.ctl.state.scheduleLimit).toBeNull();
  });
});

describe('CarController – wake the car, apply the limit and charge now', () => {
  /** Car seen plugged in at 50 %, then asleep. */
  async function asleep(charging: Partial<ChargingSettings> = {}) {
    const t = setup(charging);
    t.fake.sleep = 'awake';
    await t.advance(20_000);
    t.fake.sleep = 'asleep';
    await t.advance(5 * 60_000);
    expect(t.fake.wakingCalls()).toEqual([]);
    return t;
  }

  it('wakes, sets the limit, charges with full power despite solar charging, and reports the target', async () => {
    const t = await asleep({ smartEnabled: true });
    t.fake.cs = { ...t.fake.cs, requestedAmps: 6 };
    await expect(t.ctl.setChargeLimit(90, { wake: true })).resolves.toEqual({ applied: false, pending: true, waking: true });
    await t.advance(3 * 60_000);
    expect(t.fake.wakingCalls()).toEqual(['wake', 'limit:90', 'amps:16', 'start']);
    expect(t.ctl.decision.mode).toBe('manual');
    expect(t.notes).toEqual([]);

    t.fake.cs = { ...t.fake.cs, soc: 90 };
    await t.advance(60_000);
    expect(t.types()).toEqual(['target-reached']);
    expect(t.notes[0].body).toBe('Car is charged to 90%.');
    await t.advance(30 * 60_000);
    expect(t.types()).toHaveLength(1);
    expect(t.fake.wakingCalls()).toHaveLength(4);
  });

  it('does not start a car that starts by itself when the limit is raised', async () => {
    const t = await asleep();
    const orig = t.fake.setChargeLimit.bind(t.fake);
    t.fake.setChargeLimit = async (p) => {
      await orig(p);
      t.fake.cs = { ...t.fake.cs, charging: true, chargingState: 'Charging' };
    };
    await t.ctl.setChargeLimit(90, { wake: true });
    await t.advance(3 * 60_000);
    expect(t.fake.wakingCalls()).toEqual(['wake', 'limit:90']);
  });

  it('counts as reached when the car completes slightly below the limit (cold battery), and as full charge at 100 %', async () => {
    const t = await asleep();
    await t.ctl.setChargeLimit(100, { wake: true });
    await t.advance(3 * 60_000);
    expect(t.ctl.lastFullChargeAt).toBeNull();
    t.fake.cs = { ...t.fake.cs, soc: 98, charging: false, chargingState: 'Complete' };
    await t.advance(10 * 60_000);
    expect(t.types()).toEqual(['target-reached']);
    expect(t.ctl.lastFullChargeAt).toBeGreaterThan(0);
    expect(t.fake.wakingCalls().filter((c) => c === 'start')).toHaveLength(1);
  });

  it('only applies the limit when the car is not plugged in or already above it', async () => {
    for (const cs of [{ pluggedIn: false, chargingState: 'Disconnected' }, { soc: 95 }]) {
      const t = await asleep();
      t.fake.cs = { ...t.fake.cs, ...cs };
      await t.ctl.setChargeLimit(90, { wake: true });
      await t.advance(10 * 60_000);
      expect(t.fake.wakingCalls()).toEqual(['wake', 'limit:90']);
      expect(t.notes).toEqual([]);
    }
  });

  it('respects charging being stopped in the car', async () => {
    const t = await asleep();
    await t.ctl.setChargeLimit(90, { wake: true });
    await t.advance(3 * 60_000);
    t.fake.cs = { ...t.fake.cs, charging: false, chargingState: 'Stopped' };
    await t.advance(10 * 60_000);
    expect(t.fake.wakingCalls().filter((c) => c === 'start')).toHaveLength(1);
    expect(t.ctl.decision.charge).not.toBe(true);
  });

  it('gives up and notifies once when the car cannot be woken; the limit stays queued', async () => {
    const t = await asleep();
    let wakes = 0;
    t.fake.wakeUp = async () => {
      wakes++;
      throw new TeslaError('unreachable', 'context deadline exceeded');
    };
    await t.ctl.setChargeLimit(90, { wake: true });
    await t.advance(30 * 60_000);
    expect(wakes).toBe(3);
    expect(t.types()).toEqual(['command-failed']);
    expect(t.ctl.state.pendingChargeLimitSoc).toBe(90);
  });

  it('notifies when the car does not start charging', async () => {
    const t = await asleep();
    t.fake.chargeStart = async () => {
      t.fake.calls.push('start');
      throw new TeslaError('command', 'unauthorized');
    };
    await t.ctl.setChargeLimit(90, { wake: true });
    await t.advance(30 * 60_000);
    expect(t.fake.calls.filter((c) => c === 'start')).toHaveLength(3);
    expect(t.types()).toEqual(['command-failed']);
    expect(t.notes[0].body).toContain('unauthorized');
  });
});

describe('CarController – notifications', () => {
  const schedules = [{ id: 's', enabled: true, days: [1, 2, 3, 4, 5, 6, 7], time: '10:30', targetSoc: 70, amps: 10 }];

  it('reports the start of a schedule and its target once each', async () => {
    const t = setup({ schedules });
    await t.advance(35 * 60_000);
    expect(t.types()).toEqual(['schedule-started']);
    t.fake.cs = { ...t.fake.cs, soc: 70 };
    await t.advance(30 * 60_000);
    expect(t.types()).toEqual(['schedule-started', 'target-reached']);
  });

  it('says so when the car is not plugged in or already charged at the start', async () => {
    for (const [cs, text] of [
      [{ pluggedIn: false, chargingState: 'Disconnected' }, 'not plugged in'],
      [{ soc: 75 }, 'already at 75%'],
    ] as const) {
      const t = setup({ schedules });
      t.fake.cs = { ...t.fake.cs, ...cs };
      t.fake.sleep = 'awake';
      await t.advance(35 * 60_000);
      expect(t.types()).toEqual(['schedule-started']);
      expect(t.notes[0].body).toContain(text);
    }
  });

  it('reports a refused charge limit, set directly or queued', async () => {
    const t = setup();
    t.fake.failLimit = true;
    await t.advance(10_000);
    await t.ctl.setChargeLimit(90); // asleep: queued
    expect(t.notes).toEqual([]);
    t.fake.sleep = 'awake';
    await t.advance(30_000);
    expect(t.notes).toMatchObject([{ type: 'command-failed', shownInApp: false }]);
    await expect(t.ctl.setChargeLimit(90)).rejects.toThrow('unauthorized');
    expect(t.notes[1]).toMatchObject({ type: 'command-failed', shownInApp: true });
  });

  it('does not report a limit refused for a schedule (not sent from the GUI)', async () => {
    const t = setup({ schedules: [{ ...schedules[0], targetSoc: 90 }] });
    t.fake.failLimit = true;
    await t.advance(60 * 60_000);
    expect(t.types()).toEqual(['schedule-started']);
  });
});

describe('CarController – car is full slightly below its limit', () => {
  const full = async (charging: Partial<ChargingSettings>, startAt?: number) => {
    const t = setup(charging, startAt);
    t.fake.usableGap = 1;
    t.fake.sleep = 'awake';
    t.fake.cs = { ...t.fake.cs, soc: 49, chargeLimitSoc: 50, charging: true, chargingState: 'Charging' };
    t.setPlant(0, 500);
    await t.advance(60_000);
    expect(t.fake.cs.chargingState).toBe('Complete');
    t.fake.calls = [];
    return t;
  };
  const starts = (t: ReturnType<typeof setup>) => t.fake.calls.filter((c) => c === 'start').length;

  it('does not restart for min SoC', async () => {
    const t = await full({ minSoc: 50 });
    await t.advance(30 * 60_000);
    expect(t.fake.wakingCalls()).toEqual([]);
  });

  it('neither restarts nor wakes the car for solar surplus', async () => {
    const t = await full({ smartEnabled: true, enableDelaySec: 60 });
    t.setPlant(9000, 500);
    await t.advance(30 * 60_000);
    t.fake.sleep = 'asleep';
    await t.advance(2 * 3600_000);
    expect(t.fake.wakingCalls()).toEqual([]);
  });

  it('charges again once the SoC has really dropped, but only once if the car disagrees', async () => {
    const t = await full({ minSoc: 50 });
    t.fake.cs = { ...t.fake.cs, soc: 46 };
    t.fake.usableGap = 4;
    t.fake.sleep = 'asleep';
    await t.advance(60_000);
    t.fake.sleep = 'awake';
    await t.advance(30 * 60_000);
    expect(starts(t)).toBe(1);
  });

  it('does not keep trying when the car refuses to start because it is complete', async () => {
    const t = await full({ minSoc: 50 });
    t.fake.cs = { ...t.fake.cs, soc: 46 };
    t.fake.chargeStart = async () => {
      t.fake.calls.push('start');
      throw new TeslaError('command', 'could not execute command: complete');
    };
    t.fake.sleep = 'asleep';
    await t.advance(60_000);
    t.fake.sleep = 'awake';
    await t.advance(30 * 60_000);
    expect(starts(t)).toBe(1);
  });

  it('charges when the limit is raised', async () => {
    const t = await full({ minSoc: 60 });
    await t.ctl.setChargeLimit(70);
    await t.advance(60_000);
    expect(t.fake.cs.charging).toBe(true);
  });

  it('charges for a schedule with a higher target', async () => {
    const at = new Date(2026, 11, 19, 10, 0).getTime();
    const t = await full({ schedules: [{ id: 's1', enabled: true, days: [1, 2, 3, 4, 5, 6, 7], time: '10:05', targetSoc: 80, amps: 10 }] }, at);
    await t.advance(10 * 60_000);
    expect(t.fake.wakingCalls()).toEqual(['limit:80', 'amps:10', 'start']);
    expect(t.fake.cs.charging).toBe(true);
  });

  it('ends a schedule whose target is already reached, without waking or news', async () => {
    const at = new Date(2026, 11, 19, 10, 0).getTime();
    const t = await full({ schedules: [{ id: 's1', enabled: true, days: [1, 2, 3, 4, 5, 6, 7], time: '10:30', targetSoc: 50, amps: 10 }] }, at);
    t.fake.sleep = 'asleep';
    await t.advance(60 * 60_000);
    expect(t.fake.wakingCalls()).toEqual([]);
    expect(t.types()).not.toContain('target-reached');
    t.fake.sleep = 'awake';
    await t.advance(5 * 60_000);
    expect(t.ctl.decision.activeScheduleId).toBeNull();
    expect(t.types()).not.toContain('target-reached');
  });

  it('ends "charge now" when there is nothing to charge', async () => {
    const t = await full({});
    await t.ctl.setChargeLimit(50, { wake: true });
    await t.advance(3 * 60_000);
    expect(starts(t)).toBe(0);
    t.fake.cs = { ...t.fake.cs, soc: 48 };
    t.fake.sleep = 'asleep';
    await t.advance(3600_000);
    expect(t.fake.wakingCalls()).toEqual(['limit:50']);
  });

  it('does not flip between min SoC and waiting for surplus', async () => {
    const t = setup({ minSoc: 50, smartEnabled: true });
    t.fake.sleep = 'awake';
    t.fake.cs = { ...t.fake.cs, soc: 45 };
    t.setPlant(0, 500);
    await t.advance(60_000);
    expect(t.fake.cs.charging).toBe(true);
    for (let i = 0; i < 5; i++) {
      t.fake.cs = { ...t.fake.cs, soc: 50 };
      await t.advance(10 * 60_000);
      t.fake.sleep = 'asleep';
      await t.advance(60_000);
      t.fake.cs = { ...t.fake.cs, soc: 49 };
      t.fake.sleep = 'awake';
      await t.advance(5 * 60_000);
    }
    expect(starts(t)).toBe(1);
  });
});
