import type { Logger } from '../log.ts';

/** A device marked as unstable still gets one warning when it stays offline this long. */
export const LONG_OUTAGE_MS = 60 * 60_000;

/**
 * Logs when a device loses and regains its connection. Normally as warning/info; for devices marked
 * with "unstable connection" only as debug – unless an outage lasts longer than LONG_OUTAGE_MS,
 * which is still reported (once), together with the recovery.
 */
export class ConnectionLog {
  unstable = false;
  private readonly log: Logger;
  private readonly name: string;
  private since: number | null = null;
  private longWarned = false;

  constructor(log: Logger, name: string) {
    this.log = log;
    this.name = name;
  }

  /** The connection was lost (call once per outage). */
  lost(message: string, now = Date.now()): void {
    this.since ??= now;
    if (this.unstable) this.log.debug(message);
    else this.log.warn(message);
  }

  /** Still offline (call on every failed attempt). */
  stillLost(now = Date.now()): void {
    if (!this.unstable || this.since === null || this.longWarned || now - this.since < LONG_OUTAGE_MS) return;
    this.longWarned = true;
    this.log.warn(`${this.name} offline for more than ${Math.round(LONG_OUTAGE_MS / 60_000)} minutes`);
  }

  /** The connection is back. */
  restored(message: string): void {
    if (!this.unstable || this.longWarned) this.log.info(message);
    else this.log.debug(message);
    this.since = null;
    this.longWarned = false;
  }
}
