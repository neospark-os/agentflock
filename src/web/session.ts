import { randomBytes, timingSafeEqual } from 'node:crypto';

// Plan §3.6: the session token is never a URL query parameter (leaks into
// browser history, server/proxy access logs, and the Referer header of
// any outbound request the page makes). It travels ONLY in the URL
// FRAGMENT (`#token=...`, never sent to a server by the browser at all),
// is read once by the page's own startup script, exchanged for a
// separate one-use session, then the fragment is cleared from the
// visible URL. This module is the server-side half of that exchange.
function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  // Buffers of different length would throw inside timingSafeEqual --
  // checked first, but this itself leaks length via timing. That is an
  // accepted, standard limitation of this comparison shape (the token
  // length is fixed and public regardless), not a new hole introduced
  // here.
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export interface ExchangeResult {
  sessionId: string;
  csrfToken: string;
}

const DEFAULT_BOOTSTRAP_TTL_MS = 10 * 60_000;
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60_000;

// A single web-server process's session state -- deliberately in-memory
// only (never persisted): a session is a "you may look at / act on this
// local machine's groups for a while" grant, not a durable fact anything
// downstream depends on, and NOT persisting it means a server restart
// requires a fresh bootstrap exchange rather than silently trusting a
// stale cookie from a previous process's lifetime.
export class SessionStore {
  private readonly bootstrapToken: string;
  private bootstrapUsed = false;
  private readonly bootstrapExpiresAt: number;
  private readonly sessions = new Map<string, { csrfToken: string; createdAt: number }>();

  constructor(
    private readonly sessionTtlMs = DEFAULT_SESSION_TTL_MS,
    bootstrapTtlMs = DEFAULT_BOOTSTRAP_TTL_MS
  ) {
    this.bootstrapToken = randomBytes(32).toString('hex');
    this.bootstrapExpiresAt = Date.now() + bootstrapTtlMs;
  }

  getBootstrapToken(): string {
    return this.bootstrapToken;
  }

  // Single-use: a bootstrap token is consumed on its FIRST successful
  // exchange, whether or not the caller goes on to actually use the
  // resulting session -- a second presentation of the same fragment URL
  // (e.g. a second browser tab, or a replayed request from a log) must
  // never mint a second independent session from one printed URL.
  exchangeBootstrapToken(token: string): ExchangeResult | null {
    if (this.bootstrapUsed) return null;
    if (Date.now() > this.bootstrapExpiresAt) return null;
    if (!timingSafeEqualStrings(token, this.bootstrapToken)) return null;
    this.bootstrapUsed = true;
    const sessionId = randomBytes(32).toString('hex');
    const csrfToken = randomBytes(32).toString('hex');
    this.sessions.set(sessionId, { csrfToken, createdAt: Date.now() });
    return { sessionId, csrfToken };
  }

  private isExpired(createdAt: number): boolean {
    return Date.now() - createdAt > this.sessionTtlMs;
  }

  validateSession(sessionId: string | undefined): boolean {
    if (!sessionId) return false;
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    if (this.isExpired(s.createdAt)) {
      this.sessions.delete(sessionId);
      return false;
    }
    return true;
  }

  // Double-submit-style check, but server-bound rather than cookie-bound
  // on both sides: the CSRF token is issued once at exchange time and
  // never travels as a cookie (a cookie-readable-by-JS CSRF token is not
  // meaningfully double-submit at all) -- the client holds it in memory
  // and echoes it back in a custom header on every mutating request,
  // checked here against the value bound to that session id.
  validateCsrf(sessionId: string | undefined, csrfToken: string | undefined): boolean {
    if (!sessionId || !csrfToken) return false;
    const s = this.sessions.get(sessionId);
    if (!s || this.isExpired(s.createdAt)) return false;
    return timingSafeEqualStrings(s.csrfToken, csrfToken);
  }
}
