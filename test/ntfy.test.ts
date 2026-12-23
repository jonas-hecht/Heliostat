import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { App } from '../server/app.ts';
import { Db } from '../server/db.ts';
import { createServer } from '../server/http/server.ts';
import { LogSink } from '../server/log.ts';
import { defaultSettings, settingsSchema, withDefaults } from '../server/settings.ts';

// Nothing here talks to a real ntfy server.
describe('ntfy notifications', () => {
  let app: App;
  let server: FastifyInstance;
  let sent: { url: string; body: Record<string, unknown> }[];
  let respond: () => Promise<Response>;
  const notifications = { ntfyUrl: 'http://ntfy', topic: 'home' };

  beforeEach(async () => {
    sent = [];
    respond = async () => new Response('{}');
    const db = new Db(':memory:');
    const logSink = new LogSink({ quiet: true });
    logSink.attachDb(db);
    app = new App({
      db,
      logSink,
      version: 'test',
      ntfyFetch: async (url, init) => {
        sent.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return respond();
      },
    });
    server = await createServer({ app, adminPassword: 'secret', staticDir: null });
  });
  afterEach(() => server.close());

  const failed = { type: 'command-failed', title: 'Model 3: command failed', body: 'Größer als 80 % – nein' } as const;

  it('is off without a server', async () => {
    await app.ntfy.notify(failed);
    expect(sent).toEqual([]);
  });

  it('publishes JSON to the server root; failures have a higher priority', async () => {
    app.saveSettings({ ...defaultSettings, notifications });
    await app.ntfy.notify(failed);
    await app.ntfy.notify({ type: 'target-reached', title: 'T', body: 'B' });
    expect(sent[0]).toEqual({
      url: 'http://ntfy/',
      body: { topic: 'home', title: failed.title, message: failed.body, tags: ['warning'], priority: 4 },
    });
    expect(sent[1].body.priority).toBe(3);
  });

  it('logs a failure instead of throwing', async () => {
    app.saveSettings({ ...defaultSettings, notifications });
    respond = async () => new Response('{"error":"limit reached"}', { status: 429 });
    await app.ntfy.notify(failed);
    respond = async () => {
      throw new TypeError('fetch failed');
    };
    await app.ntfy.notify(failed);
    const warnings = app.db.queryLogs({ levels: ['warn'], source: 'ntfy', limit: 10 }).map((l) => l.message);
    expect(warnings).toHaveLength(2);
    expect(warnings.join()).toContain('HTTP 429 (limit reached)');
  });

  it('sends a test message for admins only and reports the reason of a failure', async () => {
    const test = (headers = {}) => server.inject({ method: 'POST', url: '/api/notifications/test', headers });
    expect((await test()).statusCode).toBe(401);
    const login = await server.inject({ method: 'POST', url: '/api/login', payload: { password: 'secret' } });
    const headers = { cookie: `heliostat_session=${login.cookies[0].value}` };
    expect((await test(headers)).json()).toEqual({ error: 'No ntfy server configured' });
    app.saveSettings({ ...defaultSettings, notifications });
    expect((await test(headers)).statusCode).toBe(200);
    respond = async () => new Response('', { status: 500 });
    const res = await test(headers);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'ntfy answered HTTP 500' });
  });

  it('validates the settings and accepts stored ones of older versions', () => {
    const ok = (n: Partial<typeof notifications>) => settingsSchema.safeParse({ ...defaultSettings, notifications: { ...notifications, ...n } }).success;
    expect([ok({}), ok({ ntfyUrl: '' }), ok({ ntfyUrl: 'https://ntfy.intern:8443/' })]).toEqual([true, true, true]);
    expect([ok({ ntfyUrl: 'http://ntfy/home' }), ok({ ntfyUrl: 'ntfy' }), ok({ topic: '' }), ok({ topic: 'a b' })]).toEqual([false, false, false, false]);
    const { notifications: _, ...old } = defaultSettings;
    expect(withDefaults(old)).toEqual({ settings: defaultSettings, problems: null });
  });

  it('removes the data of the former Web Push notifications from an existing database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'heliostat-'));
    try {
      const path = join(dir, 'x.db');
      new Db(path).close();
      const old = new DatabaseSync(path);
      old.exec(`CREATE TABLE push_subscriptions (endpoint TEXT PRIMARY KEY);
        INSERT INTO kv VALUES ('push.vapid', '{}'), ('settings', '{}'); PRAGMA user_version = 2;`);
      old.close();
      const db = new Db(path);
      expect(db.sql.prepare("SELECT name FROM sqlite_master WHERE name = 'push_subscriptions'").all()).toEqual([]);
      expect(db.getKv('push.vapid')).toBeUndefined();
      expect(db.getKv('settings')).toEqual({});
      db.close();
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
