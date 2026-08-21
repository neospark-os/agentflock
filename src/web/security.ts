// Plan §3.6: "Host/Origin header validation" alongside session-cookie
// auth and CSRF checks -- loopback binding alone is correctly flagged as
// insufficient for something that can kill processes and touch a repo (a
// malicious page open in the same browser could still target
// 127.0.0.1:<port> via DNS rebinding or a misconfigured proxy; Host/Origin
// checks are what actually reject a request that didn't originate from
// this server's own page).
export interface OriginCheckHeaders {
  origin?: string | string[] | undefined;
  host?: string | string[] | undefined;
}

function firstHeader(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

// `expectedHost` is `127.0.0.1:<port>` (no scheme) -- what a correctly
// bound loopback-only server's own Host header always is.
export function isAllowedRequest(headers: OriginCheckHeaders, expectedHost: string): boolean {
  const host = firstHeader(headers.host);
  if (host !== expectedHost) return false;

  // Origin is sent by the browser on every fetch/XHR (same-origin AND
  // cross-origin) in modern browsers, but NOT on a plain top-level page
  // navigation (a simple `GET /` typed in the address bar has no
  // Origin). Every route this guards is reached exclusively via the
  // page's own fetch() calls, so Origin is expected to be present and is
  // checked strictly when it is; a request with Host correct but Origin
  // altogether ABSENT is treated as suspicious for a route that should
  // only ever be fetch()-driven and is rejected too (see callers -- GET
  // `/` itself is the one route that legitimately has no Origin and is
  // never guarded by this function).
  const origin = firstHeader(headers.origin);
  if (!origin) return false;
  return origin === `http://${expectedHost}`;
}
