import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../db.ts';

export const SESSION_COOKIE = 'heliostat_session';
const SESSION_MAX_AGE_MS = 365 * 86400_000;

const sha256 = (s: string) => createHash('sha256').update(s).digest();

/**
 * Everybody may read. Everything that changes something requires the admin password
 * (env ADMIN_PASSWORD). A successful login sets a long-lived HttpOnly session cookie.
 */
export class Auth {
  private readonly passwordHash: Buffer | null;
  private readonly db: Db;

  constructor(db: Db, password: string | undefined) {
    this.db = db;
    this.passwordHash = password ? sha256(password) : null;
  }

  get passwordConfigured(): boolean {
    return this.passwordHash !== null;
  }

  checkPassword(candidate: string): boolean {
    if (!this.passwordHash) return false;
    return timingSafeEqual(sha256(candidate), this.passwordHash);
  }

  createSession(reply: FastifyReply, req: FastifyRequest): void {
    const token = randomBytes(32).toString('base64url');
    this.db.addSession(tokenHash(token), Date.now());
    reply.setCookie(SESSION_COOKIE, token, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: req.protocol === 'https',
      maxAge: SESSION_MAX_AGE_MS / 1000,
    });
  }

  destroySession(req: FastifyRequest, reply: FastifyReply): void {
    const token = req.cookies[SESSION_COOKIE];
    if (token) this.db.deleteSession(tokenHash(token));
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
  }

  isAuthenticated(req: FastifyRequest): boolean {
    if (!this.passwordHash) return false;
    const token = req.cookies[SESSION_COOKIE];
    if (!token) return false;
    return this.db.touchSession(tokenHash(token), Date.now(), SESSION_MAX_AGE_MS);
  }
}

function tokenHash(token: string): string {
  return sha256(token).toString('hex');
}
