// Edge protections of the HTTP server (they apply to the API, the static files and Vite in dev mode).
//
// 1) DNS rebinding: a malicious site can make its own domain resolve to 127.0.0.1 and,
//    that way, read /api/snapshot "as if it were the same origin". The browser sends the Host header
//    with the attacker's domain, so we only accept a Host that is a literal IP, `localhost`
//    (or `*.localhost`) or a name allowed in HABBLAUD_ALLOWED_HOSTS.
// 2) CSRF: requests that change state (POST) require `Content-Type: application/json` — which a
//    form or a "simple" fetch from another site cannot send without a CORS preflight, which
//    this server never authorizes — and, when there is an `Origin`, it has to be the same origin as the Host
//    or a name from HABBLAUD_ALLOWED_HOSTS (another port of localhost only passes in dev mode).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { tr } from '../../shared/i18n';

/** Names allowed by HABBLAUD_ALLOWED_HOSTS (comma-separated list; the port is ignored). */
export function parseAllowedHosts(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const item of (raw ?? '').split(',')) {
    const name = hostnameOf(item.trim());
    if (name) out.add(name);
  }
  return out;
}

/**
 * Host name (lowercase, without port and without brackets in IPv6) from a Host header
 * or from a `host[:porta]`. Returns undefined if the value is invalid.
 */
export function hostnameOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const v = value.trim().toLowerCase();
  if (!v) return undefined;
  if (v.startsWith('[')) {
    const end = v.indexOf(']');
    if (end < 0) return undefined;
    const rest = v.slice(end + 1);
    if (rest && !validPortSuffix(rest)) return undefined;
    return v.slice(1, end);
  }
  const m = /^([a-z0-9._-]+)(:\d{1,5})?$/.exec(v);
  if (m?.[2] && !validPortSuffix(m[2])) return undefined;
  return m ? m[1].replace(/\.$/, '') : undefined;
}

/** Whether `suffix` is a `:port` with a port from 1 to 65535. */
function validPortSuffix(suffix: string): boolean {
  if (!/^:\d{1,5}$/.test(suffix)) return false;
  const port = Number(suffix.slice(1));
  return port >= 1 && port <= 65_535;
}

function isLoopbackName(name: string): boolean {
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  if (name === '::1') return true;
  return isIP(name) === 4 && name.startsWith('127.');
}

/**
 * Local Host header (`localhost`, `*.localhost`, 127.x or `[::1]`; port ignored)? Used by the terminal, the
 * permissions and the messages, which only serve whoever opened Habblaud from the computer itself: a network IP or
 * a name from HABBLAUD_ALLOWED_HOSTS (proxy, tunnel) does not do. Absent or invalid: false.
 */
export function isLoopbackHost(host: string | undefined): boolean {
  const name = hostnameOf(host);
  return !!name && isLoopbackName(name);
}

/**
 * Host accepted? Literal IP (no DNS involved, so no rebinding), `localhost`/`*.localhost`
 * (browsers always resolve it to the loopback) or a name from HABBLAUD_ALLOWED_HOSTS.
 * No Host header (HTTP/1.0, command-line tools): accepted — browsers always send it.
 */
export function hostAllowed(host: string | undefined, allowed: ReadonlySet<string>): boolean {
  if (host === undefined) return true;
  const name = hostnameOf(host);
  if (!name) return false;
  return isIP(name) !== 0 || isLoopbackName(name) || allowed.has(name);
}

/**
 * Origin accepted for requests that change state: absent (curl, scripts, hooks), the same origin as the
 * request's Host or a name from HABBLAUD_ALLOWED_HOSTS (whatever its port). Another port of
 * localhost/loopback only passes with `looseLoopback` (dev mode).
 */
export function originAllowed(origin: string | undefined, host: string | undefined, allowed: ReadonlySet<string>, looseLoopback = false): boolean {
  if (origin === undefined) return true;
  if (origin === 'null') return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  // Same name and port. The scheme isn't compared: behind a proxy that ends TLS, an https page reaches us as http.
  // A trailing dot stays: browsers treat `app.localhost.` as another origin.
  const defaultPort = url.protocol === 'https:' ? 443 : 80;
  const hostValue = host?.trim().toLowerCase() ?? '';
  const port = /:(\d+)$/.exec(hostValue);
  const hostName = port ? hostValue.slice(0, port.index) : hostValue;
  if (url.hostname === hostName && Number(url.port || defaultPort) === Number(port?.[1] ?? defaultPort)) return true;
  const name = hostnameOf(url.host);
  return !!name && ((looseLoopback && isLoopbackName(name)) || allowed.has(name));
}

export function isJsonContentType(value: string | undefined): boolean {
  return !!value && /^application\/json\s*(;|$)/i.test(value.trim());
}

function reject(res: ServerResponse, status: number, message: string): void {
  const body = `${message}\n`;
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

export interface GuardOptions {
  /** Extra names accepted in Host/Origin (HABBLAUD_ALLOWED_HOSTS). */
  allowedHosts?: ReadonlySet<string>;
  /** Accepts an Origin from any loopback port (dev mode only). */
  looseLoopbackOrigin?: boolean;
}

/**
 * Returns a filter for the start of each request: it answers (and returns true) when the
 * request must be refused; otherwise it returns false and does not touch the response.
 */
export function createRequestGuard(opts: GuardOptions = {}): (req: IncomingMessage, res: ServerResponse) => boolean {
  const allowed = opts.allowedHosts ?? new Set<string>();
  return (req, res) => {
    const host = req.headers.host;
    if (!hostAllowed(host, allowed)) {
      reject(
        res,
        403,
        tr('Host not allowed: {0}. Open Habblaud at http://localhost (or by IP) ', [String(host).slice(0, 100)]) +
          tr('or allow the name in HABBLAUD_ALLOWED_HOSTS.'),
      );
      return true;
    }
    const method = req.method ?? 'GET';
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (!originAllowed(origin, host, allowed, opts.looseLoopbackOrigin ?? false)) {
      reject(res, 403, tr('Origin not allowed.'));
      return true;
    }
    const path = (req.url ?? '/').split('?')[0];
    if (path.startsWith('/api/') && !isJsonContentType(req.headers['content-type'])) {
      reject(res, 415, tr('Send the body as JSON (Content-Type: application/json).'));
      return true;
    }
    return false;
  };
}
