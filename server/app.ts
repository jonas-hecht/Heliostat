import type { AppNotification, ChargingSettings, EnergyTotals, LiveState, Settings } from '../shared/types.ts';
import type { Db } from './db.ts';
import { EnergyAccumulator, type PowerSample } from './energy/accumulator.ts';
import { startOfLocalDay, totals } from './energy/stats.ts';
import type { LogSink, Logger } from './log.ts';
import { CarController, type CarPersisted, type CarVehicle } from './services/car.ts';
import { InverterService, type InverterDevice } from './services/inverter.ts';
import { NtfyService } from './services/ntfy.ts';
import { PlugService, type PlugDevice } from './services/plugs.ts';
import { settingsSchema, withDefaults } from './settings.ts';

const FLUSH_MS = 15_000;
const BROADCAST_MIN_INTERVAL_MS = 1000;
const LOG_RETENTION_DAYS = 60;
/** Debug entries are always stored (for the log viewer) but kept shorter. */
const DEBUG_LOG_RETENTION_DAYS = 7;
const LOG_MAX_ROWS = 200_000;

export interface AppOptions {
  db: Db;
  logSink: LogSink;
  version: string;
  /** Test hooks */
  inverterFactory?: (s: Settings['inverter']) => InverterDevice;
  plugFactory?: (p: Settings['plugs'][number]) => PlugDevice;
  carFactory?: (c: Settings['car']) => CarVehicle;
  ntfyFetch?: typeof fetch;
}

type StateListener = (s: LiveState) => void;
type NotificationListener = (n: AppNotification) => void;

export class App {
  readonly db: Db;
  readonly logSink: LogSink;
  readonly log: Logger;
  readonly version: string;
  settings: Settings;
  readonly inverter: InverterService;
  readonly plugs: PlugService;
  readonly car: CarController;
  readonly ntfy: NtfyService;
  private readonly acc: EnergyAccumulator;
  private listeners = new Set<StateListener>();
  private notificationListeners = new Set<NotificationListener>();
  private broadcastTimer: NodeJS.Timeout | null = null;
  private lastBroadcast = 0;
  private timers: NodeJS.Timeout[] = [];
  private todayCache: { day: number; totals: EnergyTotals } | null = null;
  private lastSoc: number | null | undefined = undefined;

  constructor(opts: AppOptions) {
    this.db = opts.db;
    this.logSink = opts.logSink;
    this.version = opts.version;
    this.log = opts.logSink.logger('app');

    const { settings, problems } = withDefaults(this.db.getKv('settings'));
    if (problems) this.log.warn('Stored settings have problems', { problems });
    this.settings = settings;

    this.acc = new EnergyAccumulator(
      {
        writeSlot: (slot, consumers) => {
          this.db.upsertEnergy(slot);
          for (const [id, kwh] of Object.entries(consumers)) this.db.upsertConsumerEnergy(slot.slot, id, kwh, 'live');
        },
        loadSlot: (slot) => {
          const s = this.db.getEnergySlot(slot);
          if (!s) return undefined;
          const rows = this.db.sql.prepare('SELECT consumer_id, kwh FROM consumer_energy WHERE slot = ?').all(slot) as {
            consumer_id: string;
            kwh: number;
          }[];
          return { slot: s, consumers: Object.fromEntries(rows.map((r) => [r.consumer_id, r.kwh])) };
        },
      },
      () => this.settings.prices,
      this.db.getKv<PowerSample>('energy.lastSample') ?? null,
    );

    this.inverter = new InverterService({
      settings: this.settings.inverter,
      log: this.logSink.logger('inverter'),
      onReading: (r) => {
        // plugs depend on the home battery SoC – react immediately to changes
        if (r.batterySoc !== this.lastSoc) {
          const first = this.lastSoc === undefined;
          this.lastSoc = r.batterySoc;
          if (!first || this.plugs.states().some((p) => p.desiredOn === null)) this.plugs.evaluateNow();
        }
        this.acc.add({
          ts: r.ts,
          pvW: r.pvW,
          gridW: r.gridW,
          batteryW: r.batteryW,
          carW: this.car.estimatedCarPower(r.ts),
          consumersW: this.plugs.powers(),
          batterySoc: r.batterySoc,
          carSoc: this.car.state.soc,
          counters: r.counters,
        });
      },
      onChange: () => this.changed(),
      factory: opts.inverterFactory,
    });

    this.plugs = new PlugService({
      log: this.logSink.logger('plugs'),
      batterySoc: () => this.inverter.fresh()?.batterySoc ?? null,
      onChange: () => this.changed(),
      factory: opts.plugFactory,
    });

    this.ntfy = new NtfyService({ settings: () => this.settings.notifications, log: this.logSink.logger('ntfy'), fetchFn: opts.ntfyFetch });

    this.car = new CarController({
      car: this.settings.car,
      charging: this.settings.charging,
      log: this.logSink.logger('car'),
      site: () => {
        const r = this.inverter.fresh();
        return { site: r ? { gridW: r.gridW, batteryW: r.batteryW, batterySoc: r.batterySoc } : null };
      },
      onChange: () => this.changed(),
      notify: (n, { shownInApp }) => {
        void this.ntfy.notify(n);
        if (!shownInApp) for (const l of this.notificationListeners) l(n);
      },
      persisted: this.db.getKv<CarPersisted>('car.state'),
      persist: (p) => this.db.setKv('car.state', p),
      factory: opts.carFactory,
    });
  }

  start(): void {
    this.log.info(`Heliostat ${this.version} starting`);
    this.inverter.start();
    this.plugs.start(this.settings.plugs);
    this.car.start();
    this.timers.push(setInterval(() => this.flush(), FLUSH_MS));
    this.timers.push(setInterval(() => this.housekeeping(), 3600_000));
    this.housekeeping();
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.inverter.stop();
    this.plugs.stop();
    this.car.stop();
    this.flush();
  }

  // ------------------------------------------------------------------ settings

  saveSettings(next: Settings): Settings {
    const parsed = settingsSchema.parse(next) as Settings;
    this.settings = parsed;
    this.db.setKv('settings', parsed);
    this.inverter.reconfigure(parsed.inverter);
    this.plugs.apply(parsed.plugs);
    this.plugs.evaluateNow();
    this.car.updateSettings(parsed.car, parsed.charging);
    this.log.info('Settings saved');
    this.changed();
    return parsed;
  }

  updateCharging(patch: Partial<ChargingSettings>): Settings {
    return this.saveSettings({ ...this.settings, charging: { ...this.settings.charging, ...patch } });
  }

  // ------------------------------------------------------------------ state

  liveState(): LiveState {
    const inv = this.inverter.state;
    const soc = inv.batterySoc;
    const cap = this.settings.battery.capacityKwh;
    return {
      ts: Date.now(),
      version: this.version,
      inverter: inv,
      battery: {
        soc,
        capacityKwh: cap,
        energyKwh: soc === null ? null : Math.round(((soc / 100) * cap) * 100) / 100,
        powerW: inv.batteryW,
      },
      car: this.car.state,
      carDecision: this.car.decision,
      plugs: this.plugs.states(),
      today: this.today(),
    };
  }

  onState(l: StateListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  onNotification(l: NotificationListener): () => void {
    this.notificationListeners.add(l);
    return () => this.notificationListeners.delete(l);
  }

  /** Throttled broadcast of the live state to all listeners. */
  private changed(): void {
    if (this.broadcastTimer) return;
    const wait = Math.max(0, this.lastBroadcast + BROADCAST_MIN_INTERVAL_MS - Date.now());
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      this.lastBroadcast = Date.now();
      if (this.listeners.size === 0) return;
      const s = this.liveState();
      for (const l of this.listeners) l(s);
    }, wait);
  }

  private today(): EnergyTotals {
    const now = Date.now();
    const day = startOfLocalDay(now);
    if (!this.todayCache || this.todayCache.day !== day) {
      this.todayCache = { day, totals: totals(this.db, day / 1000, Number.MAX_SAFE_INTEGER) };
    }
    return this.todayCache.totals;
  }

  private flush(): void {
    try {
      const now = Date.now();
      this.acc.flush(now);
      const last = this.acc.lastSample();
      if (last) this.db.setKv('energy.lastSample', last);
      const day = startOfLocalDay(now);
      this.todayCache = { day, totals: totals(this.db, day / 1000, Number.MAX_SAFE_INTEGER) };
    } catch (err) {
      this.log.error('Failed to store energy data', err);
    }
  }

  private housekeeping(): void {
    try {
      this.db.pruneLogs(Date.now() - LOG_RETENTION_DAYS * 86400_000, LOG_MAX_ROWS, Date.now() - DEBUG_LOG_RETENTION_DAYS * 86400_000);
      this.db.pruneSessions(Date.now() - 400 * 86400_000);
    } catch (err) {
      this.log.error('Housekeeping failed', err);
    }
  }
}
