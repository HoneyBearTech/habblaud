// Authenticated remote access (phone on the same network): a SECOND port, with user, password and HTTPS.
//
// The main port stays on the loopback only (hooks, plugins and the browser of the computer itself, without login).
// The remote port accepts any address, but EVERY request on it goes through here before the API: without the session
// cookie, the page becomes the login screen and the API answers 401. What separates "local" from "remote" is the port
// the connection arrived on, never the Host header (which a client on the network imitates at will).
//
// Configuration (written by `npm run remote:setup`, scripts/remote-setup.ts):
//   HABBLAUD_REMOTE_USER + HABBLAUD_REMOTE_PASSWORD_HASH  turn the port on (the hash is scrypt, see
//                                                         remote/password.ts; a plain-text password is not accepted)
//   HABBLAUD_REMOTE_ALLOW   what the remote session can do besides viewing: permissions, messages, terminal ("none" =
//                           view only). Default: permissions.
//   HABBLAUD_REMOTE_TLS_DIR folder with server.key, server.crt (and ca.crt, served at /remote/ca.crt). Default:
//                           /remote-tls in Docker, ~/.habblaud/remote-tls/server in Node. Without a certificate the
//                           port does not come up, unless HABBLAUD_REMOTE_INSECURE_HTTP=1 (plain HTTP: password and
//                           cookie in plain sight on the network).
//   HABBLAUD_REMOTE_PORT / HABBLAUD_REMOTE_HOST  Node only (default 0.0.0.0:4748); in Docker the container always
//                           listens on 0.0.0.0:4748 and what decides the exposure is the published port
//                           (HABBLAUD_REMOTE_BIND).
//   HABBLAUD_REMOTE_TRUST_PROXY  set by hand, Node only: exact IP addresses (comma-separated) of reverse proxies in
//                           front of the port. Only on requests that come straight from one of them, the brake reads
//                           the visitor's address from X-Forwarded-For and X-Forwarded-Proto: https adds Secure to the
//                           cookie; without it both headers are ignored. Ignored in Docker: every visitor arrives from
//                           Docker's gateway address, so trusting it would trust everyone.
//
// Session: HttpOnly + SameSite=Strict cookie (+ Secure with HTTPS, on the port or reported by a trusted proxy) signed
// with HMAC; key = random secret in
// <dataDir>/remote-secret mixed with the user and the password hash: changing the password drops all sessions.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unwatchFile, watchFile, writeFileSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { errMsg, log } from '../log';
import { parsePasswordHash, verifyPassword, type PasswordHash } from '../remote/password';
import { hostAllowed } from './guard';
import { getLocale, tr } from '../../shared/i18n';

export type RemoteFeature = 'permissions' | 'messages' | 'terminal' | 'spawn';

const FEATURES: readonly RemoteFeature[] = ['permissions', 'messages', 'terminal', 'spawn'];

export interface RemoteTls {
  dir: string;
  keyFile: string;
  certFile: string;
  caFile: string;
}

export interface RemoteConfig {
  port: number;
  host: string;
  user: string;
  passwordHash: PasswordHash;
  /** Text of the hash as it came from the environment (it goes into the sessions' key). */
  passwordHashText: string;
  allow: ReadonlySet<RemoteFeature>;
  /** Reverse proxies (exact addresses, normalized) whose X-Forwarded-For and X-Forwarded-Proto count; empty = none (HABBLAUD_REMOTE_TRUST_PROXY). */
  trustProxy: ReadonlySet<string>;
  /** Entries of HABBLAUD_REMOTE_TRUST_PROXY that aren't IP addresses (the server warns about them at start-up). */
  trustProxyInvalid: readonly string[];
  /** Absent = plain HTTP (only with HABBLAUD_REMOTE_INSECURE_HTTP=1). */
  tls?: RemoteTls;
}

export const DEFAULT_REMOTE_PORT = 4748;
export const COOKIE = 'habblaud_remote';
export const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
/** Deadline for the first byte of a connection on the remote port (before knowing whether it is HTTPS). */
const FIRST_BYTE_MS = 15_000;

function truthy(v: string | undefined): boolean {
  return !!v && /^(1|true|yes|sim|on)$/i.test(v.trim());
}

export function defaultTlsDir(env: NodeJS.ProcessEnv, inDocker: boolean): string {
  if (env.HABBLAUD_REMOTE_TLS_DIR?.trim()) return env.HABBLAUD_REMOTE_TLS_DIR.trim();
  return inDocker ? '/remote-tls' : join(env.HOME || homedir(), '.habblaud', 'remote-tls', 'server');
}

/** Turns remote access on from the environment. `warning` explains why it stayed off when it looks intentional. */
export function parseRemoteConfig(
  env: NodeJS.ProcessEnv,
  inDocker: boolean,
  exists: (path: string) => boolean = existsSync,
): { config?: RemoteConfig; warning?: string } {
  const user = env.HABBLAUD_REMOTE_USER?.trim() ?? '';
  const hashText = env.HABBLAUD_REMOTE_PASSWORD_HASH?.trim() ?? '';
  const plain = env.HABBLAUD_REMOTE_PASSWORD ?? '';
  if (!user && !hashText && !plain) return {};
  if (plain && !hashText) return { warning: tr("remote access off: a plain-text password (HABBLAUD_REMOTE_PASSWORD) isn't accepted; run npm run remote:setup") };
  if (!user || !hashText) return { warning: tr('remote access off: HABBLAUD_REMOTE_USER and HABBLAUD_REMOTE_PASSWORD_HASH are missing; run npm run remote:setup') };
  const passwordHash = parsePasswordHash(hashText);
  if (!passwordHash) return { warning: tr('remote access off: invalid HABBLAUD_REMOTE_PASSWORD_HASH; run npm run remote:setup') };
  const dir = defaultTlsDir(env, inDocker);
  const tls: RemoteTls = { dir, keyFile: join(dir, 'server.key'), certFile: join(dir, 'server.crt'), caFile: join(dir, 'ca.crt') };
  const hasTls = exists(tls.keyFile) && exists(tls.certFile);
  const insecure = truthy(env.HABBLAUD_REMOTE_INSECURE_HTTP);
  if (!hasTls && !insecure) return { warning: tr('remote access off: no certificate in {0} (HTTPS is required); run npm run remote:setup', [dir]) };
  const rawPort = Number.parseInt(env.HABBLAUD_REMOTE_PORT ?? '', 10);
  const port = inDocker ? DEFAULT_REMOTE_PORT : Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65536 ? rawPort : DEFAULT_REMOTE_PORT;
  const host = inDocker ? '0.0.0.0' : env.HABBLAUD_REMOTE_HOST?.trim() || '0.0.0.0';
  // In Docker every visitor arrives from the gateway's address: trusting it would trust everyone.
  const trust = parseTrustProxy(inDocker ? undefined : env.HABBLAUD_REMOTE_TRUST_PROXY);
  return {
    config: {
      port,
      host,
      user,
      passwordHash,
      passwordHashText: hashText,
      allow: parseAllow(env.HABBLAUD_REMOTE_ALLOW),
      trustProxy: trust.ips,
      trustProxyInvalid: trust.invalid,
      tls: hasTls ? tls : undefined,
    },
  };
}

export function parseAllow(raw: string | undefined): Set<RemoteFeature> {
  if (raw === undefined || !raw.trim()) return new Set<RemoteFeature>(['permissions']);
  const out = new Set<RemoteFeature>();
  for (const part of raw.split(',')) {
    const p = part.trim().toLowerCase();
    if ((FEATURES as readonly string[]).includes(p)) out.add(p as RemoteFeature);
  }
  return out;
}

/** Signing secret: read from `file` or created (32 bytes, permission 600). Without a writable disk, valid only for this run. */
export function loadSecret(file: string): Buffer {
  try {
    if (existsSync(file)) {
      const hex = readFileSync(file, 'utf8').trim();
      if (/^[0-9a-f]{64}$/.test(hex)) return Buffer.from(hex, 'hex');
    }
    const secret = randomBytes(32);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, secret.toString('hex'), { mode: 0o600 });
    chmodSync(file, 0o600);
    return secret;
  } catch {
    return randomBytes(32);
  }
}

/** Compares in constant time (both sides become digests of the same size). */
export function safeEqual(a: string, b: string): boolean {
  const h = (s: string) => createHash('sha256').update(s, 'utf8').digest();
  return timingSafeEqual(h(a), h(b));
}

/** A time as this server saves it: whole milliseconds. */
function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export class RemoteSessions {
  private readonly key: Buffer;
  /** Signature -> expiry of the tokens ended by "Sign out" before expiring (the deleted cookie is not enough: a copy would work until it expires). */
  private readonly revoked = new Map<string, number>();
  /** Tokens signed in before this don't work (the list of ended tokens was unreadable at a start-up); 0 = no cut-off. */
  private notBefore = 0;

  constructor(
    secret: Buffer,
    cfg: Pick<RemoteConfig, 'user' | 'passwordHashText'>,
    private readonly now: () => number = Date.now,
    /** Where the list of ended tokens survives restarts (absent = in memory only). */
    private readonly revokedFile?: string,
  ) {
    this.key = createHmac('sha256', secret).update(`${cfg.user}\0${cfg.passwordHashText}`, 'utf8').digest();
    this.loadRevoked();
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.key).update(payload, 'utf8').digest('base64url');
  }

  issue(): { token: string; maxAgeS: number } {
    const exp = this.now() + SESSION_MS;
    const payload = `v1.${exp}`;
    return { token: `${payload}.${this.sign(payload)}`, maxAgeS: Math.floor(SESSION_MS / 1000) };
  }

  verify(token: string | undefined): boolean {
    const parsed = this.parse(token);
    return !!parsed && parsed.exp - SESSION_MS >= this.notBefore && !this.revoked.has(parsed.sig);
  }

  /** Ends this token ("Sign out" button); an invalid or expired token changes nothing. */
  revoke(token: string | undefined): void {
    const parsed = this.parse(token);
    if (!parsed) return;
    const now = this.now();
    for (const [sig, exp] of this.revoked) if (exp <= now) this.revoked.delete(sig);
    this.revoked.set(parsed.sig, parsed.exp);
    this.saveRevoked();
  }

  private parse(token: string | undefined): { exp: number; sig: string } | undefined {
    if (!token) return undefined;
    const m = /^v1\.(\d{10,16})\.([A-Za-z0-9_-]{43})$/.exec(token);
    if (!m) return undefined;
    const exp = Number(m[1]);
    if (exp <= this.now()) return undefined;
    const expected = Buffer.from(this.sign(`v1.${m[1]}`));
    const got = Buffer.from(m[2]);
    return expected.length === got.length && timingSafeEqual(expected, got) ? { exp, sig: m[2] } : undefined;
  }

  /** Only a missing file means nobody ended yet: any other problem with it ends the sessions signed in before now. */
  private loadRevoked(): void {
    if (!this.revokedFile) return;
    const now = this.now();
    try {
      const data: unknown = JSON.parse(readFileSync(this.revokedFile, 'utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(tr('unexpected format'));
      const { notBefore, ...ended } = data as Record<string, unknown>;
      for (const [sig, exp] of Object.entries(ended)) {
        // A damaged entry would bring that signed-out session back.
        if (!/^[A-Za-z0-9_-]{43}$/.test(sig) || !isTimestamp(exp)) throw new Error(tr('unexpected format'));
        if (exp > now) this.revoked.set(sig, exp);
      }
      // Checked after the sign-outs are loaded, so that a bad cut-off doesn't lose them.
      if (notBefore !== undefined) {
        // A cut-off later than now (damage, or the clock moved back) would lock everyone out.
        if (!isTimestamp(notBefore) || notBefore > now) throw new Error(tr('unexpected format'));
        if (now <= notBefore + SESSION_MS) this.notBefore = notBefore;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.notBefore = now;
      // A JSON error quotes the file, which holds parts of session tokens: it stays out of the log.
      const reason = err instanceof SyntaxError ? tr('invalid JSON') : errMsg(err);
      log.warn(tr('Remote access: the list of signed-out sessions is unreadable ({0}); whoever was signed in has to sign in again.', [reason]));
      // Saved right away, so the next start-up keeps this same cut-off.
      this.saveRevoked();
    }
  }

  private saveRevoked(): void {
    if (!this.revokedFile) return;
    // After SESSION_MS every token older than the cut-off has expired by itself.
    if (this.now() > this.notBefore + SESSION_MS) this.notBefore = 0;
    const data = { ...Object.fromEntries(this.revoked), ...(this.notBefore ? { notBefore: this.notBefore } : {}) };
    try {
      mkdirSync(dirname(this.revokedFile), { recursive: true });
      const tmp = `${this.revokedFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      renameSync(tmp, this.revokedFile);
    } catch (err) {
      // it stays valid in memory until the next restart
      log.warn(tr("Remote access: couldn't save the list of signed-out sessions ({0}); it only holds until the next restart.", [errMsg(err)]));
    }
  }
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** The 8 groups of an IPv6 address that net.isIPv6 accepts (with or without "::" and a dotted IPv4 tail). */
function ipv6Groups(ip: string): number[] {
  const halves = ip.split('::');
  const part = (text: string): number[] => {
    if (!text) return [];
    const out: number[] = [];
    for (const g of text.split(':')) {
      if (g.includes('.')) {
        const [a, b, c, d] = g.split('.').map(Number);
        out.push((a << 8) | b, (c << 8) | d);
      } else out.push(Number.parseInt(g, 16));
    }
    return out;
  };
  const head = part(halves[0]);
  const tail = part(halves[1] ?? '');
  return halves.length === 2 ? [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail] : head;
}

/** The groups written one way (RFC 5952): lower-case hex without leading zeros, the longest run of 2+ zero groups as "::". */
function formatIpv6(groups: readonly number[]): string {
  let best = -1;
  let bestLen = 1;
  for (let i = 0; i < 8; ) {
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen) {
      best = i;
      bestLen = j - i;
    }
    i = j === i ? i + 1 : j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (best < 0) return hex.join(':');
  return `${hex.slice(0, best).join(':')}::${hex.slice(best + bestLen).join(':')}`;
}

/**
 * An address in one normal form, or undefined if it isn't an IP address: no zone ("%eth0", IPv6 only), IPv4 written inside IPv6
 * (::ffff:1.2.3.4, how a server listening for both kinds sees an IPv4 client) as plain IPv4, and IPv6 written one way,
 * so that different spellings of one address compare equal.
 */
export function normalizeIp(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let a = raw.trim();
  const zone = a.indexOf('%');
  if (zone >= 0) {
    // Only IPv6 has zones, and only a plain interface name is one.
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(a.slice(zone + 1)) || !net.isIPv6(a.slice(0, zone))) return undefined;
    a = a.slice(0, zone);
  }
  if (net.isIPv4(a)) return a;
  if (!net.isIPv6(a)) return undefined;
  const g = ipv6Groups(a);
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    // An IPv4 address has no zone, however it is written.
    return zone >= 0 ? undefined : `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
  }
  return formatIpv6(g);
}

/** The brake's key for a normalized address: a whole IPv4 address; for IPv6 only the /64 (one home or server gets 2^64 addresses). */
export function sourceKey(ip: string): string {
  if (!net.isIPv6(ip)) return ip;
  return `${formatIpv6([...ipv6Groups(ip).slice(0, 4), 0, 0, 0, 0])}/64`;
}

/**
 * HABBLAUD_REMOTE_TRUST_PROXY: exact IP addresses, comma-separated. `invalid` holds what isn't one (warned about and
 * ignored), and also entries with a zone or link-local addresses (fe80::/10, 169.254.0.0/16): the same link-local
 * address can repeat on different networks, and the zone is dropped when matching.
 */
export function parseTrustProxy(raw: string | undefined): { ips: Set<string>; invalid: string[] } {
  const ips = new Set<string>();
  const invalid: string[] = [];
  for (const part of (raw ?? '').split(',')) {
    const p = part.trim();
    if (!p) continue;
    const ip = p.includes('%') ? undefined : normalizeIp(p);
    const linkLocal = !!ip && (net.isIPv6(ip) ? (ipv6Groups(ip)[0] & 0xffc0) === 0xfe80 : ip.startsWith('169.254.'));
    if (ip && !linkLocal) ips.add(ip);
    else invalid.push(p);
  }
  return { ips, invalid };
}

/** A header that may come more than once, as one comma-separated list. */
function headerList(raw: string | string[] | undefined): string[] {
  return (Array.isArray(raw) ? raw.join(',') : (raw ?? '')).split(',');
}

/**
 * Who is on the other side, as the brake's key: the direct sender, or, when it is a trusted proxy, the first address of
 * X-Forwarded-For that isn't a trusted proxy, read from the right. Each proxy adds the address it received from at the
 * right end and the visitor controls everything to the left, so junk further left is ignored. If that first non-proxy
 * entry is junk, or the header is empty or lists only proxies, the proxy's own address is used. From any other sender
 * the header is ignored: anyone can write it.
 */
export function clientSource(peer: string | undefined, xff: string | string[] | undefined, trusted: ReadonlySet<string>): string {
  const p = normalizeIp(peer);
  if (!p) return 'unknown';
  if (!trusted.has(p) || xff === undefined) return sourceKey(p);
  const hops = headerList(xff);
  for (let i = hops.length - 1; i >= 0; i--) {
    const ip = normalizeIp(hops[i]);
    if (!ip) return sourceKey(p);
    if (!trusted.has(ip)) return sourceKey(ip);
  }
  return sourceKey(p);
}

/** The request came straight from a trusted proxy that spoke HTTPS with the browser (the last X-Forwarded-Proto is the nearest proxy's). */
export function viaTrustedHttps(req: IncomingMessage, trusted: ReadonlySet<string>): boolean {
  const p = normalizeIp(req.socket.remoteAddress);
  if (!p || !trusted.has(p)) return false;
  return headerList(req.headers['x-forwarded-proto']).pop()?.trim().toLowerCase() === 'https';
}

const FREE_FAILURES = 5;
const MAX_WAIT_S = 300;
/** An address with no new attempt for this long is forgotten. */
const SOURCE_STALE_MS = 30 * 60_000;
const MAX_SOURCES = 1024;
/** Overall ceiling: wrong passwords from all addresses together, per fixed window. */
const GLOBAL_WINDOW_MS = 5 * 60_000;
const GLOBAL_MAX_FAILURES = 60;
/** Password checks (scrypt, memory-hungry on purpose) running at once, in total. */
const MAX_PARALLEL = 4;

interface SourceState {
  failures: number;
  blockedUntil: number;
  lastAt: number;
  busy: boolean;
  /** End of the overall window the running attempt was counted in (a correct password only gives it back there). */
  countedIn: number;
}

/**
 * Brake against trial and error, per sending address (see clientSource): after 5 failures in a row from one address,
 * each new attempt from it waits 2^(n-5) s (up to 5 min). One address's failures never slow down another address's
 * correct password. On top of that, an overall ceiling (60 wrong passwords per 5 minutes, all addresses together)
 * holds back guessing spread over many addresses, and at most 4 password checks run at once. One check at a time per
 * address (begin/end), counted as a failure from the start: parallel attempts do not get past the brake while scrypt
 * runs. The list of addresses is capped (MAX_SOURCES) and forgets quiet ones. In Docker (every client arrives from the
 * gateway's address) and behind a proxy that isn't trusted, all clients still share one brake.
 */
export class LoginThrottle {
  /** Insertion order = least to most recently used. */
  private readonly sources = new Map<string, SourceState>();
  private active = 0;
  private windowEnd = 0;
  private windowCount = 0;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxSources: number = MAX_SOURCES,
  ) {}

  /** How many addresses are remembered (at most maxSources). */
  get size(): number {
    return this.sources.size;
  }

  /** Seconds until `source` can try again (0 = it can; 1 while its own check runs or all 4 places are taken). */
  retryAfter(source: string): number {
    const t = this.now();
    const s = this.live(source, t);
    const globalWait = this.windowCount >= GLOBAL_MAX_FAILURES && t < this.windowEnd ? this.windowEnd - t : 0;
    const wait = Math.max(s ? s.blockedUntil - t : 0, globalWait);
    return Math.max(s?.busy || this.active >= MAX_PARALLEL ? 1 : 0, Math.ceil(wait / 1000));
  }

  /** Starts an attempt from `source` (already counted as a failure); false if its brake, the ceiling or the places don't allow it. */
  begin(source: string): boolean {
    if (this.retryAfter(source) > 0) return false;
    const t = this.now();
    const s = this.live(source, t) ?? this.add(t);
    this.sources.delete(source); // inserted again: now the most recent
    this.sources.set(source, s);
    s.busy = true;
    s.lastAt = t;
    s.failures++;
    if (s.failures >= FREE_FAILURES) s.blockedUntil = t + Math.min(MAX_WAIT_S, 2 ** (s.failures - FREE_FAILURES)) * 1000;
    this.active++;
    if (t >= this.windowEnd) {
      this.windowEnd = t + GLOBAL_WINDOW_MS;
      this.windowCount = 0;
    }
    this.windowCount++;
    s.countedIn = this.windowEnd;
    return true;
  }

  /** End of the attempt started in begin(): a correct password clears the address and gives its failure back to the ceiling; a wrong one keeps it. */
  end(source: string, ok: boolean): void {
    this.active = Math.max(0, this.active - 1);
    const s = this.sources.get(source);
    if (s) s.busy = false;
    if (!ok) return;
    this.sources.delete(source);
    if (s?.countedIn === this.windowEnd) this.windowCount = Math.max(0, this.windowCount - 1);
  }

  /** The address's state, or undefined (and forgotten) if it has been quiet for more than SOURCE_STALE_MS. */
  private live(source: string, t: number): SourceState | undefined {
    const s = this.sources.get(source);
    if (s && !s.busy && t - s.lastAt > SOURCE_STALE_MS) {
      this.sources.delete(source);
      return undefined;
    }
    return s;
  }

  /** A new state; with the list full, first drops the oldest address that is neither checking nor blocked (a block is what's worth keeping). */
  private add(t: number): SourceState {
    if (this.sources.size >= this.maxSources) {
      let victim: string | undefined;
      for (const [k, v] of this.sources) {
        if (v.busy) continue;
        victim ??= k;
        if (v.blockedUntil <= t) {
          victim = k;
          break;
        }
      }
      this.sources.delete(victim ?? this.sources.keys().next().value!);
    }
    return { failures: 0, blockedUntil: 0, lastAt: t, busy: false, countedIn: 0 };
  }
}

/** Requests that arrived through the remote port and passed the login. */
const remoteRequests = new WeakSet<IncomingMessage>();
/** Files the remote port serves without login: manifest and icons (the phone fetches them before login, without the
 *  cookie). Nothing from the API or from the office. */
const PUBLIC_STATIC = /^\/(manifest\.webmanifest|assets\/brand\/[\w.@-]+\.png)$/;

export function isRemoteRequest(req: IncomingMessage): boolean {
  return remoteRequests.has(req);
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(data);
}

function readBody(req: IncomingMessage, max = 8 * 1024): Promise<string> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= max) chunks.push(c);
    });
    req.on('end', () => (size > max ? fail(new Error(tr('body too large'))) : ok(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', fail);
  });
}

export const CA_PATH = '/remote/ca.crt';

/** Our own text (tr) inside the HTML: escapes what the HTML would interpret. */
function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function loginPage(opts: { caDownload: boolean }): string {
  const ca = opts.caDownload
    ? `<p class="ca">${esc(tr('First time on this phone?'))} <a href="${CA_PATH}" download="habblaud-ca.crt">${esc(tr('Install the Habblaud certificate'))}</a> ${esc(tr('to remove the security warning (check the fingerprint that npm run remote:setup showed).'))}</p>`
    : '';
  // Inside the <script>: JSON with "<" escaped, so that no text closes the tag.
  const js = (text: string) => JSON.stringify(text).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="${getLocale()}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${esc(tr('Habblaud · sign in'))}</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/assets/brand/apple-touch-icon.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Habblaud">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #14161f; color: #e8e6df;
         font: 16px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; padding: 16px; }
  form { width: 100%; max-width: 360px; background: #1e2130; border: 2px solid #3a3f58; border-radius: 10px; padding: 24px; }
  h1 { margin: 0 0 4px; font-size: 22px; color: #f4c95d; }
  p { margin: 0 0 20px; color: #9aa0b8; font-size: 13px; }
  p.ca { margin: 20px 0 0; }
  a { color: #f4c95d; }
  code { color: #e8e6df; }
  label { display: block; font-size: 13px; color: #9aa0b8; margin: 12px 0 6px; }
  input { width: 100%; padding: 12px; font: inherit; color: inherit; background: #14161f; border: 2px solid #3a3f58; border-radius: 6px; }
  input:focus { outline: none; border-color: #f4c95d; }
  button { width: 100%; margin-top: 20px; padding: 12px; font: inherit; font-weight: 700; color: #14161f; background: #f4c95d;
           border: 0; border-radius: 6px; cursor: pointer; }
  button:disabled { opacity: .6; cursor: wait; }
  #err { min-height: 20px; margin-top: 12px; color: #ff8a80; font-size: 13px; }
</style>
</head>
<body>
<form id="f" autocomplete="on">
  <h1>Habblaud</h1>
  <p>${esc(tr('Phone access. Sign in with the username and password you chose in npm run remote:setup.'))}</p>
  <label for="u">${esc(tr('Username'))}</label>
  <input id="u" name="username" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required>
  <label for="p">${esc(tr('Password'))}</label>
  <input id="p" name="password" type="password" autocomplete="current-password" required>
  <button id="b" type="submit">${esc(tr('Sign in'))}</button>
  <div id="err" role="alert"></div>
  ${ca}
</form>
<script>
  const f = document.getElementById('f'), b = document.getElementById('b'), err = document.getElementById('err');
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    b.disabled = true; err.textContent = '';
    try {
      const r = await fetch('/api/remote/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin', body: JSON.stringify({ user: f.username.value, password: f.password.value }) });
      if (r.ok) { location.replace('/'); return; }
      const body = await r.json().catch(() => ({}));
      err.textContent = body.error || ${js(tr("Couldn't sign in."))};
    } catch { err.textContent = ${js(tr('No connection to Habblaud.'))}; }
    b.disabled = false;
  });
</script>
</body>
</html>
`;
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(html);
}

function cookieHeader(value: string, maxAgeS: number, secure: boolean): string {
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeS}${secure ? '; Secure' : ''}`;
}

export interface RemoteGateDeps {
  config: Pick<RemoteConfig, 'user' | 'passwordHash'>;
  sessions: RemoteSessions;
  /** Cookie always with Secure (the port speaks HTTPS). A trusted proxy reporting X-Forwarded-Proto: https also adds it. */
  secure: boolean;
  /** Public CA file served at /remote/ca.crt (absent = no download). */
  caFile?: string;
  throttle?: LoginThrottle;
  /** Trusted reverse proxies (normalized exact addresses): only from them X-Forwarded-For (the brake's address) and
   *  X-Forwarded-Proto (Secure cookie) count. */
  trustProxy?: ReadonlySet<string>;
  /** Password check (injectable in the tests; default: scrypt). */
  verify?: (password: string, hash: PasswordHash) => Promise<boolean>;
}

/**
 * Filter of the remote port, after the guard (Host/Origin/JSON) and before the API: returns true when it has already
 * answered (login, logout, 401, redirect, CA) and false when the request is authenticated — and then marks it remote.
 */
export function createRemoteGate(deps: RemoteGateDeps): (req: IncomingMessage, res: ServerResponse, url: URL) => boolean {
  const throttle = deps.throttle ?? new LoginThrottle();
  const verify = deps.verify ?? verifyPassword;
  const trusted = deps.trustProxy ?? new Set<string>();
  // A proxy can add Secure, never remove it.
  const secureFor = (req: IncomingMessage) => deps.secure || viaTrustedHttps(req, trusted);
  const caAvailable = () => !!deps.caFile && existsSync(deps.caFile);
  return (req, res, url) => {
    const path = url.pathname;
    const method = req.method ?? 'GET';
    const authed = deps.sessions.verify(readCookie(req.headers.cookie, COOKIE));

    if (path === '/api/remote/login') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: tr('method not allowed') }, { Allow: 'POST' });
        return true;
      }
      // Read on arrival, before the body: the brake belongs to this sender.
      const source = clientSource(req.socket.remoteAddress, req.headers['x-forwarded-for'], trusted);
      const secure = secureFor(req);
      const tooMany = () => {
        const wait = Math.max(1, throttle.retryAfter(source));
        sendJson(res, 429, { error: tr('Too many attempts. Try again in {0} s.', [wait]) }, { 'Retry-After': String(wait) });
      };
      if (throttle.retryAfter(source) > 0) {
        req.resume();
        tooMany();
        return true;
      }
      // The attempt only starts (and takes a place) with the whole body in hand: a body that never ends does not lock
      // anyone else's login.
      let begun = false;
      let ok = false;
      readBody(req)
        .then(async (raw) => {
          if (!throttle.begin(source)) return tooMany();
          begun = true;
          let body: { user?: unknown; password?: unknown } = {};
          try {
            body = JSON.parse(raw) as typeof body;
          } catch {
            // invalid body: falls into the refusal below
          }
          const user = typeof body.user === 'string' ? body.user : '';
          const password = typeof body.password === 'string' ? body.password : '';
          // scrypt always runs (no shortcut that gives away whether it was the user or the password that was wrong).
          const okPassword = await verify(password, deps.config.passwordHash);
          const okUser = safeEqual(user.trim(), deps.config.user);
          if (!(okUser && okPassword)) return sendJson(res, 401, { error: tr('Incorrect username or password.') });
          ok = true;
          const { token, maxAgeS } = deps.sessions.issue();
          sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookieHeader(token, maxAgeS, secure) });
        })
        .catch(() => {
          if (!res.headersSent) sendJson(res, 400, { error: tr('invalid request') });
        })
        .finally(() => {
          if (begun) throttle.end(source, ok);
        });
      return true;
    }

    if (path === '/api/remote/logout') {
      req.resume();
      if (method !== 'POST') sendJson(res, 405, { error: tr('method not allowed') }, { Allow: 'POST' });
      else {
        deps.sessions.revoke(readCookie(req.headers.cookie, COOKIE));
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookieHeader('', 0, secureFor(req)) });
      }
      return true;
    }

    if (path === CA_PATH) {
      // Public on purpose: it is only the CA certificate (the key never leaves the computer).
      req.resume();
      if (!caAvailable()) sendJson(res, 404, { error: tr('no CA certificate') });
      else {
        const pem = readFileSync(deps.caFile!);
        res.writeHead(200, {
          'Content-Type': 'application/x-x509-ca-cert',
          'Content-Disposition': 'attachment; filename="habblaud-ca.crt"',
          'Content-Length': pem.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(pem);
      }
      return true;
    }

    if (path === '/login') {
      req.resume();
      if (authed) {
        res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' });
        res.end();
      } else sendHtml(res, loginPage({ caDownload: caAvailable() }));
      return true;
    }

    if (authed) {
      remoteRequests.add(req);
      return false;
    }
    // App icon and manifest (Home Screen): public, the phone fetches them before login (and without the cookie).
    if ((method === 'GET' || method === 'HEAD') && PUBLIC_STATIC.test(path)) {
      remoteRequests.add(req);
      return false;
    }

    req.resume();
    if (path === '/api' || path.startsWith('/api/')) {
      sendJson(res, 401, { error: tr('sign in: open Habblaud on this port in your browser and enter your username and password') });
    } else {
      res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
      res.end();
    }
    return true;
  };
}

export interface RemoteListener {
  /** What listens on the port (TCP with HTTPS + redirect, or plain HTTP). */
  server: net.Server;
  close(): void;
}

/**
 * Brings up the remote port. With HTTPS, a TCP server looks at the first byte of each connection: 0x16 (TLS
 * ClientHello) goes to HTTPS; anything else is HTTP typed without the "s" and gets a 308 to https://. The certificate
 * is reloaded on its own when the file changes (npm run remote:setup or the docker:up renewal), without dropping
 * whoever is connected.
 */
export function startRemoteListener(
  cfg: Pick<RemoteConfig, 'port' | 'host' | 'tls'>,
  onRequest: (req: IncomingMessage, res: ServerResponse) => void,
  log: { info(m: string): void; warn(m: string): void; error(m: string): void },
  allowedHosts: ReadonlySet<string> = new Set(),
): RemoteListener {
  if (!cfg.tls) {
    const plain = http.createServer(onRequest);
    plain.on('error', (err) => log.error(tr("Remote access: couldn't listen on port {0} ({1}).", [cfg.port, (err as Error).message])));
    plain.listen(cfg.port, cfg.host);
    return { server: plain, close: () => plain.close() };
  }
  const tls = cfg.tls;
  const read = () => ({ key: readFileSync(tls.keyFile), cert: readFileSync(tls.certFile) });
  const secure = https.createServer(read(), onRequest);
  secure.on('tlsClientError', () => {
    // A phone that does not trust the CA yet closes the handshake: normal until the certificate is installed.
  });
  const reload = () => {
    try {
      secure.setSecureContext(read());
      log.info(tr('   Remote access: certificate reloaded.'));
    } catch (err) {
      log.warn(tr('   Remote access: new certificate unreadable, keeping the previous one ({0}).', [(err as Error).message]));
    }
  };
  watchFile(tls.certFile, { interval: 15_000 }, (cur, prev) => {
    if (cur.mtimeMs !== prev.mtimeMs || cur.ino !== prev.ino) reload();
  });
  const redirect = http.createServer((req, res) => {
    const host = req.headers.host;
    req.resume();
    if (!host || !hostAllowed(host, allowedHosts)) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`${tr('Use https://')}\n`);
      return;
    }
    res.writeHead(308, { Location: `https://${host}${req.url ?? '/'}`, 'Cache-Control': 'no-store' });
    res.end();
  });
  const tcp = net.createServer((socket) => {
    // A connection that sends nothing does not stay hanging forever.
    socket.setTimeout(FIRST_BYTE_MS, () => socket.destroy());
    socket.once('data', (first: Buffer) => {
      socket.setTimeout(0);
      socket.pause();
      socket.unshift(first);
      (first[0] === 0x16 ? secure : redirect).emit('connection', socket);
      process.nextTick(() => socket.resume());
    });
    socket.on('error', () => socket.destroy());
  });
  tcp.on('error', (err) => log.error(tr("Remote access: couldn't listen on port {0} ({1}).", [cfg.port, (err as Error).message])));
  tcp.listen(cfg.port, cfg.host);
  return {
    server: tcp,
    close: () => {
      unwatchFile(tls.certFile);
      tcp.close();
      secure.close();
      redirect.close();
    },
  };
}
