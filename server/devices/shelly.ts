/**
 * Shelly smart plug client. Auto-detects the API generation via GET /shelly:
 *  - Gen2+ (Plug M Gen3, Plus Plug S, …): RPC API, aenergy.total in Wh
 *  - Gen1 (Plug S, Plug): REST API, meters[0].total in watt-minutes
 */
export interface PlugReading {
  on: boolean;
  powerW: number;
  /** Lifetime energy counter in kWh (may reset on reboot). */
  energyKwh: number | null;
}

type FetchFn = typeof fetch;

export class ShellyPlug {
  private gen: number | null = null;
  private readonly host: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchFn;

  constructor(host: string, opts: { timeoutMs?: number; fetchFn?: FetchFn } = {}) {
    this.host = host.replace(/^https?:\/\//, '').replace(/\/+$/, '');
    this.timeoutMs = opts.timeoutMs ?? 3000;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  async read(): Promise<PlugReading> {
    const gen = await this.generation();
    if (gen >= 2) {
      const s = (await this.get('/rpc/Switch.GetStatus?id=0')) as {
        output: boolean;
        apower?: number;
        aenergy?: { total?: number };
        ret_aenergy?: { total?: number };
      };
      const total = s.aenergy?.total;
      const ret = s.ret_aenergy?.total ?? 0;
      return {
        on: Boolean(s.output),
        powerW: Math.max(0, s.apower ?? 0),
        energyKwh: typeof total === 'number' ? (total - ret) / 1000 : null,
      };
    }
    const s = (await this.get('/status')) as {
      relays: { ison: boolean }[];
      meters?: { power?: number; total?: number }[];
    };
    const m = s.meters?.[0];
    return {
      on: Boolean(s.relays?.[0]?.ison),
      powerW: Math.max(0, m?.power ?? 0),
      energyKwh: typeof m?.total === 'number' ? m.total / 60 / 1000 : null,
    };
  }

  async set(on: boolean): Promise<void> {
    const gen = await this.generation();
    if (gen >= 2) await this.get(`/rpc/Switch.Set?id=0&on=${on}`);
    else await this.get(`/relay/0?turn=${on ? 'on' : 'off'}`);
  }

  private async generation(): Promise<number> {
    if (this.gen !== null) return this.gen;
    const info = (await this.get('/shelly')) as { gen?: number; auth?: boolean; auth_en?: boolean };
    if (info.auth || info.auth_en) {
      throw new Error('authentication is enabled on the plug – please disable it (not supported yet)');
    }
    this.gen = typeof info.gen === 'number' ? info.gen : 1;
    return this.gen;
  }

  private async get(path: string): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchFn(`http://${this.host}${path}`, { signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) {
      this.gen = null; // re-detect after reconnect (device might have been replaced)
      throw new Error(`plug ${this.host} not reachable`, { cause: err });
    }
    if (!res.ok) throw new Error(`plug ${this.host} answered HTTP ${res.status}`);
    return res.json();
  }
}
