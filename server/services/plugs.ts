import type { PlugSettings, PlugState } from '../../shared/types.ts';
import { ShellyPlug, type PlugReading } from '../devices/shelly.ts';
import { errMsg, type Logger } from '../log.ts';
import { ConnectionLog } from './connection-log.ts';

/** A plug switched off below its SoC threshold only switches on again this many % above it. */
export const PLUG_SOC_HYSTERESIS = 3;
const POLL_MS = 10_000;
const OFFLINE_POLL_MS = 30_000;

export interface PlugDevice {
  read(): Promise<PlugReading>;
  set(on: boolean): Promise<void>;
}

/**
 * Whether a plug should be on.
 *  - minBatterySoc = 0: always on.
 *  - SoC ≥ threshold + hysteresis: on;  SoC < threshold: off;  in between: keep the previous decision.
 *  - Unknown SoC (inverter offline): keep the previous decision (null = don't touch the plug).
 */
export function desiredPlugState(
  plug: PlugSettings,
  batterySoc: number | null,
  previous: boolean | null,
): { on: boolean | null; reason: string } {
  if (plug.minBatterySoc <= 0) return { on: true, reason: 'Always on' };
  if (batterySoc === null) {
    return { on: previous, reason: "" };
  }
  const soc = Math.round(batterySoc);
  if (soc < plug.minBatterySoc) return { on: false, reason: "" };
  if (soc >= plug.minBatterySoc + PLUG_SOC_HYSTERESIS || previous === null || previous === true) {
    return { on: true, reason: "" };
  }
  return {
    on: false,
    reason: `Home battery ${soc}% – waiting for ${plug.minBatterySoc + PLUG_SOC_HYSTERESIS}% to switch on again`,
  };
}

/** Why a plug was switched, for the log (the UI shows the rule separately). */
function switchContext(plug: PlugSettings, batterySoc: number | null): string {
  if (plug.minBatterySoc <= 0) return 'always on';
  if (batterySoc === null) return 'home battery SoC unknown';
  return `home battery ${Math.round(batterySoc)}%, allowed from ${plug.minBatterySoc}%`;
}

interface PlugEntry {
  settings: PlugSettings;
  device: PlugDevice;
  state: PlugState;
  timer: NodeJS.Timeout | null;
  offlineSince: number | null;
  connLog: ConnectionLog;
  lastEnergyKwh: number | null;
  busy: boolean;
}

export class PlugService {
  private entries = new Map<string, PlugEntry>();
  private stopped = true;
  private readonly log: Logger;
  private readonly batterySoc: () => number | null;
  private readonly onChange: () => void;
  private readonly factory: (p: PlugSettings) => PlugDevice;

  constructor(opts: {
    log: Logger;
    batterySoc: () => number | null;
    onChange: () => void;
    factory?: (p: PlugSettings) => PlugDevice;
  }) {
    this.log = opts.log;
    this.batterySoc = opts.batterySoc;
    this.onChange = opts.onChange;
    this.factory = opts.factory ?? ((p) => new ShellyPlug(p.host));
  }

  states(): PlugState[] {
    return [...this.entries.values()].map((e) => e.state);
  }

  /** Current power per plug id (0 if offline/unknown) – used for energy accounting. */
  powers(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [id, e] of this.entries) if (e.state.online && e.state.powerW !== null) out[id] = e.state.powerW;
    return out;
  }

  start(plugs: PlugSettings[]): void {
    this.stopped = false;
    this.apply(plugs);
  }

  stop(): void {
    this.stopped = true;
    for (const e of this.entries.values()) if (e.timer) clearTimeout(e.timer);
    this.entries.clear();
  }

  /** (Re)configure plugs: keeps state of unchanged plugs. */
  apply(plugs: PlugSettings[]): void {
    const wanted = new Map(plugs.filter((p) => p.enabled && p.host).map((p) => [p.id, p]));
    for (const [id, e] of this.entries) {
      const next = wanted.get(id);
      if (!next || next.host !== e.settings.host) {
        if (e.timer) clearTimeout(e.timer);
        this.entries.delete(id);
      }
    }
    for (const [id, p] of wanted) {
      const existing = this.entries.get(id);
      if (existing) {
        existing.settings = p;
        existing.state.name = p.name;
        existing.connLog.unstable = p.unstableConnection === true;
        continue;
      }
      const connLog = new ConnectionLog(this.log, p.name);
      connLog.unstable = p.unstableConnection === true;
      const entry: PlugEntry = {
        settings: p,
        device: this.factory(p),
        state: {
          id,
          name: p.name,
          online: false,
          on: null,
          powerW: null,
          desiredOn: null,
          reason: 'Connecting…',
          lastUpdate: null,
          lastError: null,
        },
        timer: null,
        offlineSince: null,
        connLog,
        lastEnergyKwh: null,
        busy: false,
      };
      this.entries.set(id, entry);
      if (!this.stopped) void this.poll(entry);
    }
    this.onChange();
  }

  /** Re-evaluate all plugs immediately (e.g. after the battery SoC changed or settings were saved). */
  evaluateNow(): void {
    for (const e of this.entries.values()) {
      if (e.timer) clearTimeout(e.timer);
      void this.poll(e);
    }
  }

  private async poll(e: PlugEntry): Promise<void> {
    e.timer = null;
    if (this.stopped || this.entries.get(e.settings.id) !== e || e.busy) return;
    e.busy = true;
    let next = POLL_MS;
    try {
      let r = await e.device.read();
      if (e.offlineSince !== null) {
        e.connLog.restored(`${e.settings.name}: back online`);
      } else if (!e.state.online && e.state.lastUpdate === null) {
        this.log.info(`${e.settings.name}: connected (${r.on ? 'on' : 'off'}, ${Math.round(r.powerW)} W)`);
      }
      e.offlineSince = null;
      const soc = this.batterySoc();
      const desired = desiredPlugState(e.settings, soc, e.state.desiredOn ?? r.on);
      if (desired.on !== null && desired.on !== r.on) {
        await e.device.set(desired.on);
        this.log.info(`${e.settings.name}: switched ${desired.on ? 'on' : 'off'} (${switchContext(e.settings, soc)})`);
        r = { ...r, on: desired.on, powerW: desired.on ? r.powerW : 0 };
      }
      e.state = {
        ...e.state,
        online: true,
        on: r.on,
        powerW: r.powerW,
        desiredOn: desired.on,
        reason: desired.reason,
        lastUpdate: Date.now(),
        lastError: null,
      };
      e.lastEnergyKwh = r.energyKwh;
    } catch (err) {
      const msg = errMsg(err);
      if (e.offlineSince === null) {
        e.offlineSince = Date.now();
        e.connLog.lost(`${e.settings.name}: offline – ${msg}`, e.offlineSince);
      } else {
        e.connLog.stillLost();
      }
      e.state = { ...e.state, online: false, powerW: null, lastError: msg, reason: 'Plug not reachable' };
      next = OFFLINE_POLL_MS;
    } finally {
      e.busy = false;
    }
    this.onChange();
    if (!this.stopped && this.entries.get(e.settings.id) === e && e.timer === null) {
      e.timer = setTimeout(() => void this.poll(e), next);
    }
  }
}
