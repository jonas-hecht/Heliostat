import type { EvccImportRequest, EvccImportResult, PlugSettings, Settings } from '../../shared/types.ts';
import { SLOT_SECONDS, type Db, type EnergySlot } from '../db.ts';
import type { Logger } from '../log.ts';

/**
 * Imports settings and the 15-minute energy history from an evcc instance (tested with evcc 0.321).
 *
 * evcc history (/api/history/energy) semantics, verified against real data:
 *  - grid:      energy = import, returnEnergy = export, cost / returnCost in EUR
 *  - battery:   energy = charging, returnEnergy = discharging, socTemp = SoC (%)
 *  - home:      consumption without loadpoints (includes "consumer" meters)
 *  - loadpoint: energy = charged into the car, socTemp = car SoC
 *  - consumer:  energy of e.g. a heating rod (already contained in home)
 */

interface EvccSeries {
  title: string;
  group: string;
  data: {
    start: string;
    end: string;
    energy?: number;
    returnEnergy?: number;
    cost?: number;
    returnCost?: number;
    socTemp?: number;
  }[];
}

interface EvccDevice {
  id: number;
  name: string;
  deviceTitle?: string;
  config: Record<string, unknown>;
}

class EvccClient {
  private cookie = '';
  private readonly base: string;
  constructor(url: string) {
    this.base = url.replace(/\/+$/, '');
  }

  async login(password: string): Promise<void> {
    const res = await fetch(`${this.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`evcc login failed (HTTP ${res.status})`);
    this.cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
  }

  async get<T>(path: string): Promise<T> {
    const res = await fetch(`${this.base}${path}`, {
      headers: this.cookie ? { Cookie: this.cookie } : {},
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`evcc ${path} failed (HTTP ${res.status})`);
    const json = (await res.json()) as unknown;
    // older evcc versions wrap responses in {"result": …}
    if (json && typeof json === 'object' && !Array.isArray(json) && 'result' in json && Object.keys(json).length === 1) {
      return (json as { result: T }).result;
    }
    return json as T;
  }
}

export async function importFromEvcc(
  db: Db,
  current: Settings,
  req: EvccImportRequest,
  log: Logger,
): Promise<{ result: EvccImportResult; settings: Settings | null }> {
  const evcc = new EvccClient(req.url);
  await evcc.login(req.password);
  const warnings: string[] = [];

  let settings: Settings | null = null;
  if (req.importSettings) {
    settings = await importSettings(evcc, current, warnings);
  }
  const plugs = (settings ?? current).plugs;

  let slotsImported = 0;
  let consumerSlotsImported = 0;
  let from: number | null = null;
  let to: number | null = null;
  if (req.importHistory) {
    const series = await evcc.get<EvccSeries[]>('/api/history/energy');
    const r = importHistory(db, series, plugs, warnings);
    ({ slotsImported, consumerSlotsImported, from, to } = r);
  }

  log.info('evcc import finished', { slotsImported, consumerSlotsImported, settings: Boolean(settings), warnings });
  return {
    result: { settingsImported: Boolean(settings), slotsImported, consumerSlotsImported, from, to, warnings },
    settings,
  };
}

async function importSettings(evcc: EvccClient, current: Settings, warnings: string[]): Promise<Settings> {
  const s: Settings = structuredClone(current);
  const state = await evcc.get<Record<string, unknown>>('/api/state');
  const meters = await evcc.get<EvccDevice[]>('/api/config/devices/meter').catch(() => [] as EvccDevice[]);
  const vehicles = await evcc.get<EvccDevice[]>('/api/config/devices/vehicle').catch(() => [] as EvccDevice[]);
  const loadpoints = await evcc.get<Record<string, unknown>[]>('/api/config/loadpoints').catch(() => []);

  const num = (v: unknown): number | null => {
    const n = typeof v === 'string' ? Number(v) : v;
    return typeof n === 'number' && Number.isFinite(n) ? n : null;
  };

  const grid = num(state.tariffGrid);
  const feedIn = num(state.tariffFeedIn);
  if (grid !== null) s.prices.importEurPerKwh = grid;
  if (feedIn !== null) s.prices.exportEurPerKwh = feedIn;

  const goodwe = meters.find((m) => String(m.config.template ?? '').startsWith('goodwe'));
  if (goodwe) {
    s.inverter.host = String(goodwe.config.host ?? s.inverter.host);
    s.inverter.port = num(goodwe.config.port) ?? s.inverter.port;
    s.inverter.unitId = num(goodwe.config.id) ?? s.inverter.unitId;
  } else {
    warnings.push('No GoodWe meter found in evcc');
  }
  const battery = meters.find((m) => m.config.usage === 'battery');
  const capacity = num(battery?.config.capacity) ?? num((state.battery as Record<string, unknown> | null)?.capacity);
  if (capacity !== null && capacity > 0) s.battery.capacityKwh = capacity;

  const prioritySoc = num(state.prioritySoc);
  const bufferSoc = num(state.bufferSoc);
  if (prioritySoc !== null) s.charging.prioritySoc = prioritySoc;
  if (bufferSoc !== null) s.charging.supportSoc = bufferSoc > 0 ? bufferSoc : null;

  const plugs: PlugSettings[] = [...s.plugs];
  for (const m of meters.filter((m) => String(m.config.template ?? '').startsWith('shelly'))) {
    const host = String(m.config.host ?? '');
    const name = m.deviceTitle || `Plug ${host}`;
    if (plugs.some((p) => p.host === host || p.name.toLowerCase() === name.toLowerCase())) continue;
    plugs.push({ id: slugId(name), name, host, enabled: true, minBatterySoc: 0 });
  }
  s.plugs = plugs;

  const tesla = vehicles.find((v) => String(v.config.template ?? '').startsWith('tesla-ble'));
  if (tesla) {
    const url = String(tesla.config.url ?? '').replace(/\/+$/, '');
    const port = String(tesla.config.port ?? '').trim();
    s.car.proxyUrl = port && !/:\d+$/.test(url) ? `${url}:${port}` : url;
    s.car.vin = String(tesla.config.vin ?? '');
    s.car.name = String(tesla.config.title ?? tesla.deviceTitle ?? s.car.name);
    s.car.capacityKwh = num(tesla.config.capacity) ?? s.car.capacityKwh;
    s.car.enabled = Boolean(s.car.proxyUrl && s.car.vin);
  } else {
    warnings.push('No Tesla BLE vehicle found in evcc');
  }
  const lp = loadpoints[0];
  if (lp) {
    s.car.minAmps = num(lp.minCurrent) ?? s.car.minAmps;
    s.car.maxAmps = num(lp.maxCurrent) ?? s.car.maxAmps;
    const phases = num(lp.phasesConfigured);
    if (phases && phases > 0) s.car.phases = phases;
    const minSoc = num(lp.minSoc);
    if (minSoc !== null) s.charging.minSoc = minSoc;
    const thresholds = lp.thresholds as { enable?: { delay?: number }; disable?: { delay?: number } } | undefined;
    const ns = 1e9;
    if (thresholds?.enable?.delay) s.charging.enableDelaySec = Math.round(thresholds.enable.delay / ns);
    if (thresholds?.disable?.delay) s.charging.disableDelaySec = Math.round(thresholds.disable.delay / ns);
    // Smart charging is deliberately not switched on by an import – the user enables it in the UI.
  }
  return s;
}

export function importHistory(
  db: Db,
  series: EvccSeries[],
  plugs: PlugSettings[],
  warnings: string[] = [],
): { slotsImported: number; consumerSlotsImported: number; from: number | null; to: number | null } {
  type Acc = Omit<EnergySlot, 'slot' | 'source'>;
  const slots = new Map<number, Acc>();
  const consumers = new Map<string, Map<number, number>>();
  const get = (slot: number): Acc => {
    let a = slots.get(slot);
    if (!a) {
      a = {
        pvKwh: 0,
        gridImportKwh: 0,
        gridExportKwh: 0,
        batteryChargeKwh: 0,
        batteryDischargeKwh: 0,
        homeKwh: 0,
        carKwh: 0,
        importCostEur: 0,
        exportRevenueEur: 0,
        batterySoc: null,
        carSoc: null,
      };
      slots.set(slot, a);
    }
    return a;
  };
  const toSlot = (iso: string): number | null => {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return null;
    return Math.floor(t / 1000 / SLOT_SECONDS) * SLOT_SECONDS;
  };

  for (const s of series) {
    if (s.group === 'forecast') continue;
    for (const d of s.data) {
      const slot = toSlot(d.start);
      if (slot === null) continue;
      const e = d.energy ?? 0;
      const r = d.returnEnergy ?? 0;
      switch (s.group) {
        case 'pv': {
          const a = get(slot);
          a.pvKwh += e;
          break;
        }
        case 'grid': {
          const a = get(slot);
          a.gridImportKwh += e;
          a.gridExportKwh += r;
          a.importCostEur += d.cost ?? 0;
          a.exportRevenueEur += d.returnCost ?? 0;
          break;
        }
        case 'battery': {
          const a = get(slot);
          a.batteryChargeKwh += e;
          a.batteryDischargeKwh += r;
          if (typeof d.socTemp === 'number') a.batterySoc = d.socTemp;
          break;
        }
        case 'home': {
          get(slot).homeKwh += e;
          break;
        }
        case 'loadpoint': {
          const a = get(slot);
          a.carKwh += e;
          if (typeof d.socTemp === 'number' && d.socTemp > 0) a.carSoc = d.socTemp;
          break;
        }
        case 'consumer': {
          const plug = plugs.find((p) => p.name.toLowerCase() === s.title.toLowerCase());
          const id = plug?.id ?? `evcc:${s.title}`;
          let m = consumers.get(id);
          if (!m) consumers.set(id, (m = new Map()));
          m.set(slot, (m.get(slot) ?? 0) + e);
          break;
        }
        default:
          warnings.push(`Ignored evcc series "${s.title}" (group ${s.group})`);
      }
    }
  }

  let consumerSlotsImported = 0;
  db.transaction(() => {
    for (const [slot, a] of slots) db.upsertEnergy({ slot, ...a, source: 'evcc' });
    for (const [id, m] of consumers) {
      for (const [slot, kwh] of m) {
        db.upsertConsumerEnergy(slot, id, kwh, 'evcc');
        consumerSlotsImported++;
      }
    }
  });
  const keys = [...slots.keys()];
  return {
    slotsImported: slots.size,
    consumerSlotsImported,
    from: keys.length ? Math.min(...keys) * 1000 : null,
    to: keys.length ? (Math.max(...keys) + SLOT_SECONDS) * 1000 : null,
  };
}

export function slugId(name: string): string {
  const base = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return base || 'plug';
}
