import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { App } from './app.ts';
import { Db } from './db.ts';
import { createServer } from './http/server.ts';
import { LogSink } from './log.ts';
import type { LogLevel } from '../shared/types.ts';

const root = resolve(import.meta.dirname, '..');
const env = process.env;
const version = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version;

const dataDir = resolve(env.DATA_DIR ?? join(root, 'data'));
const port = Number(env.PORT ?? 8080);
const host = env.HOST ?? '0.0.0.0';
const level = (env.LOG_LEVEL ?? 'info') as LogLevel;
const staticDir = env.STATIC_DIR ?? join(root, 'dist', 'web');

// LOG_LEVEL only affects the console; the log viewer always gets every level (debug is kept 7 days)
const sink = new LogSink({ level, dbLevel: 'debug' });
const log = sink.logger('main');
let db: Db;
try {
  db = new Db(join(dataDir, 'heliostat.db'));
} catch (err) {
  const uid = process.getuid?.() ?? '?';
  log.error(
    `Cannot open the database in ${dataDir}: ${(err as Error).message}. ` +
      `The directory must exist and be writable for the user Heliostat runs as (uid ${uid}).`,
  );
  process.exit(1);
}
sink.attachDb(db);

if (!env.ADMIN_PASSWORD) {
  log.warn('ADMIN_PASSWORD is not set – Heliostat runs read-only (no settings or control changes possible)');
}

const app = new App({ db, logSink: sink, version });
const server = await createServer({ app, adminPassword: env.ADMIN_PASSWORD, staticDir });

app.start();
await server.listen({ port, host });
log.info(`Listening on http://${host}:${port} (data: ${dataDir})`);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`Received ${signal}, shutting down`);
  app.stop();
  await server.close().catch(() => undefined);
  db.close();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (err) => log.error('Unhandled rejection', err));
