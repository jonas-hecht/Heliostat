import type { InverterSettings, InverterState } from '../../shared/types.ts';
import { GoodweInverter, type InverterReading } from '../devices/goodwe.ts';
import { errMsg, type Logger } from '../log.ts';
import { ConnectionLog } from './connection-log.ts';

/** Data older than this is considered stale (inverter offline) – at least; see staleAfterMs(). */
export const INVERTER_STALE_MS = 20_000;

/** After this long offline, retry less often: the dongle seems to recover better when left alone. */
const LONG_OFFLINE_MS = 10 * 60_000;
const LONG_OFFLINE_RETRY_MS = 3 * 60_000;

/** Stale threshold for a poll interval: one missed reading is tolerated. */
export function staleAfterMs(pollIntervalSec: number): number {
  return Math.max(INVERTER_STALE_MS, pollIntervalSec * 2000 + 5000);
}

export interface InverterDevice {
  read(): Promise<InverterReading>;
  readInfo?(): Promise<{ model: string; serial: string; ratedPowerW: number | null }>;
  close(): void;
}

/**
 * Polls the inverter. On errors it backs off exponentially (up to 60 s, 3 min in long outages) and logs only state changes
 * (online → offline → online), so a flaky WiFi dongle does not flood the log.
 */
export class InverterService {
  state: InverterState = {
    online: false,
    lastUpdate: null,
    lastError: null,
    pvW: null,
    gridW: null,
    batteryW: null,
    batterySoc: null,
    consumptionW: null,
  };
  lastReading: InverterReading | null = null;

  private device: InverterDevice | null = null;
  private timer: NodeJS.Timeout | null = null;
  private failures = 0;
  private offlineSince: number | null = null;
  private stopped = true;
  private settings: InverterSettings;
  private readonly log: Logger;
  private readonly onReading: (r: InverterReading) => void;
  private readonly onChange: () => void;
  private readonly factory: (s: InverterSettings) => InverterDevice;
  private readonly connLog: ConnectionLog;

  constructor(opts: {
    settings: InverterSettings;
    log: Logger;
    onReading: (r: InverterReading) => void;
    onChange: () => void;
    factory?: (s: InverterSettings) => InverterDevice;
  }) {
    this.settings = opts.settings;
    this.log = opts.log;
    this.onReading = opts.onReading;
    this.onChange = opts.onChange;
    this.factory = opts.factory ?? ((s) => new GoodweInverter(s.host, s.port, s.unitId));
    this.connLog = new ConnectionLog(opts.log, 'Inverter');
    this.connLog.unstable = opts.settings.unstableConnection === true;
  }

  start(): void {
    this.stopped = false;
    if (!this.settings.host) {
      this.log.warn('No inverter configured');
      return;
    }
    this.device = this.factory(this.settings);
    void this.identify();
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.device?.close();
    this.device = null;
  }

  reconfigure(settings: InverterSettings): void {
    const changed =
      settings.host !== this.settings.host || settings.port !== this.settings.port || settings.unitId !== this.settings.unitId;
    this.settings = settings;
    this.connLog.unstable = settings.unstableConnection === true;
    if (changed) {
      this.log.info(`Inverter settings changed – reconnecting to ${settings.host}:${settings.port}`);
      this.stop();
      this.failures = 0;
      this.start();
    }
  }

  /** Fresh site data, or null when the inverter is offline/stale. */
  fresh(now = Date.now()): InverterReading | null {
    const r = this.lastReading;
    return r && now - r.ts < staleAfterMs(this.settings.pollIntervalSec) ? r : null;
  }

  private async identify(): Promise<void> {
    try {
      const info = await this.device?.readInfo?.();
      if (info) this.log.info(`Connected to inverter ${info.model} (${info.ratedPowerW ?? '?'} W)`);
    } catch {
      // reported by the poll loop
    }
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.poll(), ms);
  }

  private async poll(): Promise<void> {
    const device = this.device;
    if (!device) return;
    const interval = this.settings.pollIntervalSec * 1000;
    try {
      const r = await device.read();
      if (this.device !== device) return;
      this.failures = 0;
      if (this.offlineSince !== null || !this.state.online) {
        const mins = this.offlineSince ? Math.round((Date.now() - this.offlineSince) / 60_000) : 0;
        if (this.offlineSince) this.connLog.restored(`Inverter back online (was offline ~${mins} min)`);
        else this.log.info('Inverter online');
      }
      this.offlineSince = null;
      this.lastReading = r;
      this.state = {
        online: true,
        lastUpdate: r.ts,
        lastError: null,
        pvW: r.pvW,
        gridW: r.gridW,
        batteryW: r.batteryW,
        batterySoc: r.batterySoc,
        consumptionW: Math.max(0, r.pvW + r.gridW + r.batteryW),
      };
      this.onReading(r);
      this.onChange();
      this.schedule(interval);
    } catch (err) {
      if (this.device !== device) return;
      this.failures++;
      const msg = errMsg(err);
      const last = this.state.lastUpdate;
      const stale = last === null || Date.now() - last >= staleAfterMs(this.settings.pollIntervalSec);
      if (stale && this.offlineSince === null) {
        this.offlineSince = last ?? Date.now();
        this.connLog.lost(`Inverter offline: ${msg}`, this.offlineSince);
      } else if (stale) {
        this.connLog.stillLost();
      } else {
        this.log.debug(`Inverter read failed (${this.failures}x): ${msg}`);
      }
      this.state = { ...this.state, online: !stale, lastError: msg };
      this.onChange();
      const longOffline = this.offlineSince !== null && Date.now() - this.offlineSince >= LONG_OFFLINE_MS;
      const backoff = longOffline ? LONG_OFFLINE_RETRY_MS : Math.min(60_000, interval * 2 ** Math.min(this.failures - 1, 5));
      this.schedule(backoff);
    }
  }
}
