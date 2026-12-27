import type { AppNotification, CarDecision, CarSettings, CarState, ChargeLimitResult, ChargingSettings } from '../../shared/types.ts';
import { decide, RESUME_DELTA } from '../control/decide.ts';
import { MAX_RUN_MS, runEnded, startsBetween, type ScheduleRun } from '../control/schedule.ts';
import { computeSurplus, SmartCharger, type SiteSnapshot, type SmartResult } from '../control/smart.ts';
import type { BodyControllerState, ChargeState, ClosureState } from '../devices/tesla.ts';
import { linkProblem, TeslaBleProxy, TeslaError } from '../devices/tesla.ts';
import { errMsg, type Logger } from '../log.ts';
import { ConnectionLog } from './connection-log.ts';

/**
 * Car controller. Polling policy (see README "Sleep behaviour"):
 *  - body_controller_state (never wakes, never keeps awake) every 15 s.
 *  - charge_state only while the car is awake AND one of: it is charging, a command was just sent,
 *    the car just woke up / the charge port changed (a couple of reads), or Heliostat needs to act.
 *    Otherwise no reads, so the car can fall asleep (~2 min after the last read).
 *  - The car is woken only (a) when a schedule starts and (b) when the smart charging threshold
 *    is reached, and in both cases only if it is (probably) plugged in and below its limit, and
 *    (c) when the user asked for it while changing the charge limit ("charge now").
 *
 * Charge now: applies the new limit right away and charges to it with full power, whatever the sun
 * does. Ends at the limit, when unplugged, when stopped in the car, or after 12 h.
 *
 * Charge limit: the limit set in the car is the source of truth. A schedule whose target is above
 * it raises the car's limit to the target while it runs; once the run is over and the car has
 * stopped charging, the previous ("normal") limit is set again. If the limit is changed in the car
 * (Tesla app) in between, that change wins and nothing is restored.
 */

export interface CarVehicle {
  bodyControllerState(): Promise<BodyControllerState>;
  chargeState(): Promise<ChargeState>;
  wakeUp(): Promise<void>;
  chargeStart(): Promise<void>;
  chargeStop(): Promise<void>;
  setChargingAmps(amps: number): Promise<void>;
  setChargeLimit(percent: number): Promise<void>;
}

export interface SiteInfo {
  site: SiteSnapshot | null;
}

/** The user asked to wake the car, apply the charge limit and charge to it. */
interface ManualCharge {
  startedAt: number;
  wakeAttempts: number;
  lastWakeAt: number;
  startFailures: number;
  /** The car was seen charging, i.e. reaching the limit is news. */
  sawCharging: boolean;
}

/** `shownInApp`: the page that caused the notification already shows the problem itself. */
export type Notify = (n: AppNotification, opts: { shownInApp: boolean }) => void;

/** The car reported "Complete": its limit and SoC at that time. */
interface CompletedCharge {
  limit: number;
  soc: number;
}

/** Persisted between restarts. */
export interface CarPersisted {
  car: Partial<CarState>;
  chargePort: ClosureState;
  appStartedCharging: boolean;
  run: ScheduleRun | null;
  lastScheduleCheck: number;
  lastSmartWake: number;
  manual?: ManualCharge | null;
  completed?: CompletedCharge | null;
  lastFullChargeAt?: number | null;
}

const BCS_INTERVAL_MS = 15_000;
const BCS_BACKOFF_MS = 60_000;
const BCS_OUT_OF_RANGE_MS = 120_000;
const READ_CHARGING_MS = 30_000;
/** The proxy caches vehicle_data for 30 s; data read earlier than this after a command is stale. */
const PROXY_CACHE_MS = 31_000;
/** Data younger than this is good enough to act on. */
const FRESH_DATA_MS = 90_000;
const AMPS_CHANGE_MIN_INTERVAL_MS = 30_000;
const SMART_WAKE_COOLDOWN_MS = 15 * 60_000;
const SCHEDULE_WAKE_RETRY_MS = 5 * 60_000;
const LIMIT_RESTORE_RETRY_MS = 5 * 60_000;
const LIMIT_RESTORE_ATTEMPTS = 3;
const MANUAL_ATTEMPTS = 3;
const MANUAL_WAKE_RETRY_MS = 30_000;
/** Give up on "charge now" if the car did not deliver any data this long after the request. */
const MANUAL_NO_DATA_MS = 5 * 60_000;
const TICK_MS = 5_000;

export class CarController {
  state: CarState;
  decision: CarDecision = {
    mode: 'idle',
    charge: null,
    amps: null,
    reason: 'Starting…',
    activeScheduleId: null,
    surplusW: null,
  };

  /** When the car last completed a charge to 100 % (ms). */
  lastFullChargeAt: number | null;

  private vehicle: CarVehicle | null = null;
  private carSettings: CarSettings;
  private charging: ChargingSettings;
  private readonly smart = new SmartCharger();
  private chargePort: ClosureState = 'unknown';
  private appStartedCharging = false;
  private run: ScheduleRun | null = null;
  private manual: ManualCharge | null = null;
  private completed: CompletedCharge | null = null;
  private lastScheduleCheck: number;
  private lastSmartWake = 0;
  private lastScheduleWake = 0;
  /** Wake attempts for the current schedule run (max 2, the 2nd only if the 1st yielded no data). */
  private scheduleWakes = 0;

  private nextBcsAt = 0;
  private readRequests: number[] = [];
  private lastCommandAt = 0;
  private lastAmpsChangeAt = 0;
  private wakeRequestedAt = 0;
  private lastRestoreAttempt = 0;
  private restoreAttempts = 0;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = true;

  private readonly log: Logger;
  private readonly connLog: ConnectionLog;
  /** The car has been reached via BLE at least once since start. */
  private bleSeen = false;
  private readonly siteInfo: () => SiteInfo;
  private readonly onChange: () => void;
  private readonly notify: Notify;
  private readonly persist: (p: CarPersisted) => void;
  private readonly factory: (s: CarSettings) => CarVehicle;
  private readonly now: () => number;

  constructor(opts: {
    car: CarSettings;
    charging: ChargingSettings;
    log: Logger;
    site: () => SiteInfo;
    onChange: () => void;
    notify?: Notify;
    persisted?: CarPersisted;
    persist: (p: CarPersisted) => void;
    factory?: (s: CarSettings) => CarVehicle;
    now?: () => number;
  }) {
    this.carSettings = opts.car;
    this.charging = opts.charging;
    this.log = opts.log;
    this.connLog = new ConnectionLog(opts.log, 'Car (BLE)');
    this.connLog.unstable = opts.car.unstableConnection === true;
    this.siteInfo = opts.site;
    this.onChange = opts.onChange;
    this.notify = opts.notify ?? (() => {});
    this.persist = opts.persist;
    this.factory = opts.factory ?? ((s) => new TeslaBleProxy(s.proxyUrl, s.vin));
    this.now = opts.now ?? Date.now;
    const p = opts.persisted;
    this.state = {
      configured: false,
      proxyReachable: false,
      link: null,
      sleep: 'unknown',
      pluggedIn: null,
      charging: null,
      chargingState: null,
      soc: null,
      chargeLimitSoc: null,
      pendingChargeLimitSoc: null,
      scheduleLimit: null,
      requestedAmps: null,
      actualAmps: null,
      powerW: null,
      phases: null,
      energyAddedKwh: null,
      lastDataUpdate: null,
      lastSleepCheck: null,
      lastError: null,
      ...(p?.car ?? {}),
    };
    this.state.configured = this.isConfigured();
    // Older versions wrongly derived "plugged in" from the charge port door or latch: trust the last charging state instead.
    const cs = this.state.chargingState;
    if (this.state.pluggedIn !== null && cs && cs !== 'Unknown') this.state.pluggedIn = cs !== 'Disconnected';
    this.chargePort = p?.chargePort ?? 'unknown';
    this.appStartedCharging = p?.appStartedCharging ?? false;
    this.run = p?.run ?? null;
    this.lastScheduleCheck = p?.lastScheduleCheck ?? this.now();
    this.lastSmartWake = p?.lastSmartWake ?? 0;
    this.manual = p?.manual ?? null;
    this.completed = p?.completed ?? null;
    this.lastFullChargeAt = p?.lastFullChargeAt ?? null;
  }

  // ------------------------------------------------------------------ lifecycle

  start(): void {
    this.stopped = false;
    this.state.configured = this.isConfigured();
    if (!this.state.configured) {
      this.decision = { ...this.decision, reason: 'No car configured' };
      return;
    }
    this.vehicle = this.factory(this.carSettings);
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.vehicle = null;
  }

  updateSettings(car: CarSettings, charging: ChargingSettings): void {
    const reconnect = car.proxyUrl !== this.carSettings.proxyUrl || car.vin !== this.carSettings.vin || car.enabled !== this.carSettings.enabled;
    if (charging.smartEnabled !== this.charging.smartEnabled) {
      this.log.info(`Smart charging ${charging.smartEnabled ? 'enabled' : 'disabled'}`);
      this.smart.reset();
    }
    this.carSettings = car;
    this.charging = charging;
    this.connLog.unstable = car.unstableConnection === true;
    if (this.run && !charging.schedules.some((s) => s.id === this.run!.scheduleId && s.enabled)) {
      this.endRun('schedule-removed');
    }
    if (reconnect) {
      this.stop();
      this.start();
    } else {
      this.kick();
    }
    this.save();
  }

  /**
   * Set the car's (normal) charge limit. Applied now if the car is awake, otherwise when it wakes up
   * next. While a schedule has raised the limit, this changes the limit restored after the schedule.
   * With `wake`, a sleeping car is woken to apply the limit now, and charges to it right away.
   */
  async setChargeLimit(percent: number, opts: { wake?: boolean } = {}): Promise<ChargeLimitResult> {
    if (!this.vehicle) throw new Error('No car configured');
    // the new limit is already reached: nothing left to charge now
    if (this.manual && this.reached(percent)) this.manual = null;
    if (this.state.scheduleLimit) {
      const waking = opts.wake === true && !this.run; // a running schedule decides itself about charging
      this.state.scheduleLimit = { ...this.state.scheduleLimit, restoreTo: percent, requested: true };
      this.state.pendingChargeLimitSoc = null;
      if (waking) this.startManual(percent);
      else this.log.info(`Charge limit ${percent}% will be set after the schedule`);
      this.save();
      this.onChange();
      this.kick();
      return waking ? { applied: false, pending: true, waking: true } : { applied: false, pending: false, afterSchedule: true };
    }
    if (this.state.sleep === 'awake' && this.recentlyChecked()) {
      try {
        await this.withVehicle((v) => v.setChargeLimit(percent));
      } catch (err) {
        this.notifyFailure(`Setting the charge limit to ${percent}% failed: ${errMsg(err)}`, { shownInApp: true });
        throw err;
      }
      this.lastCommandAt = this.now();
      this.state.chargeLimitSoc = percent;
      this.state.pendingChargeLimitSoc = null;
      this.log.info(`Charge limit set to ${percent}%`);
      if (opts.wake) this.startManual(percent);
      this.requestRead(PROXY_CACHE_MS);
      this.save();
      this.onChange();
      return { applied: true, pending: false };
    }
    this.state.pendingChargeLimitSoc = percent;
    if (opts.wake) {
      this.startManual(percent);
      this.save();
      this.onChange();
      this.kick();
      return { applied: false, pending: true, waking: true };
    }
    this.log.info(`Charge limit ${percent}% will be applied when the car is awake next time (not waking it)`);
    this.save();
    this.onChange();
    return { applied: false, pending: true };
  }

  // ------------------------------------------------------------------ main loop

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.loop(), ms);
  }

  private kick(): void {
    if (!this.running) this.schedule(0);
  }

  private async loop(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      await this.tick();
    } catch (err) {
      this.log.error(`Car control error: ${errMsg(err)}`);
    } finally {
      this.running = false;
      this.save();
      this.onChange();
      this.schedule(TICK_MS);
    }
  }

  /** One control cycle. Public for tests. */
  async tick(): Promise<void> {
    const v = this.vehicle;
    if (!v) return;
    let now = this.now();

    // 1) sleep state & charge port (never wakes the car)
    if (now >= this.nextBcsAt) await this.checkBodyController(v);

    // 2) schedules that started since the last tick
    now = this.now();
    for (const { schedule, at } of startsBetween(this.charging.schedules, this.lastScheduleCheck, now)) {
      this.run = { scheduleId: schedule.id, startedAt: at, targetSoc: schedule.targetSoc, amps: schedule.amps, sawPluggedIn: false };
      this.log.info(`Schedule ${schedule.time} started: charge to ${schedule.targetSoc}% with ${schedule.amps} A`);
      this.lastScheduleWake = 0;
      this.scheduleWakes = 0;
      // not for a start that was missed long ago (server was down)
      if (now - at < MAX_RUN_MS) this.notifyScheduleStarted(this.run);
    }
    this.lastScheduleCheck = now;

    // 3) read charge data when needed (only while awake)
    if (this.state.sleep === 'awake' && this.needsRead(now)) await this.readChargeState(v);

    // 4) end schedule runs
    if (this.run) {
      const fresh = this.dataFresh(now);
      if (fresh && this.state.pluggedIn) this.run.sawPluggedIn = true;
      const reached = this.reached(this.run.targetSoc);
      if (fresh && this.state.soc !== null && !reached) this.run.sawBelowTarget = true;
      const end = runEnded(this.run, now, this.charging.schedules, { reached, pluggedIn: this.state.pluggedIn, fresh });
      if (end) this.endRun(end);
    }
    if (this.manual) this.checkManual(this.manual, now);

    // 5) smart charging & decision
    const { surplusW, smart } = this.evaluateSmart(now);
    const limit = this.effectiveLimit();
    this.decision = decide({
      charging: this.charging,
      car: this.carSettings,
      carData: this.state.lastDataUpdate === null ? null : { ...this.state, chargeLimitSoc: limit },
      limitReached: this.reached(limit),
      smart,
      run: this.run,
      manualTargetSoc: this.manual ? this.normalLimit() : null,
      appStartedCharging: this.appStartedCharging,
      carCharging: this.state.charging === true,
      surplusW,
    });

    // 6) act
    if (this.state.sleep === 'awake') {
      await this.applyPendingLimit(v);
      await this.applyScheduleLimit(v, now);
      await this.act(v, now);
    } else {
      await this.maybeWake(v, smart, now);
    }
  }

  /** The limit the car will charge to: a running schedule raises it to its target (unless that failed). */
  private effectiveLimit(): number | null {
    const limit = this.state.chargeLimitSoc;
    const run = this.run;
    if (limit === null || !run || run.limitFailed || this.state.pluggedIn === false) return limit;
    return Math.max(limit, run.targetSoc);
  }

  /**
   * Whether charging to `target` would achieve nothing. The car compares its limit with a SoC that can be higher than
   * the usable one we get (cold battery), so once it says "Complete", that counts until the SoC has really dropped.
   */
  private reached(target: number | null): boolean {
    const { soc } = this.state;
    if (soc === null || target === null) return false;
    if (soc >= target) return true;
    return this.completed !== null && target <= this.completed.limit && soc > this.completed.soc - RESUME_DELTA;
  }

  /** The user's own limit: what the car charges to unless a schedule raised it. */
  private normalLimit(): number | null {
    return this.state.pendingChargeLimitSoc ?? this.state.scheduleLimit?.restoreTo ?? this.state.chargeLimitSoc;
  }

  // ------------------------------------------------------------------ charge now

  private startManual(percent: number): void {
    this.log.info(`Charge now requested: apply charge limit ${percent}% and charge to it`);
    this.manual = { startedAt: this.now(), wakeAttempts: 0, lastWakeAt: 0, startFailures: 0, sawCharging: false };
  }

  /** Ends "charge now" when there is nothing (left) to do. */
  private checkManual(m: ManualCharge, now: number): void {
    const { lastDataUpdate, pluggedIn, soc } = this.state;
    const limit = this.normalLimit();
    if (lastDataUpdate === null || lastDataUpdate <= m.startedAt) {
      if (now - m.startedAt > MANUAL_NO_DATA_MS) this.failManual(this.notWokenText());
    } else if (pluggedIn === false) {
      this.log.info('Charge now: car is not plugged in');
      this.manual = null;
    } else if (this.reached(limit)) {
      this.manual = null;
      if (m.sawCharging) this.notifyTargetReached(soc);
    } else if (now - m.startedAt > MAX_RUN_MS) {
      this.log.info('Charge now: ended after 12 h');
      this.manual = null;
    }
  }

  private failManual(text: string): void {
    this.manual = null;
    this.log.warn(`Charge now failed: ${text}`);
    this.notifyFailure(text);
  }

  private notWokenText(): string {
    return `The car could not be woken. The charge limit of ${this.normalLimit()}% will be set when it is awake next time.`;
  }

  // ------------------------------------------------------------------ notifications

  private notifyScheduleStarted(run: ScheduleRun): void {
    const { soc, pluggedIn } = this.state;
    const name = this.carSettings.name;
    let body: string;
    if (this.reached(run.targetSoc)) body = `${name} is already at ${soc}% (target ${run.targetSoc}%).`;
    else if (pluggedIn === false) body = `${name} is not plugged in. Plug it in to charge to ${run.targetSoc}%.`;
    else body = `Charging ${name} ${soc === null ? '' : `from ${soc}% `}to ${run.targetSoc}% with ${run.amps} A.`;
    this.notify({ type: 'schedule-started', title: 'Schedule started', body }, { shownInApp: false });
  }

  private notifyTargetReached(soc: number | null): void {
    const body = soc === null ? `${this.carSettings.name} is charged.` : `${this.carSettings.name} is charged to ${soc}%.`;
    this.notify({ type: 'target-reached', title: 'Charging target reached', body }, { shownInApp: false });
  }

  private notifyFailure(body: string, opts = { shownInApp: false }): void {
    this.notify({ type: 'command-failed', title: `${this.carSettings.name}: command failed`, body }, opts);
  }

  // ------------------------------------------------------------------ steps

  private async checkBodyController(v: CarVehicle): Promise<void> {
    const now = this.now();
    try {
      const bcs = await v.bodyControllerState();
      const prevSleep = this.state.sleep;
      const prevPort = this.chargePort;
      if (!this.state.proxyReachable || (this.state.link ?? 'ok') !== 'ok') {
        if (this.bleSeen) this.connLog.restored('Car reachable via BLE again');
        else this.log.info('Car reachable via BLE');
      }
      this.bleSeen = true;
      this.state.proxyReachable = true;
      this.state.link = 'ok';
      this.state.lastSleepCheck = now;
      this.state.lastError = null;
      this.state.sleep = bcs.sleep;
      this.chargePort = bcs.chargePort;
      this.nextBcsAt = now + BCS_INTERVAL_MS;

      if (bcs.sleep !== prevSleep && prevSleep !== 'unknown') {
        this.log.info(`Car is ${bcs.sleep === 'awake' ? 'awake' : bcs.sleep === 'asleep' ? 'asleep' : 'in unknown sleep state'}`);
      }
      if (bcs.sleep === 'awake' && prevSleep !== 'awake') {
        // woke up (plug-in, user, own schedule, or us): look once now and once a bit later
        this.requestRead(0);
        this.requestRead(150_000);
      }
      // The charge port state is only a hint that something happened (plug-in/out): the Model 3 reports
      // it "closed" with the cable inserted too, so it never decides whether the car is plugged in.
      if (bcs.chargePort !== prevPort && prevPort !== 'unknown') {
        this.log.debug(`Charge port ${bcs.chargePort}`);
        this.requestRead(0);
        this.requestRead(30_000);
        this.requestRead(150_000);
      }
      if (bcs.sleep === 'asleep') {
        this.state.charging = false;
        this.state.powerW = 0;
        this.state.actualAmps = 0;
        this.readRequests = [];
      }
    } catch (err) {
      const msg = errMsg(err);
      const kind = err instanceof TeslaError ? err.kind : 'proxy';
      const outOfRange = /not in range|deadline exceeded|failed to scan/i.test(msg);
      if (kind === 'unreachable' && !(err instanceof TeslaError && /proxy not reachable/.test(err.message))) {
        if ((this.state.link ?? 'ok') === 'ok') this.connLog.lost(`Car not reachable via BLE: ${msg}`, now);
        else this.connLog.stillLost(now);
        this.state.link = linkProblem(msg);
        this.state.proxyReachable = true;
      } else {
        if (this.state.proxyReachable) this.connLog.lost(`BLE proxy error: ${msg}`, now);
        else this.connLog.stillLost(now);
        this.state.proxyReachable = !(err instanceof TeslaError && err.message.includes('proxy not reachable'));
      }
      this.state.sleep = 'unknown';
      this.state.lastError = msg;
      this.nextBcsAt = now + (outOfRange ? BCS_OUT_OF_RANGE_MS : BCS_BACKOFF_MS);
    }
  }

  private needsRead(now: number): boolean {
    if (this.readRequests.some((t) => t <= now)) return true;
    const age = this.state.lastDataUpdate === null ? Infinity : now - this.state.lastDataUpdate;
    if (this.state.lastDataUpdate === null) return true;
    if (this.state.charging && age >= READ_CHARGING_MS) return true;
    // A wake that we triggered: keep reading until we got data after the wake.
    if (this.wakeRequestedAt > 0 && (this.state.lastDataUpdate ?? 0) < this.wakeRequestedAt + PROXY_CACHE_MS) return true;
    // Before acting we need reasonably fresh data. Only relevant while plugged in.
    if (this.state.pluggedIn && age >= FRESH_DATA_MS && this.wouldAct()) return true;
    return false;
  }

  /** Whether the current decision differs from what the car does (so we need fresh data to act). */
  private wouldAct(): boolean {
    const d = this.decision;
    if (d.charge === true) return !this.state.charging || d.amps !== this.state.requestedAmps;
    if (d.charge === false) return this.state.charging === true;
    return false;
  }

  private async readChargeState(v: CarVehicle): Promise<void> {
    const now = this.now();
    this.readRequests = this.readRequests.filter((t) => t > now);
    try {
      const cs = await v.chargeState();
      const wasPlugged = this.state.pluggedIn;
      const wasCharging = this.state.charging === true;
      const sinceCommand = now - this.lastCommandAt;
      const stale = sinceCommand < PROXY_CACHE_MS; // cached data from before our last command
      this.state.soc = cs.soc;
      // right after we changed the limit, the proxy still returns the old one
      if (!stale || this.state.chargeLimitSoc === null) this.state.chargeLimitSoc = cs.chargeLimitSoc;
      this.state.pluggedIn = cs.pluggedIn;
      this.state.chargingState = cs.chargingState;
      this.state.energyAddedKwh = cs.energyAddedKwh;
      if (!stale) {
        this.state.charging = cs.charging;
        this.state.requestedAmps = cs.requestedAmps;
        this.state.actualAmps = cs.actualAmps;
        this.state.powerW = cs.powerW;
        this.state.phases = cs.charging && cs.phases > 0 ? cs.phases : this.state.phases;
      }
      this.state.lastDataUpdate = now;
      this.state.lastError = null;
      if (this.wakeRequestedAt && now >= this.wakeRequestedAt + PROXY_CACHE_MS) this.wakeRequestedAt = 0;
      if (wasPlugged !== cs.pluggedIn) {
        this.log.info(cs.pluggedIn ? `Car plugged in (SoC ${cs.soc}%, limit ${cs.chargeLimitSoc}%)` : 'Car unplugged');
        if (!cs.pluggedIn) this.appStartedCharging = false;
      }
      if (this.state.pendingChargeLimitSoc === cs.chargeLimitSoc) this.state.pendingChargeLimitSoc = null;
      if (!stale) {
        if (this.manual && cs.charging) this.manual.sawCharging = true;
        const finished = cs.chargingState === 'Complete' && (wasCharging || this.appStartedCharging);
        if (cs.chargingState !== 'Complete') this.completed = null;
        else if (finished || !this.completed) this.completed = { limit: cs.chargeLimitSoc, soc: finished ? cs.soc : cs.chargeLimitSoc };
        if (finished) {
          this.chargingCompleted(cs);
        } else if (cs.chargingState === 'Stopped' && wasCharging && this.manual?.sawCharging) {
          this.log.info('Charge now: charging was stopped in the car');
          this.manual = null;
        }
      }
    } catch (err) {
      const msg = errMsg(err);
      if (err instanceof TeslaError && err.kind === 'asleep') {
        this.state.sleep = 'asleep';
        this.log.debug('Car fell asleep before charge data could be read');
      } else {
        this.log.warn(`Reading charge state failed: ${msg}`);
        this.state.lastError = msg;
        // retry once later, and re-check whether the car is asleep (proxy handshake errors)
        this.requestRead(30_000);
        this.nextBcsAt = 0;
      }
    }
  }

  /**
   * The car stopped at its own limit. Its usable SoC may stay slightly below the limit (cold battery),
   * so this counts as reaching the target even if the SoC does not.
   */
  private chargingCompleted(cs: ChargeState): void {
    this.log.info(`Charging complete at ${cs.soc}%`);
    this.appStartedCharging = false;
    if (cs.chargeLimitSoc === 100) this.lastFullChargeAt = this.now();
    const manual = this.manual !== null && this.state.pendingChargeLimitSoc === null;
    if (manual) this.manual = null;
    if (this.run && cs.chargeLimitSoc >= this.run.targetSoc) {
      this.run.sawBelowTarget = true;
      this.endRun('target-reached');
    } else if (manual) {
      this.notifyTargetReached(cs.soc);
    }
  }

  private evaluateSmart(now: number): { surplusW: number | null; smart: SmartResult } {
    const { site } = this.siteInfo();
    const carPowerW = this.estimatedCarPower(now);
    const surplusW = site ? computeSurplus(site, carPowerW, this.charging.prioritySoc) : null;
    if (!this.charging.smartEnabled) {
      this.smart.reset();
      return { surplusW, smart: { active: false, amps: null, pendingStart: false, reason: 'Smart charging off' } };
    }
    const phases = this.state.phases && this.state.phases > 0 ? this.state.phases : this.carSettings.phases;
    const smart = this.smart.step(now, surplusW, site?.batterySoc ?? null, {
      minAmps: this.carSettings.minAmps,
      maxAmps: this.carSettings.maxAmps,
      phases,
      voltage: this.carSettings.voltage,
      enableDelayMs: this.charging.enableDelaySec * 1000,
      disableDelayMs: this.charging.disableDelaySec * 1000,
      supportSoc: this.charging.supportSoc,
      staleStopMs: 5 * 60_000,
    });
    return { surplusW, smart };
  }

  /**
   * Car power for the surplus calculation. Right after an amps change the car's reported power lags
   * (proxy cache), so the commanded current is used instead.
   */
  estimatedCarPower(now: number): number {
    if (!this.state.charging || this.state.sleep === 'asleep') return 0;
    const phases = this.state.phases && this.state.phases > 0 ? this.state.phases : this.carSettings.phases;
    if (now - this.lastCommandAt < PROXY_CACHE_MS + 15_000 && this.state.requestedAmps) {
      return this.state.requestedAmps * this.carSettings.voltage * phases;
    }
    return this.state.powerW ?? 0;
  }

  private async act(v: CarVehicle, now: number): Promise<void> {
    const d = this.decision;
    if (!this.dataFresh(now) || !this.state.pluggedIn) return;
    // Right after a command its effect is not visible yet (proxy cache) – don't start again too early.
    const settling = now - this.lastCommandAt < PROXY_CACHE_MS;

    if (d.charge === true && d.amps !== null) {
      if (!this.state.charging) {
        if (settling) return;
        // Starting must never wake a car that fell asleep since the last check – re-check right before.
        if (this.state.lastSleepCheck === null || this.now() - this.state.lastSleepCheck > 1000) {
          await this.checkBodyController(v);
          if (this.state.sleep !== 'awake') return;
        }
        if (this.state.requestedAmps !== d.amps) await this.command(v, `set amps to ${d.amps} A`, (x) => x.setChargingAmps(d.amps!));
        const ok = await this.command(v, `start charging (${d.reason})`, (x) => x.chargeStart(), 'info');
        if (ok) {
          this.state.charging = true;
          this.state.requestedAmps = d.amps;
          // Minimum SoC is a floor, not a target: above it the car carries on to its own limit, as if it had started
          // by itself. A running schedule has a target of its own to stop at.
          this.appStartedCharging = d.mode !== 'min-soc' || this.run !== null;
          this.lastAmpsChangeAt = now;
          this.requestRead(PROXY_CACHE_MS + 2000);
          return;
        }
        const reason = this.state.lastError ?? 'unknown error';
        const full = /complete/i.test(reason);
        if (full && this.completed && this.state.soc !== null && this.effectiveLimit()! <= this.completed.limit) {
          this.completed.soc = this.state.soc;
        }
        if (d.mode === 'manual' && this.manual) {
          if (full) this.manual = null;
          else if (++this.manual.startFailures >= MANUAL_ATTEMPTS) this.failManual(`Charging could not be started: ${reason}`);
        }
      } else if (d.amps !== this.state.requestedAmps && now - this.lastAmpsChangeAt >= AMPS_CHANGE_MIN_INTERVAL_MS) {
        const from = this.state.requestedAmps;
        const ok = await this.command(v, `set amps ${from ?? '?'} → ${d.amps} A`, (x) => x.setChargingAmps(d.amps!), 'debug');
        if (ok) {
          this.state.requestedAmps = d.amps;
          this.lastAmpsChangeAt = now;
          this.requestRead(PROXY_CACHE_MS + 2000);
        }
      }
    } else if (d.charge === false && this.state.charging) {
      const ok = await this.command(v, `stop charging (${d.reason})`, (x) => x.chargeStop(), 'info');
      if (ok) {
        this.state.charging = false;
        this.state.powerW = 0;
        this.appStartedCharging = false;
        this.requestRead(PROXY_CACHE_MS + 2000);
      }
    }
  }

  private async maybeWake(v: CarVehicle, smart: SmartResult, now: number): Promise<void> {
    if (this.state.sleep !== 'asleep') return; // unknown = unreachable: can't wake anyway
    const m = this.manual;
    if (m && m.wakeAttempts < MANUAL_ATTEMPTS && now - m.lastWakeAt >= MANUAL_WAKE_RETRY_MS) {
      m.lastWakeAt = now;
      m.wakeAttempts++;
      const ok = await this.wake(v, 'requested with the new charge limit');
      if (!ok && m.wakeAttempts >= MANUAL_ATTEMPTS) this.failManual(this.notWokenText());
      return;
    }

    const belowLimit = !this.reached(this.state.chargeLimitSoc);

    const previousWakeGaveData = this.scheduleWakes > 0 && (this.state.lastDataUpdate ?? 0) > this.lastScheduleWake;
    if (
      this.run &&
      !this.run.sawPluggedIn &&
      this.scheduleWakes < 2 &&
      !previousWakeGaveData &&
      now - this.lastScheduleWake >= SCHEDULE_WAKE_RETRY_MS
    ) {
      this.lastScheduleWake = now;
      this.scheduleWakes++;
      if (this.reached(this.run.targetSoc)) {
        this.log.info(`Schedule active but car already at ${this.state.soc}% – not waking the car`);
      } else {
        await this.wake(v, 'schedule started');
        return;
      }
    }

    if (
      this.charging.smartEnabled &&
      smart.active &&
      this.state.pluggedIn === true &&
      belowLimit &&
      now - this.lastSmartWake >= SMART_WAKE_COOLDOWN_MS
    ) {
      this.lastSmartWake = now;
      await this.wake(v, 'solar surplus reached the charging threshold');
    }
  }

  private async wake(v: CarVehicle, reason: string): Promise<boolean> {
    this.log.info(`Waking car: ${reason}`);
    try {
      await v.wakeUp();
      this.wakeRequestedAt = this.now();
      this.state.sleep = 'awake';
      this.nextBcsAt = this.now() + 10_000;
      this.requestRead(0);
      return true;
    } catch (err) {
      this.log.warn(`Waking the car failed: ${errMsg(err)}`);
      return false;
    }
  }

  private async applyPendingLimit(v: CarVehicle): Promise<void> {
    const pending = this.state.pendingChargeLimitSoc;
    if (pending === null || pending === this.state.chargeLimitSoc && this.dataFresh(this.now())) {
      if (pending !== null) this.state.pendingChargeLimitSoc = null;
      return;
    }
    const ok = await this.command(v, `set charge limit to ${pending}%`, (x) => x.setChargeLimit(pending), 'info');
    if (ok) {
      this.state.chargeLimitSoc = pending;
      this.state.pendingChargeLimitSoc = null;
      // Raising the limit can make the car start by itself: know that before starting it ourselves.
      this.readRequests.push(this.lastCommandAt + PROXY_CACHE_MS);
    } else {
      this.state.pendingChargeLimitSoc = null;
      this.manual = null;
      this.notifyFailure(`Setting the charge limit to ${pending}% failed: ${this.state.lastError}`);
    }
  }

  /**
   * Raises the car's limit to the target of a running schedule, and restores the normal limit once
   * the run is over and the car has stopped charging. Only called while the car is awake.
   */
  private async applyScheduleLimit(v: CarVehicle, now: number): Promise<void> {
    const carLimit = this.state.chargeLimitSoc;
    if (!this.dataFresh(now) || carLimit === null) return;
    let sl = this.state.scheduleLimit;
    if (sl && carLimit !== sl.raisedTo) {
      this.log.info(`Charge limit was changed in the car to ${carLimit}% – keeping it (not restoring ${sl.restoreTo}% after the schedule)`);
      sl = this.state.scheduleLimit = null;
    }
    const normal = sl?.restoreTo ?? carLimit;
    const run = this.run;
    const soc = this.state.soc;
    let desired: number;
    let what: string;
    if (run) {
      if (run.targetSoc > normal && (soc === null || soc < run.targetSoc) && this.state.pluggedIn === true) {
        if (run.limitFailed || carLimit === run.targetSoc) return;
        desired = run.targetSoc;
        what = `raise charge limit ${carLimit}% → ${desired}% for the schedule (${normal}% afterwards)`;
      } else if (sl && normal > carLimit) {
        // the normal limit was raised above the schedule's target meanwhile
        desired = normal;
        what = `set charge limit to ${desired}%`;
      } else {
        return;
      }
    } else {
      if (!sl || this.state.charging === true || now - this.lastRestoreAttempt < LIMIT_RESTORE_RETRY_MS) return;
      desired = sl.restoreTo;
      what = `restore charge limit ${carLimit}% → ${desired}% after the schedule`;
    }
    if (desired === carLimit) {
      this.state.scheduleLimit = null;
      return;
    }
    const ok = await this.command(v, what, (x) => x.setChargeLimit(desired), 'info');
    if (ok) {
      this.state.chargeLimitSoc = desired;
      this.state.scheduleLimit = desired === normal ? null : { ...sl, raisedTo: desired, restoreTo: normal };
      this.restoreAttempts = 0;
      this.lastRestoreAttempt = 0;
      this.requestRead(PROXY_CACHE_MS + 2000);
    } else if (run) {
      run.limitFailed = true;
      if (sl?.requested && desired === normal) this.notifyFailure(`Setting the charge limit to ${desired}% failed: ${this.state.lastError}`);
      this.log.warn(`The car will stop charging at its own limit of ${carLimit}%`);
    } else {
      this.lastRestoreAttempt = now;
      if (++this.restoreAttempts >= LIMIT_RESTORE_ATTEMPTS) {
        this.log.error(`Could not restore the charge limit to ${desired}% – please set it manually`);
        if (sl?.requested) this.notifyFailure(`The charge limit could not be set to ${desired}% after the schedule. Please set it manually.`);
        this.state.scheduleLimit = null;
        this.restoreAttempts = 0;
      }
    }
  }

  private async command(
    v: CarVehicle,
    what: string,
    fn: (v: CarVehicle) => Promise<void>,
    level: 'info' | 'debug' = 'info',
  ): Promise<boolean> {
    try {
      this.lastCommandAt = this.now();
      await fn(v);
      this.log[level](`Car: ${what}`);
      return true;
    } catch (err) {
      const msg = errMsg(err);
      this.state.lastError = msg;
      this.log.warn(`Car: failed to ${what}: ${msg}`);
      if (err instanceof TeslaError && err.kind === 'asleep') this.state.sleep = 'asleep';
      this.nextBcsAt = 0;
      return false;
    }
  }

  private async withVehicle<T>(fn: (v: CarVehicle) => Promise<T>): Promise<T> {
    if (!this.vehicle) throw new Error('No car configured');
    return fn(this.vehicle);
  }

  // ------------------------------------------------------------------ helpers

  private endRun(reason: string): void {
    if (!this.run) return;
    const labels: Record<string, string> = {
      'target-reached': 'target SoC reached',
      unplugged: 'car unplugged',
      timeout: 'time window of 12 h elapsed',
      'schedule-removed': 'schedule disabled or removed',
    };
    this.log.info(`Schedule finished: ${labels[reason] ?? reason}`);
    if (reason === 'target-reached' && this.run.sawBelowTarget) this.notifyTargetReached(this.state.soc);
    this.run = null;
  }

  private requestRead(delayMs: number): void {
    this.readRequests.push(this.now() + delayMs);
  }

  private dataFresh(now: number): boolean {
    return this.state.lastDataUpdate !== null && now - this.state.lastDataUpdate < FRESH_DATA_MS;
  }

  private recentlyChecked(): boolean {
    return this.state.lastSleepCheck !== null && this.now() - this.state.lastSleepCheck < 60_000;
  }

  private isConfigured(): boolean {
    return this.carSettings.enabled && Boolean(this.carSettings.proxyUrl) && Boolean(this.carSettings.vin);
  }

  private save(): void {
    this.persist({
      car: {
        soc: this.state.soc,
        chargeLimitSoc: this.state.chargeLimitSoc,
        pendingChargeLimitSoc: this.state.pendingChargeLimitSoc,
        scheduleLimit: this.state.scheduleLimit,
        pluggedIn: this.state.pluggedIn,
        chargingState: this.state.chargingState,
        requestedAmps: this.state.requestedAmps,
        phases: this.state.phases,
        energyAddedKwh: this.state.energyAddedKwh,
        lastDataUpdate: this.state.lastDataUpdate,
      },
      chargePort: this.chargePort,
      appStartedCharging: this.appStartedCharging,
      run: this.run,
      lastScheduleCheck: this.lastScheduleCheck,
      lastSmartWake: this.lastSmartWake,
      manual: this.manual,
      completed: this.completed,
      lastFullChargeAt: this.lastFullChargeAt,
    });
  }
}
