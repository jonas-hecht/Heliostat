// Pure solar-surplus charging logic. No I/O – fully unit tested.

export interface SiteSnapshot {
  /** + import / - export */
  gridW: number;
  /** + discharge / - charge */
  batteryW: number;
  batterySoc: number | null;
}

/**
 * Power that is available for the car, in W, including what the car currently draws.
 *
 * Energy balance: PV + grid + battery = home + car  =>  PV - home = car - grid - battery.
 * Above `prioritySoc` the power currently flowing into the home battery counts as available
 * (the car gets priority). Below it, the home battery keeps its charging power.
 */
export function computeSurplus(site: SiteSnapshot, carPowerW: number, prioritySoc: number): number {
  const batteryHasPriority = site.batterySoc !== null && site.batterySoc < prioritySoc;
  const battery = batteryHasPriority ? Math.max(site.batteryW, 0) : site.batteryW;
  return carPowerW - site.gridW - battery;
}

export interface SmartConfig {
  minAmps: number;
  maxAmps: number;
  phases: number;
  voltage: number;
  enableDelayMs: number;
  disableDelayMs: number;
  /** null = the home battery never bridges solar dips */
  supportSoc: number | null;
  /** After this long without fresh site data, smart charging gives up. */
  staleStopMs: number;
}

export interface SmartResult {
  /** Smart charging wants the car to charge. */
  active: boolean;
  amps: number | null;
  /** Smart charging is waiting for enough surplus to (re)start. */
  pendingStart: boolean;
  /** Smart charging would start now (enable delay elapsed) – used to decide about waking the car. */
  reason: string;
}

/**
 * Stateful hysteresis around the surplus: starts after `enableDelay` of sufficient surplus,
 * stops after `disableDelay` of insufficient surplus, unless the home battery is above `supportSoc`.
 */
export class SmartCharger {
  private active = false;
  private enableSince: number | null = null;
  private disableSince: number | null = null;
  private lastFreshData: number | null = null;

  isActive(): boolean {
    return this.active;
  }

  reset(): void {
    this.active = false;
    this.enableSince = null;
    this.disableSince = null;
  }

  /**
   * @param surplusW available power for the car incl. its own draw, or null when site data is stale.
   */
  step(now: number, surplusW: number | null, batterySoc: number | null, cfg: SmartConfig): SmartResult {
    const wattsPerAmp = cfg.voltage * cfg.phases;
    const minPower = cfg.minAmps * wattsPerAmp;

    if (surplusW === null) {
      const staleFor = this.lastFreshData === null ? Infinity : now - this.lastFreshData;
      this.enableSince = null;
      if (this.active && staleFor < cfg.staleStopMs) {
        return { active: true, amps: cfg.minAmps, pendingStart: false, reason: 'No inverter data – holding minimum current' };
      }
      if (this.active) {
        this.reset();
        return { active: false, amps: null, pendingStart: false, reason: 'No inverter data – smart charging paused' };
      }
      return { active: false, amps: null, pendingStart: false, reason: 'No inverter data' };
    }
    this.lastFreshData = now;

    const amps = clamp(Math.floor(surplusW / wattsPerAmp), cfg.minAmps, cfg.maxAmps);
    const sufficient = surplusW >= minPower;

    if (!this.active) {
      this.disableSince = null;
      if (!sufficient) {
        this.enableSince = null;
        return {
          active: false,
          amps: null,
          pendingStart: false,
          reason: `Waiting for solar surplus (${fmtW(surplusW)} of ${fmtW(minPower)})`,
        };
      }
      this.enableSince ??= now;
      if (now - this.enableSince >= cfg.enableDelayMs) {
        this.active = true;
        this.enableSince = null;
        return { active: true, amps, pendingStart: false, reason: `Solar surplus ${fmtW(surplusW)}` };
      }
      const left = Math.ceil((cfg.enableDelayMs - (now - this.enableSince)) / 1000);
      return { active: false, amps: null, pendingStart: true, reason: `Surplus ${fmtW(surplusW)} – starting in ${left}s` };
    }

    // active
    if (sufficient) {
      this.disableSince = null;
      return { active: true, amps, pendingStart: false, reason: `Solar surplus ${fmtW(surplusW)}` };
    }
    if (cfg.supportSoc !== null && batterySoc !== null && batterySoc >= cfg.supportSoc) {
      this.disableSince = null;
      return {
        active: true,
        amps: cfg.minAmps,
        pendingStart: false,
        reason: `Home battery bridges low surplus (${Math.round(batterySoc)}% ≥ ${cfg.supportSoc}%)`,
      };
    }
    this.disableSince ??= now;
    if (now - this.disableSince >= cfg.disableDelayMs) {
      this.reset();
      return { active: false, amps: null, pendingStart: false, reason: `Not enough surplus (${fmtW(surplusW)})` };
    }
    const left = Math.ceil((cfg.disableDelayMs - (now - this.disableSince)) / 1000);
    return {
      active: true,
      amps: cfg.minAmps,
      pendingStart: false,
      reason: `Low surplus (${fmtW(surplusW)}) – stopping in ${left}s`,
    };
  }
}

export function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function fmtW(w: number): string {
  return Math.abs(w) >= 1000 ? `${(w / 1000).toFixed(1)} kW` : `${Math.round(w)} W`;
}
