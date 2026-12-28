import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InverterReading } from '../server/devices/goodwe.ts';
import { nullLogger, type Logger } from '../server/log.ts';
import { ConnectionLog, LONG_OUTAGE_MS } from '../server/services/connection-log.ts';
import { InverterService, staleAfterMs } from '../server/services/inverter.ts';
import { defaultSettings } from '../server/settings.ts';

function recorder() {
  const lines: string[] = [];
  const log: Logger = {
    ...nullLogger,
    debug: (m) => void lines.push(`debug ${m}`),
    info: (m) => void lines.push(`info ${m}`),
    warn: (m) => void lines.push(`warn ${m}`),
  };
  return { lines, log };
}

describe('ConnectionLog', () => {
  it('logs outages as warning/info for normal devices', () => {
    const { lines, log } = recorder();
    const c = new ConnectionLog(log, 'Inverter');
    c.lost('Inverter offline', 0);
    c.stillLost(2 * LONG_OUTAGE_MS);
    c.restored('Inverter back online');
    expect(lines).toEqual(['warn Inverter offline', 'info Inverter back online']);
  });

  it('logs short outages of unstable devices only as debug', () => {
    const { lines, log } = recorder();
    const c = new ConnectionLog(log, 'Inverter');
    c.unstable = true;
    c.lost('Inverter offline', 0);
    c.stillLost(LONG_OUTAGE_MS - 1);
    c.restored('Inverter back online');
    expect(lines).toEqual(['debug Inverter offline', 'debug Inverter back online']);
  });

  it('still warns once when an unstable device stays offline for long, and reports the recovery', () => {
    const { lines, log } = recorder();
    const c = new ConnectionLog(log, 'Inverter');
    c.unstable = true;
    c.lost('Inverter offline', 0);
    c.stillLost(LONG_OUTAGE_MS);
    c.stillLost(2 * LONG_OUTAGE_MS);
    c.restored('Inverter back online');
    expect(lines).toEqual(['debug Inverter offline', 'warn Inverter offline for more than 60 minutes', 'info Inverter back online']);
    // the next short outage is quiet again
    c.lost('Inverter offline', 3 * LONG_OUTAGE_MS);
    c.restored('Inverter back online');
    expect(lines.slice(3)).toEqual(['debug Inverter offline', 'debug Inverter back online']);
  });
});

describe('InverterService with an unstable connection', () => {
  afterEach(() => vi.useRealTimers());

  it('logs dropouts of a (fake) inverter marked as unstable only as debug', async () => {
    vi.useFakeTimers();
    const { lines, log } = recorder();
    let failing = false;
    const reading = (): InverterReading => ({ ts: Date.now(), pvW: 1000, gridW: 0, batteryW: 0, batterySoc: 50, counters: null }) as unknown as InverterReading;
    const svc = new InverterService({
      settings: { ...defaultSettings.inverter, host: 'fake', pollIntervalSec: 5, unstableConnection: true },
      log,
      onReading: () => {},
      onChange: () => {},
      factory: () => ({ close() {}, read: async () => { if (failing) throw new Error('timed out'); return reading(); } }),
    });
    svc.start();
    await vi.advanceTimersByTimeAsync(10_000);
    failing = true;
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    failing = false;
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    svc.stop();
    expect(lines.filter((l) => !l.startsWith('debug'))).toEqual(['info Inverter online']);
    expect(lines).toContain('debug Inverter offline: timed out');
    expect(lines.some((l) => l.startsWith('debug Inverter back online'))).toBe(true);
  });
});

describe('InverterService retries', () => {
  afterEach(() => vi.useRealTimers());

  it('get rarer in a long outage and normal again afterwards', async () => {
    vi.useFakeTimers();
    let failing = true;
    let reads = 0;
    const svc = new InverterService({
      settings: { ...defaultSettings.inverter, host: 'fake', pollIntervalSec: 45 },
      log: nullLogger,
      onReading: () => {},
      onChange: () => {},
      factory: () => ({
        close() {},
        read: async () => {
          reads++;
          if (failing) throw new Error('timed out');
          return { ts: Date.now(), pvW: 1000, gridW: 0, batteryW: 0, batterySoc: 50, counters: null } as unknown as InverterReading;
        },
      }),
    });
    const during = async (min: number) => {
      const before = reads;
      await vi.advanceTimersByTimeAsync(min * 60_000);
      return reads - before;
    };
    svc.start();
    expect(await during(9)).toBeGreaterThanOrEqual(9);
    await during(6);
    expect(await during(60)).toBe(20);
    failing = false;
    await during(3);
    expect(svc.state.online).toBe(true);
    expect(await during(9)).toBe(12);
    svc.stop();
  });
});

describe('debug log entries', () => {
  it('are stored and streamed to the log viewer whatever the console log level is', async () => {
    const { Db } = await import('../server/db.ts');
    const { LogSink } = await import('../server/log.ts');
    const db = new Db(':memory:');
    const sink = new LogSink({ level: 'info', dbLevel: 'debug', quiet: true });
    sink.attachDb(db);
    const streamed: string[] = [];
    sink.onEntry((e) => void streamed.push(e.message));
    sink.logger('inverter').debug('Inverter offline: timed out');
    expect(db.queryLogs({ levels: ['debug'], limit: 10 }).map((e) => e.message)).toEqual(['Inverter offline: timed out']);
    expect(streamed).toEqual(['Inverter offline: timed out']);
  });

  it('expire after the shorter debug retention, other levels stay', async () => {
    const { Db } = await import('../server/db.ts');
    const db = new Db(':memory:');
    const now = Date.now();
    db.insertLog(now - 8 * 86400_000, 'debug', 'inverter', 'old debug');
    db.insertLog(now - 8 * 86400_000, 'info', 'inverter', 'old info');
    db.insertLog(now - 1 * 86400_000, 'debug', 'inverter', 'recent debug');
    db.pruneLogs(now - 60 * 86400_000, 100_000, now - 7 * 86400_000);
    expect(db.queryLogs({ limit: 10 }).map((e) => e.message).sort()).toEqual(['old info', 'recent debug']);
  });
});

describe('inverter staleness', () => {
  afterEach(() => vi.useRealTimers());

  it('scales with the poll interval', () => {
    expect(staleAfterMs(5)).toBe(20_000);
    expect(staleAfterMs(45)).toBe(95_000);
  });

  it('keeps data of a slowly polled (fake) inverter fresh between polls and tolerates one failed read', async () => {
    vi.useFakeTimers();
    const { lines, log } = recorder();
    let failing = false;
    const svc = new InverterService({
      settings: { ...defaultSettings.inverter, host: 'fake', pollIntervalSec: 45 },
      log,
      onReading: () => {},
      onChange: () => {},
      factory: () => ({
        close() {},
        read: async () => {
          if (failing) throw new Error('timed out');
          return { ts: Date.now(), pvW: 1000, gridW: 0, batteryW: 0, batterySoc: 50, counters: null } as unknown as InverterReading;
        },
      }),
    });
    svc.start();
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(40_000); // just before the next poll
    expect(svc.fresh()).not.toBeNull();
    failing = true;
    await vi.advanceTimersByTimeAsync(10_000); // one failed read at 45 s
    expect(svc.state.online).toBe(true);
    expect(lines.some((l) => l.includes('Inverter offline'))).toBe(false);
    svc.stop();
  });
});

