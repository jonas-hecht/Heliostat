/**
 * Client for wimaha/TeslaBleHttpProxy (≥ 2.5.0).
 *
 * Wake behaviour (verified against the proxy source):
 *  - body_controller_state talks to the always-on security controller (VCSEC): never wakes the car.
 *  - vehicle_data without wakeup=true fails with "vehicle is sleeping" instead of waking the car.
 *  - EVERY command (charge_start, set_charging_amps, …) wakes the car if it is asleep.
 * So: only send commands when the car is known to be awake, or when waking is intended.
 */

import type { CarLink } from '../../shared/types.ts';

export type SleepStatus = 'awake' | 'asleep' | 'unknown';
export type ClosureState = 'closed' | 'open' | 'ajar' | 'unknown';

export interface BodyControllerState {
  sleep: SleepStatus;
  chargePort: ClosureState;
  userPresent: boolean | null;
  locked: boolean | null;
}

export interface ChargeState {
  /** unix ms of the data as reported by the car (0 if unknown) */
  timestamp: number;
  chargingState: string;
  pluggedIn: boolean;
  charging: boolean;
  soc: number;
  chargeLimitSoc: number;
  requestedAmps: number;
  maxAmps: number;
  actualAmps: number;
  voltage: number;
  phases: number;
  powerW: number;
  energyAddedKwh: number;
  chargePortLatch: string;
  cable: string;
}

export class TeslaError extends Error {
  readonly kind: 'asleep' | 'unreachable' | 'proxy' | 'command';
  constructor(kind: 'asleep' | 'unreachable' | 'proxy' | 'command', message: string, options?: ErrorOptions) {
    super(message, options);
    this.kind = kind;
  }
}

interface Envelope {
  response?: { result?: boolean; reason?: string; command?: string; response?: unknown };
}

type FetchFn = typeof fetch;

export class TeslaBleProxy {
  private readonly base: string;
  private readonly vin: string;
  private readonly fetchFn: FetchFn;
  private readonly timeoutMs: number;

  constructor(baseUrl: string, vin: string, opts: { fetchFn?: FetchFn; timeoutMs?: number } = {}) {
    this.base = baseUrl.replace(/\/+$/, '');
    this.vin = vin;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  /** Never wakes the car. */
  async bodyControllerState(): Promise<BodyControllerState> {
    const r = (await this.request('GET', `/api/1/vehicles/${this.vin}/body_controller_state`)) as {
      closure_statuses?: Record<string, string>;
      user_presence?: string;
      vehicle_lock_state?: string;
      vehicle_sleep_status?: string;
    };
    const sleepRaw = r.vehicle_sleep_status ?? '';
    const port = r.closure_statuses?.charge_port ?? '';
    return {
      sleep: sleepRaw.endsWith('_AWAKE') ? 'awake' : sleepRaw.endsWith('_ASLEEP') ? 'asleep' : 'unknown',
      chargePort: port.endsWith('_CLOSED')
        ? 'closed'
        : port.endsWith('_OPEN') || port.endsWith('_OPENING')
          ? 'open'
          : port.endsWith('_AJAR')
            ? 'ajar'
            : 'unknown',
      userPresent: r.user_presence?.endsWith('_NOT_PRESENT')
        ? false
        : r.user_presence?.endsWith('_PRESENT')
          ? true
          : null,
      locked: r.vehicle_lock_state ? r.vehicle_lock_state.endsWith('_LOCKED') && !r.vehicle_lock_state.includes('UNLOCKED') : null,
    };
  }

  /** Reads charge_state without waking the car. Throws TeslaError('asleep') when the car sleeps. */
  async chargeState(): Promise<ChargeState> {
    const r = (await this.request('GET', `/api/1/vehicles/${this.vin}/vehicle_data?endpoints=charge_state`)) as {
      charge_state?: Record<string, unknown>;
    };
    if (!r?.charge_state) throw new TeslaError('proxy', 'proxy returned no charge_state');
    return parseChargeState(r.charge_state);
  }

  /** Wakes the car (intentionally). */
  wakeUp(): Promise<void> {
    return this.command('wake_up');
  }

  chargeStart(): Promise<void> {
    return this.command('charge_start');
  }

  chargeStop(): Promise<void> {
    return this.command('charge_stop');
  }

  setChargingAmps(amps: number): Promise<void> {
    return this.command('set_charging_amps', { charging_amps: Math.round(amps) });
  }

  setChargeLimit(percent: number): Promise<void> {
    return this.command('set_charge_limit', { percent: Math.round(percent) });
  }

  private async command(name: string, body?: Record<string, unknown>): Promise<void> {
    await this.request('POST', `/api/1/vehicles/${this.vin}/command/${name}?wait=true`, body ?? {});
  }

  private async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchFn(this.base + path, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new TeslaError('unreachable', 'BLE proxy not reachable', { cause: err });
    }
    let json: Envelope;
    try {
      json = (await res.json()) as Envelope;
    } catch {
      throw new TeslaError('proxy', `BLE proxy answered HTTP ${res.status} without JSON`);
    }
    const env = json.response;
    if (res.ok && env?.result) return env.response;
    const reason = env?.reason ?? `HTTP ${res.status}`;
    throw new TeslaError(classify(reason), reason);
  }
}

export function classify(reason: string): 'asleep' | 'unreachable' | 'proxy' | 'command' {
  const r = reason.toLowerCase();
  if (r.includes('vehicle is sleeping') || r.includes('sleep status unknown')) return 'asleep';
  if (
    r.includes('not in range') ||
    r.includes('context deadline exceeded') ||
    r.includes('failed to connect') ||
    r.includes('handshake') ||
    r.includes('queue is full') ||
    r.includes('please retry')
  ) {
    return 'unreachable';
  }
  if (r.startsWith('failed to') || r.includes('could not execute')) return 'command';
  return 'proxy';
}

/** What an 'unreachable' error says about the BLE connection to the car. */
export function linkProblem(reason: string): Exclude<CarLink, 'ok'> {
  if (/maximum number of BLE devices/i.test(reason)) return 'refused';
  // While the car is away, the proxy often runs into its own timeout before it can say "not in range".
  if (/not in range|^(failed to get body controller state: )?context deadline exceeded$/i.test(reason)) return 'out-of-range';
  return 'failed';
}

export function parseChargeState(cs: Record<string, unknown>): ChargeState {
  const num = (k: string) => (typeof cs[k] === 'number' ? (cs[k] as number) : 0);
  const str = (k: string) => (typeof cs[k] === 'string' ? (cs[k] as string) : '');
  const chargingState = str('charging_state');
  const charging = chargingState === 'Charging' || chargingState === 'Starting';
  // charge_port_latch is no plug-in signal: the Model 3 reports it "Engaged" with the port closed and no cable.
  // Without a usable charging state, go by the cable type ("<nil>" = none).
  const cable = str('conn_charge_cable');
  const pluggedIn = ['', 'Unknown'].includes(chargingState)
    ? cable !== '' && !cable.startsWith('<')
    : chargingState !== 'Disconnected';
  // Tesla reports 2 phases while charging on 3 phases (known quirk, also handled in evcc).
  let phases = num('charger_phases');
  if (phases === 2) phases = 3;
  const voltage = num('charger_voltage');
  const actualAmps = num('charger_actual_current');
  const powerW = charging && voltage > 50 ? Math.round(voltage * actualAmps * Math.max(phases, 1)) : 0;
  const soc = typeof cs.usable_battery_level === 'number' && cs.usable_battery_level > 0 ? num('usable_battery_level') : num('battery_level');
  return {
    timestamp: num('timestamp') * 1000,
    chargingState,
    pluggedIn,
    charging,
    soc,
    chargeLimitSoc: num('charge_limit_soc'),
    requestedAmps: num('charge_amps') || num('charge_current_request'),
    maxAmps: num('charge_current_request_max'),
    actualAmps,
    voltage,
    phases,
    powerW,
    energyAddedKwh: num('charge_energy_added'),
    chargePortLatch: str('charge_port_latch'),
    cable,
  };
}
