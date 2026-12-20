import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { App } from '../server/app.ts';
import { Db } from '../server/db.ts';
import { statistics } from '../server/energy/stats.ts';
import { createServer } from '../server/http/server.ts';
import { importHistory } from '../server/import/evcc.ts';
import { LogSink } from '../server/log.ts';
import { defaultSettings } from '../server/settings.ts';

describe('evcc history import', () => {
  it('maps evcc series to slots, consumers and statistics', () => {
    const db = new Db(':memory:');
    const slot = (iso: string, p: Record<string, number>) => ({ start: iso, end: iso, ...p });
    const t1 = '2026-11-25T13:00:00+01:00';
    const t2 = '2026-11-25T13:15:00+01:00';
    importHistory(
      db,
      [
        { title: 'PV', group: 'pv', data: [slot(t1, { energy: 1.1 }), slot(t2, { energy: 0.8 })] },
        { title: 'grid', group: 'grid', data: [slot(t1, { energy: 0.5, returnEnergy: 0.1, cost: 0.135, returnCost: 0.0073 })] },
        { title: 'Battery', group: 'battery', data: [slot(t1, { energy: 0.454, returnEnergy: 0, socTemp: 70 }), slot(t2, { energy: 0.329, socTemp: 72 })] },
        { title: 'home', group: 'home', data: [slot(t1, { energy: 0.489 })] },
        { title: 'Garage', group: 'loadpoint', data: [slot(t1, { energy: 0.6, socTemp: 60 })] },
        { title: 'Heizstab', group: 'consumer', data: [slot(t1, { energy: 0.434 })] },
        { title: 'forecast', group: 'forecast', data: [slot(t1, { energy: 9 })] },
      ],
      [{ id: 'heizstab', name: 'Heizstab', host: 'x', enabled: true, minBatterySoc: 0 }],
    );
    const s = statistics(db, [{ id: 'heizstab', name: 'Heizstab', host: 'x', enabled: true, minBatterySoc: 0 }]);
    expect(s.totals.pvKwh).toBeCloseTo(1.9);
    expect(s.totals.gridImportKwh).toBeCloseTo(0.5);
    expect(s.totals.gridExportKwh).toBeCloseTo(0.1);
    expect(s.totals.batteryChargeKwh).toBeCloseTo(0.783);
    expect(s.totals.consumptionKwh).toBeCloseTo(1.089);
    expect(s.totals.carKwh).toBeCloseTo(0.6);
    expect(s.totals.importCostEur).toBeCloseTo(0.135);
    expect(s.totals.exportRevenueEur).toBeCloseTo(0.0073);
    expect(s.consumers).toEqual([{ id: 'heizstab', name: 'Heizstab', kwh: 0.434 }]);
    // a consumer that is not configured (removed plug, unmapped evcc consumer) is not listed
    db.upsertConsumerEnergy(Date.parse(t1) / 1000, 'removed-plug', 1.5, 'live');
    expect(statistics(db, [{ id: 'heizstab', name: 'Heizstab', host: 'x', enabled: true, minBatterySoc: 0 }]).consumers.map((c) => c.id)).toEqual(['heizstab']);
    expect(s.soc.soc).toEqual([70, 72]);
    expect(s.daily.t).toHaveLength(1);
  });

  it('never overwrites live data', () => {
    const db = new Db(':memory:');
    const base = { pvKwh: 1, gridImportKwh: 0, gridExportKwh: 0, batteryChargeKwh: 0, batteryDischargeKwh: 0, homeKwh: 1, carKwh: 0, importCostEur: 0, exportRevenueEur: 0, batterySoc: 50, carSoc: null };
    db.upsertEnergy({ slot: 900, ...base, source: 'live' });
    db.upsertEnergy({ slot: 900, ...base, pvKwh: 5, source: 'evcc' });
    expect(db.getEnergySlot(900)?.pvKwh).toBe(1);
  });
});

describe('HTTP API', () => {
  let app: App;
  let server: FastifyInstance;

  beforeEach(async () => {
    const db = new Db(':memory:');
    const sink = new LogSink({ quiet: true });
    sink.attachDb(db);
    app = new App({ db, logSink: sink, version: 'test' });
    server = await createServer({ app, adminPassword: 'secret', staticDir: null });
  });
  afterEach(async () => {
    await server.close();
  });

  it('allows reading without login', async () => {
    expect((await server.inject({ url: '/api/state' })).statusCode).toBe(200);
    expect((await server.inject({ url: '/api/settings' })).json()).toMatchObject({ prices: defaultSettings.prices });
    expect((await server.inject({ url: '/api/stats' })).statusCode).toBe(200);
    expect((await server.inject({ url: '/api/logs?level=info,warn' })).statusCode).toBe(200);
  });

  it('shows only the logs of the current run unless asked for all', async () => {
    app.db.insertLog(Math.floor(performance.timeOrigin) - 3600_000, 'info', 'main', 'from an earlier run');
    app.db.insertLog(Date.now(), 'info', 'main', 'from this run');
    const msgs = async (q: string) => ((await server.inject({ url: `/api/logs?level=info${q}` })).json().entries as { message: string }[]).map((e) => e.message);
    expect(await msgs('')).toContain('from this run');
    expect(await msgs('')).not.toContain('from an earlier run');
    expect(await msgs('&all=1')).toContain('from an earlier run');
  });

  it('requires login for changes', async () => {
    const put = await server.inject({ method: 'PUT', url: '/api/charging', payload: { smartEnabled: true } });
    expect(put.statusCode).toBe(401);

    const bad = await server.inject({ method: 'POST', url: '/api/login', payload: { password: 'nope' } });
    expect(bad.statusCode).toBe(401);

    const login = await server.inject({ method: 'POST', url: '/api/login', payload: { password: 'secret' } });
    expect(login.statusCode).toBe(200);
    const cookie = login.cookies.find((c) => c.name === 'heliostat_session')!;
    expect(cookie.httpOnly).toBe(true);
    const headers = { cookie: `heliostat_session=${cookie.value}` };

    expect((await server.inject({ url: '/api/session', headers })).json()).toEqual({ authenticated: true, passwordConfigured: true });
    const ok = await server.inject({ method: 'PUT', url: '/api/charging', payload: { smartEnabled: true, minSoc: 20 }, headers });
    expect(ok.statusCode).toBe(200);
    expect(app.settings.charging).toMatchObject({ smartEnabled: true, minSoc: 20 });

    const invalid = await server.inject({ method: 'PUT', url: '/api/charging', payload: { minSoc: 200 }, headers });
    expect(invalid.statusCode).toBe(400);

    await server.inject({ method: 'POST', url: '/api/logout', headers });
    expect((await server.inject({ method: 'PUT', url: '/api/charging', payload: {}, headers })).statusCode).toBe(401);
  });

  it('validates full settings', async () => {
    const login = await server.inject({ method: 'POST', url: '/api/login', payload: { password: 'secret' } });
    const headers = { cookie: `heliostat_session=${login.cookies[0].value}` };
    const s = structuredClone(defaultSettings);
    s.car.minAmps = 20; // > maxAmps
    expect((await server.inject({ method: 'PUT', url: '/api/settings', payload: s, headers })).statusCode).toBe(400);
    s.car.minAmps = 6;
    s.prices.importEurPerKwh = 0.27;
    expect((await server.inject({ method: 'PUT', url: '/api/settings', payload: s, headers })).statusCode).toBe(200);
    expect(app.settings.prices.importEurPerKwh).toBe(0.27);
  });
});
