// A single named cookie (`af_session`) is all this server ever sets --
// deliberately no dependency pulled in for this (plan §3.8: "no build
// step," kept in the same spirit for the web server's own dependency
// footprint).
const COOKIE_NAME = 'af_session';

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

export function getSessionId(cookieHeader: string | undefined): string | undefined {
  return parseCookies(cookieHeader)[COOKIE_NAME];
}

// HttpOnly (JS on the page can never read it, so an XSS in rendered
// agent content -- structurally ruled out anyway, see the client's
// textContent-only rendering -- still couldn't exfiltrate it even if it
// existed) + SameSite=Strict (never sent on a cross-site request at all,
// including top-level navigation from another origin -- the primary CSRF
// defense; the explicit CSRF-token check on mutating routes is
// defense-in-depth on top of this, not the only layer).
export function serializeSessionCookie(sessionId: string): string {
  return `${COOKIE_NAME}=${encodeURIComponent(sessionId)}; HttpOnly; SameSite=Strict; Path=/`;
}

export function serializeClearedSessionCookie(): string {
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
}
