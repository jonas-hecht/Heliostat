import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LogEntry, LogLevel } from '../shared/types.ts';

/** One 15-minute energy slot. slot = start of the slot in epoch seconds. */
export interface EnergySlot {
  slot: number;
  pvKwh: number;
  gridImportKwh: number;
  gridExportKwh: number;
  batteryChargeKwh: number;
  batteryDischargeKwh: number;
  /** Consumption without the car (includes plugs). */
  homeKwh: number;
  carKwh: number;
  importCostEur: number;
  exportRevenueEur: number;
  batterySoc: number | null;
  carSoc: number | null;
  source: 'live' | 'evcc';
}

export const SLOT_SECONDS = 900;

const MIGRATIONS: string[] = [
  // 1: initial schema
  `
  CREATE TABLE kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE energy (
    slot INTEGER PRIMARY KEY,
    pv_kwh REAL NOT NULL DEFAULT 0,
    grid_import_kwh REAL NOT NULL DEFAULT 0,
    grid_export_kwh REAL NOT NULL DEFAULT 0,
    battery_charge_kwh REAL NOT NULL DEFAULT 0,
    battery_discharge_kwh REAL NOT NULL DEFAULT 0,
    home_kwh REAL NOT NULL DEFAULT 0,
    car_kwh REAL NOT NULL DEFAULT 0,
    import_cost_eur REAL NOT NULL DEFAULT 0,
    export_revenue_eur REAL NOT NULL DEFAULT 0,
    battery_soc REAL,
    car_soc REAL,
    source TEXT NOT NULL
  );
  CREATE TABLE consumer_energy (
    slot INTEGER NOT NULL,
    consumer_id TEXT NOT NULL,
    kwh REAL NOT NULL,
    source TEXT NOT NULL,
    PRIMARY KEY (slot, consumer_id)
  );
  CREATE TABLE logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    level TEXT NOT NULL,
    source TEXT NOT NULL,
    message TEXT NOT NULL,
    data TEXT
  );
  CREATE INDEX logs_ts ON logs(ts);
  CREATE TABLE auth_sessions (
    token_hash TEXT PRIMARY KEY,
    created INTEGER NOT NULL,
    last_used INTEGER NOT NULL
  );
  `,
  // 2: devices that receive push notifications (removed in 3)
  `
  CREATE TABLE push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created INTEGER NOT NULL
  );
  `,
  // 3: notifications are sent via ntfy instead of Web Push
  `
  DROP TABLE push_subscriptions;
  DELETE FROM kv WHERE key = 'push.vapid';
  `,
];

export class Db {
  readonly sql: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.sql = new DatabaseSync(path);
    this.sql.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  private migrate(): void {
    const { user_version: version } = this.sql.prepare('PRAGMA user_version').get() as { user_version: number };
    for (let i = version; i < MIGRATIONS.length; i++) {
      this.transaction(() => {
        this.sql.exec(MIGRATIONS[i]);
        this.sql.exec(`PRAGMA user_version = ${i + 1}`);
      });
    }
  }

  transaction<T>(fn: () => T): T {
    this.sql.exec('BEGIN');
    try {
      const result = fn();
      this.sql.exec('COMMIT');
      return result;
    } catch (err) {
      this.sql.exec('ROLLBACK');
      throw err;
    }
  }

  close(): void {
    this.sql.close();
  }

  // ------------------------------------------------------------------ kv

  getKv<T>(key: string): T | undefined {
    const row = this.sql.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : undefined;
  }

  setKv(key: string, value: unknown): void {
    this.sql
      .prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }

  // ------------------------------------------------------------------ energy

  /**
   * Insert or replace an energy slot. Imported (evcc) data never overwrites live data.
   */
  upsertEnergy(s: EnergySlot): void {
    this.sql
      .prepare(
        `INSERT INTO energy (slot, pv_kwh, grid_import_kwh, grid_export_kwh, battery_charge_kwh, battery_discharge_kwh,
           home_kwh, car_kwh, import_cost_eur, export_revenue_eur, battery_soc, car_soc, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(slot) DO UPDATE SET
           pv_kwh = excluded.pv_kwh, grid_import_kwh = excluded.grid_import_kwh, grid_export_kwh = excluded.grid_export_kwh,
           battery_charge_kwh = excluded.battery_charge_kwh, battery_discharge_kwh = excluded.battery_discharge_kwh,
           home_kwh = excluded.home_kwh, car_kwh = excluded.car_kwh, import_cost_eur = excluded.import_cost_eur,
           export_revenue_eur = excluded.export_revenue_eur, battery_soc = excluded.battery_soc,
           car_soc = excluded.car_soc, source = excluded.source
         WHERE energy.source = excluded.source OR excluded.source = 'live'`,
      )
      .run(
        s.slot,
        s.pvKwh,
        s.gridImportKwh,
        s.gridExportKwh,
        s.batteryChargeKwh,
        s.batteryDischargeKwh,
        s.homeKwh,
        s.carKwh,
        s.importCostEur,
        s.exportRevenueEur,
        s.batterySoc,
        s.carSoc,
        s.source,
      );
  }

  getEnergySlot(slot: number): EnergySlot | undefined {
    const r = this.sql.prepare('SELECT * FROM energy WHERE slot = ?').get(slot) as Record<string, unknown> | undefined;
    return r ? rowToSlot(r) : undefined;
  }

  upsertConsumerEnergy(slot: number, consumerId: string, kwh: number, source: 'live' | 'evcc'): void {
    this.sql
      .prepare(
        `INSERT INTO consumer_energy (slot, consumer_id, kwh, source) VALUES (?, ?, ?, ?)
         ON CONFLICT(slot, consumer_id) DO UPDATE SET kwh = excluded.kwh, source = excluded.source
         WHERE consumer_energy.source = excluded.source OR excluded.source = 'live'`,
      )
      .run(slot, consumerId, kwh, source);
  }

  // ------------------------------------------------------------------ logs

  insertLog(ts: number, level: LogLevel, source: string, message: string, data?: unknown): number {
    const res = this.sql
      .prepare('INSERT INTO logs (ts, level, source, message, data) VALUES (?, ?, ?, ?, ?)')
      .run(ts, level, source, message, data === undefined ? null : JSON.stringify(data));
    return Number(res.lastInsertRowid);
  }

  queryLogs(q: { levels?: LogLevel[]; source?: string; text?: string; beforeId?: number; sinceTs?: number; limit: number }): LogEntry[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (q.levels?.length) {
      where.push(`level IN (${q.levels.map(() => '?').join(',')})`);
      params.push(...q.levels);
    }
    if (q.source) {
      where.push('source = ?');
      params.push(q.source);
    }
    if (q.text) {
      where.push("(message LIKE ? ESCAPE '\\' OR data LIKE ? ESCAPE '\\')");
      const like = `%${q.text.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
      params.push(like, like);
    }
    if (q.beforeId) {
      where.push('id < ?');
      params.push(q.beforeId);
    }
    if (q.sinceTs !== undefined) {
      where.push('ts >= ?');
      params.push(q.sinceTs);
    }
    const sql = `SELECT * FROM logs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`;
    params.push(q.limit);
    const rows = this.sql.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      ts: Number(r.ts),
      level: r.level as LogLevel,
      source: String(r.source),
      message: String(r.message),
      ...(r.data != null ? { data: JSON.parse(String(r.data)) } : {}),
    }));
  }

  logSources(): string[] {
    return (this.sql.prepare('SELECT DISTINCT source FROM logs ORDER BY source').all() as { source: string }[]).map(
      (r) => r.source,
    );
  }

  pruneLogs(olderThanTs: number, maxRows: number, debugOlderThanTs = olderThanTs): void {
    this.sql.prepare('DELETE FROM logs WHERE ts < ?').run(olderThanTs);
    this.sql.prepare("DELETE FROM logs WHERE level = 'debug' AND ts < ?").run(debugOlderThanTs);
    this.sql.prepare('DELETE FROM logs WHERE id <= (SELECT id FROM logs ORDER BY id DESC LIMIT 1 OFFSET ?)').run(maxRows);
  }

  // ------------------------------------------------------------------ auth

  addSession(tokenHash: string, now: number): void {
    this.sql.prepare('INSERT INTO auth_sessions (token_hash, created, last_used) VALUES (?, ?, ?)').run(tokenHash, now, now);
  }

  touchSession(tokenHash: string, now: number, maxAgeMs: number): boolean {
    const res = this.sql
      .prepare('UPDATE auth_sessions SET last_used = ? WHERE token_hash = ? AND last_used > ?')
      .run(now, tokenHash, now - maxAgeMs);
    return Number(res.changes) > 0;
  }

  deleteSession(tokenHash: string): void {
    this.sql.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(tokenHash);
  }

  pruneSessions(olderThanTs: number): void {
    this.sql.prepare('DELETE FROM auth_sessions WHERE last_used < ?').run(olderThanTs);
  }
}

export function rowToSlot(r: Record<string, unknown>): EnergySlot {
  return {
    slot: Number(r.slot),
    pvKwh: Number(r.pv_kwh),
    gridImportKwh: Number(r.grid_import_kwh),
    gridExportKwh: Number(r.grid_export_kwh),
    batteryChargeKwh: Number(r.battery_charge_kwh),
    batteryDischargeKwh: Number(r.battery_discharge_kwh),
    homeKwh: Number(r.home_kwh),
    carKwh: Number(r.car_kwh),
    importCostEur: Number(r.import_cost_eur),
    exportRevenueEur: Number(r.export_revenue_eur),
    batterySoc: r.battery_soc == null ? null : Number(r.battery_soc),
    carSoc: r.car_soc == null ? null : Number(r.car_soc),
    source: r.source as 'live' | 'evcc',
  };
}
