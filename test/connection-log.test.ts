import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InverterReading } from '../server/devices/goodwe.ts';
import { nullLogger, type Logger } from '../server/log.ts';
import { ConnectionLog, LONG_OUTAGE_MS } from '../server/services/connection-log.ts';
import { InverterService } from '../server/services/inverter.ts';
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
