import { z } from 'zod';
import type { Settings } from '../shared/types.ts';

const soc = z.number().min(0).max(100);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected HH:MM');

export const scheduleSchema = z.object({
  id: z.string().min(1).max(64),
  enabled: z.boolean(),
  days: z.array(z.number().int().min(1).max(7)).min(1).max(7),
  time: hhmm,
  targetSoc: soc,
  amps: z.number().int().min(1).max(48),
});

export const chargingSchema = z.object({
  smartEnabled: z.boolean(),
  minSoc: soc,
  prioritySoc: soc,
  supportSoc: soc.nullable(),
  enableDelaySec: z.number().int().min(0).max(3600),
  disableDelaySec: z.number().int().min(0).max(3600),
  schedules: z.array(scheduleSchema).max(50),
});

export const plugSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(64),
  host: z.string().max(255),
  enabled: z.boolean(),
  minBatterySoc: soc,
  unstableConnection: z.boolean().optional(),
});

export const settingsSchema = z
  .object({
    prices: z.object({
      importEurPerKwh: z.number().min(0).max(10),
      exportEurPerKwh: z.number().min(0).max(10),
    }),
    system: z.object({
      costEur: z.number().min(0).max(10_000_000),
      since: z.union([z.literal(''), z.iso.date()]),
    }),
    battery: z.object({ capacityKwh: z.number().min(0).max(1000) }),
    inverter: z.object({
      host: z.string().max(255),
      port: z.number().int().min(1).max(65535),
      unitId: z.number().int().min(0).max(255),
      pollIntervalSec: z.number().min(1).max(60),
      unstableConnection: z.boolean().optional(),
    }),
    car: z.object({
      enabled: z.boolean(),
      name: z.string().min(1).max(64),
      proxyUrl: z.string().max(255),
      vin: z.string().max(32),
      minAmps: z.number().int().min(1).max(48),
      maxAmps: z.number().int().min(1).max(48),
      phases: z.number().int().min(1).max(3),
      voltage: z.number().min(100).max(400),
      capacityKwh: z.number().min(1).max(250),
      unstableConnection: z.boolean().optional(),
    }),
    plugs: z.array(plugSchema).max(20),
    charging: chargingSchema,
    notifications: z.object({
      ntfyUrl: z.union([
        z.literal(''),
        z
          .url({ protocol: /^https?$/, error: 'expected an address like http://ntfy', abort: true })
          .max(255)
          .refine((u) => new URL(u).pathname === '/', 'only the server address, without the topic'),
      ]),
      topic: z.string().regex(/^[-_A-Za-z0-9]{1,64}$/, 'only letters, digits, - and _ (at most 64)'),
    }),
  })
  .refine((s) => s.car.minAmps <= s.car.maxAmps, { message: 'car.minAmps must be <= car.maxAmps', path: ['car', 'minAmps'] });

export const defaultSettings: Settings = {
  prices: { importEurPerKwh: 0.3, exportEurPerKwh: 0.08 },
  system: { costEur: 0, since: '' },
  battery: { capacityKwh: 10 },
  inverter: { host: '', port: 502, unitId: 247, pollIntervalSec: 5 },
  car: {
    enabled: false,
    name: 'Car',
    proxyUrl: '',
    vin: '',
    minAmps: 6,
    maxAmps: 16,
    phases: 3,
    voltage: 230,
    capacityKwh: 60,
  },
  plugs: [],
  charging: {
    smartEnabled: false,
    minSoc: 0,
    prioritySoc: 0,
    supportSoc: null,
    enableDelaySec: 60,
    disableDelaySec: 180,
    schedules: [],
  },
  notifications: { ntfyUrl: '', topic: 'heliostat' },
};

/**
 * Merge a possibly partial/old settings object over the defaults (used when loading from the DB).
 * Never throws and never discards stored values: validation problems are returned for logging.
 */
export function withDefaults(raw: unknown): { settings: Settings; problems: string | null } {
  const r = (raw ?? {}) as Partial<Settings>;
  const merged: Settings = {
    prices: { ...defaultSettings.prices, ...r.prices },
    system: { ...defaultSettings.system, ...r.system },
    battery: { ...defaultSettings.battery, ...r.battery },
    inverter: { ...defaultSettings.inverter, ...r.inverter },
    car: { ...defaultSettings.car, ...r.car },
    plugs: Array.isArray(r.plugs) ? r.plugs : [],
    charging: { ...defaultSettings.charging, ...r.charging },
    notifications: { ...defaultSettings.notifications, ...r.notifications },
  };
  const parsed = settingsSchema.safeParse(merged);
  return parsed.success
    ? { settings: parsed.data as Settings, problems: null }
    : { settings: merged, problems: z.prettifyError(parsed.error) };
}
