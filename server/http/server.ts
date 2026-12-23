import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import type { EvccImportRequest, LogEntry, LogLevel, SessionInfo, Settings, StatsResponse } from '../../shared/types.ts';
import type { App } from '../app.ts';
import { payoff, payoffDays } from '../energy/payoff.ts';
import { statistics } from '../energy/stats.ts';
import { importFromEvcc } from '../import/evcc.ts';
import { errMsg } from '../log.ts';
import { chargingSchema, settingsSchema } from '../settings.ts';
import { Auth } from './auth.ts';

/** When this process started: the log viewer shows only this run's logs by default. */
const STARTED_AT = Math.floor(performance.timeOrigin);

export interface ServerOptions {
  app: App;
  adminPassword: string | undefined;
  staticDir: string | null;
}

export async function createServer(opts: ServerOptions): Promise<FastifyInstance> {
  const { app } = opts;
  const auth = new Auth(app.db, opts.adminPassword);
  const log = app.logSink.logger('http');
  const server = Fastify({ trustProxy: true, logger: false, bodyLimit: 1024 * 1024 });

  await server.register(fastifyCookie);

  server.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    if (err instanceof z.ZodError) {
      return reply.code(400).send({ error: 'Invalid input', details: z.prettifyError(err) });
    }
    const status = err.statusCode ?? 500;
    if (status >= 500) log.error(`${req.method} ${req.url} failed: ${errMsg(err)}`);
    return reply.code(status).send({ error: errMsg(err) });
  });

  const requireAuth = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!auth.isAuthenticated(req)) {
      return reply.code(401).send({ error: auth.passwordConfigured ? 'Login required' : 'No admin password configured (ADMIN_PASSWORD)' });
    }
  };

  // ---------------------------------------------------------------- session

  server.get('/api/session', async (req): Promise<SessionInfo> => ({
    authenticated: auth.isAuthenticated(req),
    passwordConfigured: auth.passwordConfigured,
  }));

  server.post('/api/login', async (req, reply) => {
    const { password } = z.object({ password: z.string().max(1000) }).parse(req.body);
    if (!auth.checkPassword(password)) {
      await new Promise((r) => setTimeout(r, 750)); // slow down guessing
      log.warn(`Failed login from ${req.ip}`);
      return reply.code(401).send({ error: 'Wrong password' });
    }
    auth.createSession(reply, req);
    log.info(`Login from ${req.ip}`);
    return { authenticated: true, passwordConfigured: true } satisfies SessionInfo;
  });

  server.post('/api/logout', async (req, reply) => {
    auth.destroySession(req, reply);
    return { authenticated: false, passwordConfigured: auth.passwordConfigured } satisfies SessionInfo;
  });

  // ---------------------------------------------------------------- read

  server.get('/api/health', async () => ({ ok: true, version: app.version }));

  server.get('/api/state', async () => app.liveState());

  server.get('/api/settings', async (): Promise<Settings> => app.settings);

  server.get('/api/stats', async (): Promise<StatsResponse> => {
    const { plugs, system, prices } = app.settings;
    const stats = statistics(app.db, plugs, app.car.lastFullChargeAt);
    const p = system.costEur > 0 ? payoff(payoffDays(app.db), system, prices, Date.now()) : null;
    return p ? { ...stats, payoff: p } : stats;
  });

  server.get('/api/logs', async (req) => {
    const q = z
      .object({
        level: z.string().optional(),
        source: z.string().max(100).optional(),
        q: z.string().max(200).optional(),
        before: z.coerce.number().int().positive().optional(),
        limit: z.coerce.number().int().min(1).max(1000).default(200),
        /** 1 = include the logs of earlier runs; by default only those since this process started */
        all: z.enum(['0', '1']).optional(),
      })
      .parse(req.query);
    const levels = q.level
      ? (q.level.split(',').filter((l) => ['debug', 'info', 'warn', 'error'].includes(l)) as LogLevel[])
      : undefined;
    return {
      entries: app.db.queryLogs({
        levels,
        source: q.source || undefined,
        text: q.q || undefined,
        beforeId: q.before,
        sinceTs: q.all === '1' ? undefined : STARTED_AT,
        limit: q.limit,
      }),
      sources: app.db.logSources(),
    };
  });

  // Server-Sent Events: live state + log entries
  server.get('/api/events', (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    res.write('retry: 3000\n\n');
    send('state', app.liveState());
    const offState = app.onState((s) => send('state', s));
    const offNotification = app.onNotification((n) => send('notification', n));
    const offLog = app.logSink.onEntry((e: LogEntry) => send('log', e));
    // a real event (not a comment) so the browser can detect a dead connection
    const ping = setInterval(() => send('ping', { ts: Date.now() }), 10_000);
    req.raw.on('close', () => {
      clearInterval(ping);
      offState();
      offLog();
      offNotification();
    });
  });

  // ---------------------------------------------------------------- write (auth)

  server.put('/api/settings', { preHandler: requireAuth }, async (req) => {
    const next = settingsSchema.parse(req.body) as Settings;
    return app.saveSettings(next);
  });

  server.put('/api/charging', { preHandler: requireAuth }, async (req) => {
    const patch = chargingSchema.partial().parse(req.body);
    return app.updateCharging(patch);
  });

  server.post('/api/car/charge-limit', { preHandler: requireAuth }, async (req) => {
    const { soc, wake } = z.object({ soc: z.number().int().min(50).max(100), wake: z.boolean().default(false) }).parse(req.body);
    return app.car.setChargeLimit(soc, { wake });
  });

  server.post('/api/notifications/test', { preHandler: requireAuth }, async (_req, reply) => {
    try {
      await app.ntfy.test();
    } catch (err) {
      log.warn(`Test notification failed: ${errMsg(err)}`);
      return reply.code(502).send({ error: errMsg(err) });
    }
    return { ok: true };
  });

  server.post('/api/import/evcc', { preHandler: requireAuth }, async (req) => {
    const body = z
      .object({
        url: z.url(),
        password: z.string().max(1000),
        importSettings: z.boolean(),
        importHistory: z.boolean(),
      })
      .parse(req.body) as EvccImportRequest;
    const { result, settings } = await importFromEvcc(app.db, app.settings, body, app.logSink.logger('import'));
    if (settings) app.saveSettings(settings);
    return result;
  });

  // ---------------------------------------------------------------- static UI

  if (opts.staticDir && existsSync(opts.staticDir)) {
    await server.register(fastifyStatic, {
      root: opts.staticDir,
      wildcard: true,
      setHeaders: (res, path) => {
        if (/[/\\]assets[/\\]/.test(path)) res.header('Cache-Control', 'public, max-age=31536000, immutable');
        else res.header('Cache-Control', 'no-cache');
      },
    });
  }

  return server;
}
