import type { LogEntry, LogLevel } from '../shared/types.ts';
import type { Db } from './db.ts';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(message: string, data?: unknown): void;
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
  child(source: string): Logger;
}

type Listener = (entry: LogEntry) => void;

/**
 * Writes log entries to stdout and (from `minDbLevel` upwards) to SQLite so they can be shown in the
 * log viewer. Listeners receive every persisted entry (used for live tailing over SSE).
 */
export class LogSink {
  private db: Db | null = null;
  private listeners = new Set<Listener>();
  private memId = 0;
  private readonly minLevel: number;
  private readonly minDbLevel: number;

  constructor(opts: { level?: LogLevel; dbLevel?: LogLevel; quiet?: boolean } = {}) {
    this.minLevel = LEVELS[opts.level ?? 'info'];
    this.minDbLevel = LEVELS[opts.dbLevel ?? 'info'];
    this.quiet = opts.quiet ?? false;
  }

  private readonly quiet: boolean;

  attachDb(db: Db): void {
    this.db = db;
  }

  onEntry(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  write(level: LogLevel, source: string, message: string, data?: unknown): void {
    const ts = Date.now();
    if (!this.quiet && LEVELS[level] >= this.minLevel) {
      const line = `${new Date(ts).toISOString()} ${level.toUpperCase().padEnd(5)} [${source}] ${message}`;
      const extra = data === undefined ? '' : ' ' + safeJson(data);
      (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(line + extra + '\n');
    }
    if (LEVELS[level] < this.minDbLevel) return;
    let id = --this.memId;
    if (this.db) {
      try {
        id = this.db.insertLog(ts, level, source, message, normalize(data));
      } catch (err) {
        process.stderr.write(`failed to persist log entry: ${String(err)}\n`);
      }
    }
    const entry: LogEntry = { id, ts, level, source, message, ...(data !== undefined ? { data: normalize(data) } : {}) };
    for (const l of this.listeners) l(entry);
  }

  logger(source: string): Logger {
    const sink = this;
    return {
      debug: (m, d) => sink.write('debug', source, m, d),
      info: (m, d) => sink.write('info', source, m, d),
      warn: (m, d) => sink.write('warn', source, m, d),
      error: (m, d) => sink.write('error', source, m, d),
      child: (s) => sink.logger(s),
    };
  }
}

function normalize(data: unknown): unknown {
  if (data instanceof Error) return { error: data.message };
  return data;
}

function safeJson(data: unknown): string {
  try {
    return JSON.stringify(normalize(data));
  } catch {
    return String(data);
  }
}

/** Human-readable message of anything thrown. */
export function errMsg(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message && !err.message.includes(cause.message)) {
      return `${err.message}: ${cause.message}`;
    }
    return err.message;
  }
  return String(err);
}

/** A logger that discards everything (tests). */
export const nullLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child: () => nullLogger,
};
