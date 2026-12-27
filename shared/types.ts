// Types shared between the server and the web UI.
// Power: Watt. Energy: kWh. Money: EUR. Timestamps: epoch milliseconds unless noted.
// Sign conventions: gridW > 0 = import from grid, < 0 = export.
//                   batteryW > 0 = battery discharging (supplies the house), < 0 = charging.

export interface PriceSettings {
  importEurPerKwh: number;
  exportEurPerKwh: number;
}

export interface SystemSettings {
  /** Total costs of solar system and home battery. 0 = not entered (no payoff statistic). */
  costEur: number;
  /** Start of operation, "YYYY-MM-DD". Empty = when the recorded data starts. */
  since: string;
}

export interface InverterSettings {
  host: string;
  port: number;
  unitId: number;
  pollIntervalSec: number;
  /** Connection drops often (e.g. flaky WiFi): log disconnects/reconnects only as debug messages. */
  unstableConnection?: boolean;
}

export interface BatterySettings {
  capacityKwh: number;
}

export interface CarSettings {
  enabled: boolean;
  name: string;
  /** Base URL of TeslaBleHttpProxy, e.g. http://192.168.0.22:8080 */
  proxyUrl: string;
  vin: string;
  minAmps: number;
  maxAmps: number;
  /** Phases used for power calculations when the car does not report them. */
  phases: number;
  voltage: number;
  /** Usable battery capacity of the car in kWh (only used for display/estimates). */
  capacityKwh: number;
  /** Bluetooth connection drops often: log disconnects/reconnects only as debug messages. */
  unstableConnection?: boolean;
}

export interface PlugSettings {
  id: string;
  name: string;
  host: string;
  enabled: boolean;
  /** Plug may only be on while the home battery SoC is at least this value. 0 = always on. */
  minBatterySoc: number;
  /** Connection drops often: log disconnects/reconnects only as debug messages. */
  unstableConnection?: boolean;
}

export interface Schedule {
  id: string;
  enabled: boolean;
  /** ISO weekdays: 1 = Monday … 7 = Sunday */
  days: number[];
  /** Local start time "HH:MM" */
  time: string;
  targetSoc: number;
  amps: number;
}

export interface ChargingSettings {
  /** Solar surplus charging on/off. */
  smartEnabled: boolean;
  /** Up to this car SoC the car charges with max amps when plugged in and awake (see RESUME_DELTA). 0 = off. */
  minSoc: number;
  /** Below this home battery SoC the home battery charges first; its charging power is not used for the car. */
  prioritySoc: number;
  /**
   * While the home battery SoC is at or above this value, it may bridge short solar dips during
   * smart charging (the car keeps charging at minimum current). null = never.
   */
  supportSoc: number | null;
  /** Surplus must be sufficient this long before smart charging starts (and the car may be woken). */
  enableDelaySec: number;
  /** Surplus must be insufficient this long before smart charging stops. */
  disableDelaySec: number;
  schedules: Schedule[];
}

export interface NotificationSettings {
  /** Address of the ntfy server as seen from Heliostat, e.g. http://ntfy. Empty = no notifications. */
  ntfyUrl: string;
  topic: string;
}

export interface Settings {
  prices: PriceSettings;
  system: SystemSettings;
  battery: BatterySettings;
  inverter: InverterSettings;
  car: CarSettings;
  plugs: PlugSettings[];
  charging: ChargingSettings;
  notifications: NotificationSettings;
}

// ---------------------------------------------------------------- live state

export interface InverterState {
  online: boolean;
  lastUpdate: number | null;
  lastError: string | null;
  pvW: number | null;
  gridW: number | null;
  batteryW: number | null;
  batterySoc: number | null;
  /** Total house consumption incl. car and plugs, derived from the energy balance. */
  consumptionW: number | null;
}

/** refused: in range, but the car accepts no (further) BLE connection. failed: any other BLE problem. */
export type CarLink = 'ok' | 'out-of-range' | 'refused' | 'failed';

export type CarSleepState = 'awake' | 'asleep' | 'unknown';

export interface CarState {
  configured: boolean;
  /** Whether the BLE proxy answered the last request. */
  proxyReachable: boolean;
  /** BLE connection to the car at the last attempt. null = not tried yet. */
  link: CarLink | null;
  sleep: CarSleepState;
  pluggedIn: boolean | null;
  charging: boolean | null;
  /** Raw Tesla charging_state, e.g. Disconnected, Stopped, Charging, Complete, NoPower */
  chargingState: string | null;
  soc: number | null;
  chargeLimitSoc: number | null;
  /** Limit requested in Heliostat while the car was asleep; applied when it is awake again. */
  pendingChargeLimitSoc: number | null;
  /**
   * Set while a schedule has raised the car's charge limit to its target SoC: the limit set in the
   * car (raisedTo) and the user's normal limit that is restored after the schedule (restoreTo).
   */
  scheduleLimit: { raisedTo: number; restoreTo: number; /** restoreTo was chosen in Heliostat meanwhile */ requested?: boolean } | null;
  requestedAmps: number | null;
  actualAmps: number | null;
  powerW: number | null;
  phases: number | null;
  energyAddedKwh: number | null;
  /** When charge data was last read from the car. */
  lastDataUpdate: number | null;
  /** When the sleep state was last checked. */
  lastSleepCheck: number | null;
  lastError: string | null;
}

export type CarDecisionMode = 'idle' | 'hands-off' | 'manual' | 'min-soc' | 'schedule' | 'smart' | 'smart-wait' | 'stopped';

export interface CarDecision {
  mode: CarDecisionMode;
  /** Whether Heliostat wants the car to charge right now. null = no opinion (hands-off). */
  charge: boolean | null;
  amps: number | null;
  reason: string;
  activeScheduleId: string | null;
  /** Surplus that smart charging considers available for the car (W). */
  surplusW: number | null;
}

export interface PlugState {
  id: string;
  name: string;
  online: boolean;
  on: boolean | null;
  powerW: number | null;
  /** What Heliostat wants the plug to be. */
  desiredOn: boolean | null;
  reason: string;
  lastUpdate: number | null;
  lastError: string | null;
}

export interface LiveState {
  ts: number;
  version: string;
  inverter: InverterState;
  battery: { soc: number | null; capacityKwh: number; energyKwh: number | null; powerW: number | null };
  car: CarState;
  carDecision: CarDecision;
  plugs: PlugState[];
  /** Today's energy totals (local day). */
  today: EnergyTotals;
}

// ---------------------------------------------------------------- statistics

export interface EnergyTotals {
  /** Total consumption incl. car (kWh). */
  consumptionKwh: number;
  homeKwh: number;
  carKwh: number;
  pvKwh: number;
  gridImportKwh: number;
  gridExportKwh: number;
  batteryChargeKwh: number;
  batteryDischargeKwh: number;
  importCostEur: number;
  exportRevenueEur: number;
}

export interface StatsResponse {
  from: number | null;
  to: number | null;
  totals: EnergyTotals;
  consumers: { id: string; name: string; kwh: number }[];
  /** Per-day energy (local days). t = start of day (ms). */
  daily: {
    t: number[];
    consumptionKwh: number[];
    pvKwh: number[];
    gridImportKwh: number[];
    gridExportKwh: number[];
    carKwh: number[];
  };
  /** Home battery SoC history. t in ms. */
  soc: { t: number[]; soc: (number | null)[] };
  car: {
    /** Average of the last known car SoC over all recorded 15-minute slots. */
    averageSoc: number | null;
    /** When the car was last charged to 100 % (ms). */
    lastFullChargeAt: number | null;
  };
  /** Only present when the costs of the system are entered in the settings. */
  payoff?: PayoffStats;
}

/** Savings compared with the costs of the system. */
export interface PayoffStats {
  costEur: number;
  /** Saved until today. */
  savedEur: number;
  /** Expected savings per year. null = not enough data yet. */
  annualEur: number | null;
  /** Parts of the year have no data yet and are based on a typical solar year. */
  rough: boolean;
  /** Days since the start of operation without data, whose savings are estimated. */
  estimatedDays: number;
  /** ms, in the past or the future. null = unknown or not within 40 years. */
  breakEvenAt: number | null;
  /** Accumulated savings: until today, and projected from then on. t in ms. */
  t: number[];
  saved: (number | null)[];
  projected: (number | null)[];
}

// ---------------------------------------------------------------- notifications

export type NotificationType = 'schedule-started' | 'target-reached' | 'command-failed';

/** Sent to the ntfy server and as `notification` event to open pages. */
export interface AppNotification {
  type: NotificationType;
  title: string;
  body: string;
}

export interface ChargeLimitResult {
  /** Set in the car. */
  applied: boolean;
  /** Queued until the car is awake. */
  pending: boolean;
  /** Set once the running schedule is over. */
  afterSchedule?: boolean;
  /** The car is being woken to apply the limit and charge. */
  waking?: boolean;
}

// ---------------------------------------------------------------- logs

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  id: number;
  ts: number;
  level: LogLevel;
  source: string;
  message: string;
  data?: unknown;
}

export interface SessionInfo {
  authenticated: boolean;
  passwordConfigured: boolean;
}

export interface EvccImportRequest {
  url: string;
  password: string;
  importSettings: boolean;
  importHistory: boolean;
}

export interface EvccImportResult {
  settingsImported: boolean;
  slotsImported: number;
  consumerSlotsImported: number;
  from: number | null;
  to: number | null;
  warnings: string[];
}
