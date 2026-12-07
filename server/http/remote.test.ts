import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountsService } from '../accounts/service';
import { log, setQuiet } from '../log';
import { NameStore } from '../model/names';
import { Office } from '../model/office';
import { tempDir } from '../test/fixtures';
import { createApiHandler, sendJson } from './app';
import { createRequestGuard, isLoopbackHost } from './guard';
import {
  clientSource,
  COOKIE,
  createRemoteGate,
  isRemoteRequest,
  loadSecret,
  LoginThrottle,
  normalizeIp,
  parseAllow,
  parseRemoteConfig,
  parseTrustProxy,
  readCookie,
  RemoteSessions,
  SESSION_MS,
  sourceKey,
  type RemoteFeature,
  type RemoteGateDeps,
} from './remote';
import { Hub } from './sse';
import { hashPassword, parsePasswordHash } from '../remote/password';
import { SpawnService } from '../spawn/spawn';

setQuiet(true);

const SECRET = Buffer.alloc(32, 7);
const PASSWORD = 'correct horse battery';
// logN 10: fast in the tests (the setup uses 15).
const HASH_TEXT = await hashPassword(PASSWORD, 10);
const CFG = { user: 'ana', passwordHash: parsePasswordHash(HASH_TEXT)!, passwordHashText: HASH_TEXT };
const CREDS = { user: 'ana', password: PASSWORD };
const TLS_FILES = (p: string) => p.endsWith('server.key') || p.endsWith('server.crt');

describe('parseRemoteConfig', () => {
  const base = { HABBLAUD_REMOTE_USER: 'ana', HABBLAUD_REMOTE_PASSWORD_HASH: HASH_TEXT };
  it('stays off without the variables', () => {
    expect(parseRemoteConfig({}, false)).toEqual({});
  });
  it('refuses a plain-text password and a missing or invalid hash', () => {
    expect(parseRemoteConfig({ HABBLAUD_REMOTE_USER: 'a', HABBLAUD_REMOTE_PASSWORD: '12345678' }, false).warning).toMatch(/plain-text/);
    expect(parseRemoteConfig({ HABBLAUD_REMOTE_USER: 'a' }, false).warning).toMatch(/remote:setup/);
    expect(parseRemoteConfig({ HABBLAUD_REMOTE_USER: 'a', HABBLAUD_REMOTE_PASSWORD_HASH: 'scrypt:1:2' }, false, TLS_FILES).warning).toMatch(/invalid/);
  });
  it('requires HTTPS: with no certificate it does not start, unless HABBLAUD_REMOTE_INSECURE_HTTP=1', () => {
    expect(parseRemoteConfig(base, false, () => false).warning).toMatch(/HTTPS is required/);
    const insecure = parseRemoteConfig({ ...base, HABBLAUD_REMOTE_INSECURE_HTTP: '1' }, false, () => false).config;
    expect(insecure?.tls).toBeUndefined();
  });
  it('turns on with defaults: port 4748, permissions only, certificate from the default folder', () => {
    const { config } = parseRemoteConfig({ ...base, HOME: '/h' }, false, TLS_FILES);
    expect(config).toMatchObject({ port: 4748, host: '0.0.0.0', user: 'ana' });
    expect(config?.tls?.certFile).toBe('/h/.habblaud/remote-tls/server/server.crt');
    expect([...config!.allow]).toEqual(['permissions']);
  });
  it('in Docker it ignores port and host (the container always listens on 0.0.0.0:4748) and reads the certificate from /remote-tls', () => {
    const env = { ...base, HABBLAUD_REMOTE_PORT: '9999', HABBLAUD_REMOTE_HOST: '10.0.0.1' };
    const docker = parseRemoteConfig(env, true, TLS_FILES).config;
    expect(docker).toMatchObject({ port: 4748, host: '0.0.0.0' });
    expect(docker?.tls?.dir).toBe('/remote-tls');
    expect(parseRemoteConfig(env, false, TLS_FILES).config).toMatchObject({ port: 9999, host: '10.0.0.1' });
  });
  it('HABBLAUD_REMOTE_TRUST_PROXY: only with the variable, normalized, with the entries that are not addresses reported', () => {
    const on = parseRemoteConfig({ ...base, HABBLAUD_REMOTE_TRUST_PROXY: '192.0.2.10, ::FFFF:192.0.2.11,proxy.example, ' }, false, TLS_FILES).config;
    expect([...on!.trustProxy]).toEqual(['192.0.2.10', '192.0.2.11']);
    expect(on!.trustProxyInvalid).toEqual(['proxy.example']);
    const off = parseRemoteConfig(base, false, TLS_FILES).config;
    expect(off!.trustProxy.size).toBe(0);
    expect(off!.trustProxyInvalid).toEqual([]);
  });
  it('in Docker it ignores HABBLAUD_REMOTE_TRUST_PROXY (every visitor arrives from the gateway, so trusting it would trust everyone)', () => {
    const docker = parseRemoteConfig({ ...base, HABBLAUD_REMOTE_TRUST_PROXY: '192.0.2.10,junk' }, true, TLS_FILES).config;
    expect(docker!.trustProxy.size).toBe(0);
    expect(docker!.trustProxyInvalid).toEqual([]);
  });
  it('HABBLAUD_REMOTE_ALLOW: list, ignores unknown names, "none" = view only', () => {
    expect([...parseAllow('messages, Terminal, bogus')]).toEqual(['messages', 'terminal']);
    expect([...parseAllow('none')]).toEqual([]);
    expect([...parseAllow('')]).toEqual(['permissions']);
  });
});

describe('RemoteSessions', () => {
  it('accepts its own token and refuses one that is tampered with, expired or from another password', () => {
    let now = 1_800_000_000_000;
    const sessions = new RemoteSessions(SECRET, CFG, () => now);
    const { token, maxAgeS } = sessions.issue();
    expect(maxAgeS).toBe(SESSION_MS / 1000);
    expect(sessions.verify(token)).toBe(true);
    expect(sessions.verify(token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A'))).toBe(false);
    expect(sessions.verify(token.replace(/^v1\.\d+/, `v1.${now + SESSION_MS * 2}`))).toBe(false);
    expect(new RemoteSessions(SECRET, { ...CFG, passwordHashText: 'other-hash' }, () => now).verify(token)).toBe(false);
    expect(sessions.verify(undefined)).toBe(false);
    expect(sessions.verify('junk')).toBe(false);
    now += SESSION_MS + 1;
    expect(sessions.verify(token)).toBe(false);
  });

  it('revoke ends only that token, and the list survives a restart', () => {
    const now = 1_800_000_000_000;
    const tmp = tempDir();
    const file = join(tmp.dir, 'data', 'remote-revoked.json');
    const sessions = new RemoteSessions(SECRET, CFG, () => now, file);
    const phone = sessions.issue().token;
    const other = new RemoteSessions(SECRET, CFG, () => now + 1).issue().token;
    sessions.revoke(phone);
    sessions.revoke('junk');
    expect(sessions.verify(phone)).toBe(false);
    expect(sessions.verify(other)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const restarted = new RemoteSessions(SECRET, CFG, () => now, file);
    expect(restarted.verify(phone)).toBe(false);
    expect(restarted.verify(other)).toBe(true);
    tmp.cleanup();
  });

  describe('list of ended tokens that is damaged or cannot be saved', () => {
    const start = 1_800_000_000_000;
    let tmp: ReturnType<typeof tempDir>;
    let file: string;
    let now: number;
    const open = () => new RemoteSessions(SECRET, CFG, () => now, file);
    const saved = () => JSON.parse(readFileSync(file, 'utf8')) as Record<string, number>;

    beforeEach(() => {
      tmp = tempDir();
      file = join(tmp.dir, 'data', 'remote-revoked.json');
      mkdirSync(dirname(file), { recursive: true });
      now = start;
    });
    afterEach(() => {
      vi.restoreAllMocks();
      tmp.cleanup();
    });

    it.each(['{ broken', '[]', '5', 'null', '"text"', '{"notBefore":"soon"}', '{"notBefore":-1}', '{"notBefore":1.5}'])('%s: earlier sessions stop working, new ones work', (content) => {
      const warn = vi.spyOn(log, 'warn');
      const earlier = open().issue().token;
      writeFileSync(file, content);
      now += 1000;
      const restarted = open();
      expect(restarted.verify(earlier)).toBe(false);
      // Same millisecond as the start-up.
      expect(restarted.verify(restarted.issue().token)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('is unreadable');
    });

    it.each([
      ['a string expiry', { ['a'.repeat(43)]: 'tomorrow' }],
      ['a negative expiry', { ['a'.repeat(43)]: -1 }],
      ['a fractional expiry', { ['a'.repeat(43)]: start + 0.5 }],
      ['a key that is not a signature', { short: start + SESSION_MS }],
    ])('an entry with %s counts as damaged', (_, content) => {
      const warn = vi.spyOn(log, 'warn');
      const earlier = open().issue().token;
      writeFileSync(file, JSON.stringify(content));
      now += 1000;
      const restarted = open();
      expect(restarted.verify(earlier)).toBe(false);
      expect(saved()).toEqual({ notBefore: now });
      expect(warn.mock.calls[0][0]).toContain('is unreadable');
    });

    it('an entry that already expired is dropped quietly', () => {
      const warn = vi.spyOn(log, 'warn');
      const earlier = open().issue().token;
      writeFileSync(file, JSON.stringify({ ['a'.repeat(43)]: start }));
      now += 1000;
      expect(open().verify(earlier)).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    });

    it.each([1e100, start + 60_000])('a cut-off in the future (%s) is replaced by one at the start-up', (notBefore) => {
      const earlier = open().issue().token;
      writeFileSync(file, JSON.stringify({ notBefore }));
      now += 1000;
      const restarted = open();
      expect(restarted.verify(earlier)).toBe(false);
      expect(saved()).toEqual({ notBefore: now });
      now += 1000;
      const fresh = restarted.issue().token;
      expect(restarted.verify(fresh)).toBe(true);
      now += 1000;
      expect(open().verify(fresh)).toBe(true);
    });

    it('a cut-off in the future keeps the saved sign-outs (clock moved backwards)', () => {
      const sessions = open();
      const ended = sessions.issue().token;
      sessions.revoke(ended);
      const entry = saved();
      writeFileSync(file, JSON.stringify({ notBefore: start + 60_000, ...entry }));
      now -= 1000; // the clock went back to before the sign-in, so the cut-off alone would let it through
      const restarted = open();
      expect(restarted.verify(ended)).toBe(false);
      expect(restarted.verify(restarted.issue().token)).toBe(true);
      expect(saved()).toEqual({ ...entry, notBefore: now });
    });

    it('a file that cannot be read also counts as damaged', () => {
      const warn = vi.spyOn(log, 'warn');
      const earlier = open().issue().token;
      mkdirSync(file); // reading a folder fails with an error other than "no such file"
      now += 1000;
      expect(open().verify(earlier)).toBe(false);
      expect(warn.mock.calls[0][0]).toContain('is unreadable');
    });

    it('the cut-off survives a restart and a sign-out, and is dropped after 30 days', () => {
      const earlier = open().issue().token;
      writeFileSync(file, '{ broken');
      now += 1000;
      const cutOff = now;
      const restarted = open();
      expect(saved()).toEqual({ notBefore: cutOff });
      now += 1000;
      const kept = restarted.issue().token;
      now += 1; // tokens issued in the same millisecond are identical
      const ended = restarted.issue().token;
      now += 1000;
      restarted.revoke(ended);
      expect(saved().notBefore).toBe(cutOff);
      now += 1000;
      const again = open();
      expect(again.verify(earlier)).toBe(false);
      expect(again.verify(ended)).toBe(false);
      expect(again.verify(kept)).toBe(true);
      now = cutOff + SESSION_MS + 1;
      const later = open();
      later.revoke(later.issue().token);
      expect(saved()).not.toHaveProperty('notBefore');
    });

    it('a missing file changes nothing, and an older file without the cut-off still loads', () => {
      const warn = vi.spyOn(log, 'warn');
      const first = open();
      const earlier = first.issue().token;
      const ended = new RemoteSessions(SECRET, CFG, () => now + 1).issue().token;
      now += 1000;
      expect(open().verify(earlier)).toBe(true);
      writeFileSync(file, JSON.stringify({ [ended.split('.')[2]]: now + SESSION_MS }));
      const restarted = open();
      expect(restarted.verify(earlier)).toBe(true);
      expect(restarted.verify(ended)).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    });

    it('a failed save is logged, and the sign-out still holds in memory', () => {
      const warn = vi.spyOn(log, 'warn');
      const sessions = open();
      const token = sessions.issue().token;
      mkdirSync(`${file}.tmp`); // the temporary file cannot be written
      sessions.revoke(token);
      expect(sessions.verify(token)).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain("couldn't save");
    });
  });

  it('loadSecret creates the secret with permission 600 and reuses it', () => {
    const tmp = tempDir();
    const file = join(tmp.dir, 'data', 'remote-secret');
    const a = loadSecret(file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).toBe(a.toString('hex'));
    expect(loadSecret(file).equals(a)).toBe(true);
    tmp.cleanup();
  });
});

describe('LoginThrottle', () => {
  const fail = (t: LoginThrottle, src: string) => {
    expect(t.begin(src)).toBe(true);
    t.end(src, false);
  };

  it('allows 4 failures from an address, then waits 1 s, 2 s... and resets on a correct one', () => {
    let now = 0;
    const t = new LoginThrottle(() => now);
    for (let i = 0; i < 4; i++) fail(t, 'a');
    expect(t.retryAfter('a')).toBe(0);
    fail(t, 'a');
    expect(t.retryAfter('a')).toBe(1);
    expect(t.begin('a')).toBe(false);
    now += 1000;
    fail(t, 'a');
    expect(t.retryAfter('a')).toBe(2);
    now += 2000;
    expect(t.begin('a')).toBe(true);
    t.end('a', true);
    expect(t.retryAfter('a')).toBe(0);
    expect(t.size).toBe(0);
  });

  it("one address's wrong passwords don't slow another, and one's correct password doesn't clear another's brake", () => {
    const t = new LoginThrottle(() => 0);
    for (let i = 0; i < 5; i++) fail(t, 'a');
    expect(t.retryAfter('a')).toBeGreaterThan(0);
    expect(t.retryAfter('b')).toBe(0);
    expect(t.begin('b')).toBe(true);
    t.end('b', true);
    expect(t.retryAfter('a')).toBeGreaterThan(0);
  });

  it('one check at a time per address, counted as a failure before checking the password, without blocking others', () => {
    let now = 0;
    const t = new LoginThrottle(() => now);
    for (let i = 0; i < 4; i++) {
      expect(t.begin('a')).toBe(true);
      expect(t.begin('a')).toBe(false);
      expect(t.retryAfter('a')).toBe(1);
      expect(t.begin('b')).toBe(true);
      t.end('b', true);
      t.end('a', false);
    }
    // 5th attempt: it already counts before the end, so the 6th waits even with the 5th still checking.
    expect(t.begin('a')).toBe(true);
    expect(t.retryAfter('a')).toBe(1);
    t.end('a', false);
    expect(t.begin('a')).toBe(false);
    now += 1000;
    expect(t.begin('a')).toBe(true);
    t.end('a', true);
    expect(t.retryAfter('a')).toBe(0);
  });

  it('at most 4 checks at once: a 5th address waits 1 s until a place frees up', () => {
    const t = new LoginThrottle(() => 0);
    for (const s of ['a', 'b', 'c', 'd']) expect(t.begin(s)).toBe(true);
    expect(t.begin('e')).toBe(false);
    expect(t.retryAfter('e')).toBe(1);
    t.end('a', false);
    expect(t.retryAfter('e')).toBe(0);
    expect(t.begin('e')).toBe(true);
  });

  it('overall ceiling: 60 wrong passwords from different addresses pause everyone until the 5 minutes end', () => {
    let now = 0;
    const t = new LoginThrottle(() => now);
    for (let i = 0; i < 60; i++) {
      now += 1000;
      fail(t, `o${i}`);
    }
    expect(t.begin('fresh')).toBe(false);
    // The window started at the first failure (t = 1 s) and ends 5 minutes later.
    expect(t.retryAfter('fresh')).toBe(300 - 60 + 1);
    now = 1000 + 300_000;
    expect(t.retryAfter('fresh')).toBe(0);
    expect(t.begin('fresh')).toBe(true);
    t.end('fresh', false);
  });

  it('a correct password takes its try off the overall count', () => {
    const t = new LoginThrottle(() => 0);
    for (let i = 0; i < 59; i++) fail(t, `o${i}`);
    expect(t.begin('owner')).toBe(true);
    t.end('owner', true);
    expect(t.begin('other')).toBe(true);
    t.end('other', false);
    expect(t.begin('next')).toBe(false);
  });

  it('a correct password that ends after the window turned over does not take a failure off the new window', () => {
    let now = 0;
    const t = new LoginThrottle(() => now);
    expect(t.begin('owner')).toBe(true);
    now += 300_000;
    for (let i = 0; i < 60; i++) fail(t, `o${i}`);
    t.end('owner', true);
    expect(t.begin('next')).toBe(false);
  });

  it('forgets an address quiet for more than 30 minutes', () => {
    let now = 0;
    const t = new LoginThrottle(() => now);
    for (let i = 0; i < 4; i++) fail(t, 'a');
    expect(t.size).toBe(1);
    now += 30 * 60_000;
    expect(t.size).toBe(1);
    now += 1;
    expect(t.retryAfter('a')).toBe(0);
    expect(t.size).toBe(0);
    // Its count started over: 4 more failures don't slow it down.
    for (let i = 0; i < 4; i++) fail(t, 'a');
    expect(t.retryAfter('a')).toBe(0);
  });

  it('the list never passes its cap and keeps blocked addresses longest', () => {
    let now = 0;
    const t = new LoginThrottle(() => now, 3);
    for (let i = 0; i < 5; i++) fail(t, 'blocked');
    for (let i = 1; i <= 10; i++) {
      now += 10;
      fail(t, `x${i}`);
      expect(t.size).toBeLessThanOrEqual(3);
    }
    expect(t.retryAfter('blocked')).toBeGreaterThan(0);
  });

  it('the default cap is 1024 addresses', () => {
    let now = 0;
    const u = new LoginThrottle(() => now);
    for (let i = 0; i < 1100; i++) {
      // Spread over time so the overall ceiling never kicks in.
      now += 300_001;
      fail(u, `s${i}`);
    }
    expect(u.size).toBe(1024);
  });
});

describe('normalizeIp and sourceKey', () => {
  const key = (raw: string) => sourceKey(normalizeIp(raw)!);

  it('IPv6 addresses in one /64 share a brake, however they are written', () => {
    const spellings = [
      '2001:db8:0:0:1::5',
      '2001:0db8::1:0:0:5',
      '2001:DB8:0000:0000:0001:0000:0000:0005',
      '2001:db8::',
      '2001:db8:0:0:ffff:ffff:ffff:ffff',
      '2001:db8::ffff:1.2.3.4',
      '2001:db8::1%eth0',
    ];
    for (const s of spellings) expect(key(s), s).toBe('2001:db8::/64');
    expect(key('2001:db8:0:1::5')).toBe('2001:db8:0:1::/64');
    expect(key('2001:db8:1::5')).not.toBe(key('2001:db8::5'));
  });

  it('writes one address one way', () => {
    expect(normalizeIp('2001:0DB8:0000:0000:0001:0000:0000:0005')).toBe('2001:db8::1:0:0:5');
    expect(normalizeIp('2001:db8:0:0:1::5')).toBe('2001:db8::1:0:0:5');
    expect(normalizeIp('0:0:0:0:0:0:0:1')).toBe('::1');
    expect(normalizeIp('2001:db8:1:0:0:1:0:0')).toBe('2001:db8:1::1:0:0');
    expect(normalizeIp('2001:db8:0:1:1:1:1:1')).toBe('2001:db8:0:1:1:1:1:1');
    expect(normalizeIp('fe80::1%eth0')).toBe('fe80::1');
    expect(normalizeIp(' 203.0.113.5 ')).toBe('203.0.113.5');
    // A zone belongs to IPv6 only, and an empty one is junk.
    expect(normalizeIp('192.0.2.1%x')).toBeUndefined();
    expect(normalizeIp('::ffff:192.0.2.1%x')).toBeUndefined();
    expect(normalizeIp('fe80::1%')).toBeUndefined();
    expect(normalizeIp('%eth0')).toBeUndefined();
    // The zone must be a plain interface name.
    expect(normalizeIp('fe80::1%en0.1_a-b')).toBe('fe80::1');
    expect(normalizeIp('fe80::1%e 0')).toBeUndefined();
    expect(normalizeIp('fe80::1%e/0')).toBeUndefined();
    expect(normalizeIp(`fe80::1%${'e'.repeat(64)}`)).toBe('fe80::1');
    expect(normalizeIp(`fe80::1%${'e'.repeat(65)}`)).toBeUndefined();
    expect(normalizeIp('not an address')).toBeUndefined();
    expect(normalizeIp('')).toBeUndefined();
    expect(normalizeIp(undefined)).toBeUndefined();
  });

  it('::ffff:1.2.3.4 (an IPv4 client of a server listening for both kinds) counts as 1.2.3.4', () => {
    expect(normalizeIp('::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(normalizeIp('::FFFF:0102:0304')).toBe('1.2.3.4');
    expect(normalizeIp('0:0:0:0:0:ffff:203.0.113.5')).toBe('203.0.113.5');
    expect(key('::ffff:1.2.3.4')).toBe(key('1.2.3.4'));
    expect(key('1.2.3.4')).toBe('1.2.3.4');
    expect(key('1.2.3.4')).not.toBe(key('1.2.3.5'));
  });
});

describe('clientSource and parseTrustProxy', () => {
  const trusted = new Set(['192.0.2.1', '192.0.2.2', '2001:db8:ff::1']);

  it('headers from a sender that is not a trusted proxy are ignored', () => {
    expect(clientSource('203.0.113.5', '198.51.100.7', new Set())).toBe('203.0.113.5');
    expect(clientSource('203.0.113.5', '198.51.100.7', trusted)).toBe('203.0.113.5');
  });

  it('through a trusted proxy: the first address from the right that is not a trusted proxy', () => {
    // A forged address on the left is ignored.
    expect(clientSource('192.0.2.1', '203.0.113.66, 198.51.100.7', trusted)).toBe('198.51.100.7');
    // Junk on the left is ignored too.
    expect(clientSource('192.0.2.1', 'junk, 198.51.100.7', trusted)).toBe('198.51.100.7');
    // Trailing trusted proxies are skipped.
    expect(clientSource('192.0.2.1', '198.51.100.7, 192.0.2.2', trusted)).toBe('198.51.100.7');
    expect(clientSource('192.0.2.1', ['203.0.113.66', '198.51.100.7'], trusted)).toBe('198.51.100.7');
  });

  it('missing or empty header, junk as the first non-proxy entry, or only proxies: the proxy\'s own address', () => {
    expect(clientSource('192.0.2.1', undefined, trusted)).toBe('192.0.2.1');
    expect(clientSource('192.0.2.1', '', trusted)).toBe('192.0.2.1');
    expect(clientSource('192.0.2.1', 'unknown', trusted)).toBe('192.0.2.1');
    expect(clientSource('192.0.2.1', '198.51.100.7, junk', trusted)).toBe('192.0.2.1');
    expect(clientSource('192.0.2.1', '192.0.2.2', trusted)).toBe('192.0.2.1');
    // An IPv4 address with a zone, or an empty zone, is junk.
    expect(clientSource('192.0.2.1', '198.51.100.7, 192.0.2.1%x', trusted)).toBe('192.0.2.1');
    expect(clientSource('192.0.2.1', '198.51.100.7, 2001:db8::1%, 192.0.2.2', trusted)).toBe('192.0.2.1');
    // So is an IPv6 address whose zone isn't a plain interface name.
    expect(clientSource('192.0.2.1', '198.51.100.7, 2001:db8::1%e 0', trusted)).toBe('192.0.2.1');
    expect(clientSource('192.0.2.1', '198.51.100.7, 2001:db8::1%e/0', trusted)).toBe('192.0.2.1');
    expect(clientSource(undefined, '198.51.100.7', trusted)).toBe('unknown');
  });

  it('compares every address in one normal form, and keys IPv6 visitors by /64', () => {
    expect(clientSource('::ffff:192.0.2.1', '::ffff:198.51.100.7, ::FFFF:192.0.2.2', trusted)).toBe('198.51.100.7');
    expect(clientSource('2001:0DB8:00FF:0:0:0:0:0001', '2001:db8:aa:bb::1, 2001:db8:ff:0::1', trusted)).toBe('2001:db8:aa:bb::/64');
    expect(clientSource('2001:db8:aa:bb::1234', undefined, new Set())).toBe('2001:db8:aa:bb::/64');
  });

  it('parseTrustProxy keeps addresses (normalized), lists the rest, and an empty value gives nothing', () => {
    const r = parseTrustProxy('192.0.2.1, ::ffff:192.0.2.2, 2001:0DB8::0001, 192.0.2.0/24, ');
    expect([...r.ips].sort()).toEqual(['192.0.2.1', '192.0.2.2', '2001:db8::1']);
    expect(r.invalid).toEqual(['192.0.2.0/24']);
    expect(parseTrustProxy(undefined)).toEqual({ ips: new Set(), invalid: [] });
  });

  it('parseTrustProxy reports IPv4 link-local addresses (169.254.0.0/16) as invalid, however written', () => {
    const r = parseTrustProxy('169.254.1.1, ::ffff:169.254.1.1, ::FFFF:a9fe:0202, 169.253.1.1, 169.255.1.1');
    expect(r.invalid).toEqual(['169.254.1.1', '::ffff:169.254.1.1', '::FFFF:a9fe:0202']);
    expect([...r.ips]).toEqual(['169.253.1.1', '169.255.1.1']);
  });

  it('parseTrustProxy reports entries with a zone (also an IPv4 one or an empty one) and link-local IPv6 as invalid', () => {
    const r = parseTrustProxy('192.0.2.1%x, fe80::1%, 2001:db8::1%eth0, fe80::1, FEBF::2, fec0::1, 192.0.2.3');
    expect(r.invalid).toEqual(['192.0.2.1%x', 'fe80::1%', '2001:db8::1%eth0', 'fe80::1', 'FEBF::2']);
    expect([...r.ips]).toEqual(['fec0::1', '192.0.2.3']);
  });
});

describe('readCookie', () => {
  it('finds the cookie by name', () => {
    expect(readCookie('a=1; habblaud_remote=v1.x.y; b=2', COOKIE)).toBe('v1.x.y');
    expect(readCookie(undefined, COOKIE)).toBeUndefined();
  });
});

interface Harness {
  hub: Hub;
  remoteBase: string;
  localBase: string;
  permissionCalls: string[];
  ptyCalls: string[];
  worldCalls: string[];
  spawn: SpawnService;
  close: () => Promise<void>;
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/** A local port (without login) and a remote one (with login), over the SAME API, as in server/index.ts. */
async function start(
  allow: RemoteFeature[] = ['permissions'],
  opts: { trustProxy?: string[]; throttle?: LoginThrottle; verify?: RemoteGateDeps['verify'] } = {},
): Promise<Harness> {
  const tmp = tempDir();
  const dir = join(tmp.dir, '.claude');
  mkdirSync(join(dir, 'sessions'), { recursive: true });
  const accounts = new AccountsService({ dirs: [dir], home: tmp.dir, env: {}, onChange: () => {} });
  const office = new Office({
    names: new NameStore(null),
    version: '9.9.9',
    startedAt: Date.now(),
    accounts: (s) => accounts.list(s),
    sources: () => [],
    accountName: () => undefined,
  });
  const allowSet = new Set(allow);
  // Same rule as server/index.ts.
  const hub = new Hub(office, {
    throttleMs: 10,
    canAnswer: (req) => (isRemoteRequest(req) ? allowSet.has('permissions') : isLoopbackHost(req.headers.host)),
  });
  hub.start();
  const permissionCalls: string[] = [];
  const ptyCalls: string[] = [];
  const worldCalls: string[] = [];
  const spawn = new SpawnService();
  const api = createApiHandler({
    office,
    hub,
    accounts,
    sources: () => [],
    version: '9.9.9',
    inDocker: true,
    terminal: true,
    spawn,
    permissions: (req, res, path) => {
      req.resume();
      permissionCalls.push(`${isRemoteRequest(req) ? 'remote' : 'local'} ${req.method} ${path}`);
      sendJson(res, 200, { ok: true });
    },
    messages: (req, res) => {
      req.resume();
      sendJson(res, 200, { ok: true });
    },
    pty: (req, res, path) => {
      req.resume();
      ptyCalls.push(`${req.method} ${path}`);
      sendJson(res, 200, { ok: true });
    },
    renameRoom: () => 'room',
    remote: { is: isRemoteRequest, allows: (f) => allowSet.has(f) },
    world: (req, res, url) => {
      req.resume();
      worldCalls.push(`${req.method} ${url.pathname}`);
      sendJson(res, 200, { ok: true });
    },
  });
  const guard = createRequestGuard();
  const gate = createRemoteGate({
    config: CFG,
    sessions: new RemoteSessions(SECRET, CFG),
    secure: false,
    trustProxy: new Set(opts.trustProxy ?? []),
    throttle: opts.throttle,
    verify: opts.verify,
  });
  const page = (_req: http.IncomingMessage, res: http.ServerResponse) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><title>Habblaud</title>');
  };
  const local = http.createServer((req, res) => {
    if (guard(req, res)) return;
    const url = new URL(req.url ?? '/', 'http://x');
    if (!api(req, res, url)) page(req, res);
  });
  const remote = http.createServer((req, res) => {
    if (guard(req, res)) return;
    const url = new URL(req.url ?? '/', 'http://x');
    if (gate(req, res, url)) return;
    if (!api(req, res, url)) page(req, res);
  });
  await new Promise<void>((ok) => local.listen(0, '127.0.0.1', ok));
  await new Promise<void>((ok) => remote.listen(0, '127.0.0.1', ok));
  const close = async () => {
    hub.stop();
    await new Promise<void>((ok) => local.close(() => ok()));
    await new Promise<void>((ok) => remote.close(() => ok()));
    tmp.cleanup();
  };
  closers.push(close);
  return {
    hub,
    localBase: `http://127.0.0.1:${(local.address() as AddressInfo).port}`,
    remoteBase: `http://127.0.0.1:${(remote.address() as AddressInfo).port}`,
    permissionCalls,
    ptyCalls,
    worldCalls,
    spawn,
    close,
  };
}

/** Raw request (Node's fetch does not let you change the Host). */
function request(
  base: string,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const url = new URL(path, base);
  const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  return new Promise((ok, fail) => {
    const req = http.request(
      url,
      {
        method: opts.method ?? 'GET',
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...opts.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => ok({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', fail);
    req.end(body);
  });
}

async function login(base: string): Promise<string> {
  const r = await request(base, '/api/remote/login', { method: 'POST', body: CREDS });
  expect(r.status).toBe(200);
  const setCookie = r.headers['set-cookie']?.[0] ?? '';
  expect(setCookie).toMatch(/HttpOnly/);
  expect(setCookie).toMatch(/SameSite=Strict/);
  return setCookie.split(';')[0];
}

describe('remote port', () => {
  it('logged in: interactive terminal, hook and plugin routes and the helper never get through, not even with a local Host', async () => {
    const s = await start(['permissions', 'messages', 'terminal', 'spawn']);
    const cookie = await login(s.remoteBase);
    const headers = { Cookie: cookie, Host: 'localhost' };
    const blocked: Array<[string, string]> = [
      ['GET', '/api/pty'],
      ['POST', '/api/pty/x/input'],
      ['POST', '/api/agents/a1/stop'],
      ['POST', '/api/agents/a1/takeover'],
      ['POST', '/api/permissions'],
      ['GET', '/api/permissions/p1/wait'],
      ['POST', '/api/mod/inbox'],
      ['POST', '/api/mod/inbox/ack'],
      ['POST', '/api/codex/bridge/poll'],
      ['POST', '/api/codex/events'],
      ['POST', '/api/host/files/poll'],
      ['POST', '/api/host/spawn/poll'],
    ];
    for (const [method, path] of blocked) {
      const r = await request(s.remoteBase, path, { method, headers, ...(method === 'POST' ? { body: {} } : {}) });
      expect(r.status, `${method} ${path}`).toBe(403);
    }
    expect(s.permissionCalls).toEqual([]);
    expect(s.ptyCalls).toEqual([]);
    // What the phone uses keeps passing: the detail and the decision of the request.
    expect((await request(s.remoteBase, '/api/permissions/p1', { headers })).status).toBe(200);
    expect((await request(s.remoteBase, '/api/permissions/p1/decision', { method: 'POST', body: { behavior: 'allow' }, headers })).status).toBe(200);
    expect(JSON.parse((await request(s.remoteBase, '/api/health', { headers })).body).pty).toBe(false);
    // Demo mode applies to everyone: the phone neither turns it on nor off.
    expect((await request(s.remoteBase, '/api/demo', { method: 'POST', body: { enabled: true }, headers })).status).toBe(403);
    // On the local port, the hook and the interactive terminal go on as before.
    expect((await request(s.localBase, '/api/permissions', { method: 'POST', body: {} })).status).toBe(200);
    expect((await request(s.localBase, '/api/pty')).status).toBe(200);
  });

  it('Habblaud World: no route through the phone port, not even logged in with everything allowed and Host imitating localhost', async () => {
    const s = await start(['permissions', 'messages', 'terminal', 'spawn']);
    const cookie = await login(s.remoteBase);
    const headers = { Cookie: cookie, Host: 'localhost' };
    const routes: Array<[string, string]> = [
      ['GET', '/api/world/status'],
      ['POST', '/api/world/register'],
      ['POST', '/api/world/verify'],
      ['POST', '/api/world/login'],
      ['POST', '/api/world/logout'],
      ['POST', '/api/world/resend'],
      ['POST', '/api/world/password/forgot'],
      ['POST', '/api/world/password/reset'],
      ['PUT', '/api/world/character'],
      ['PUT', '/api/world/visibility'],
      ['GET', '/api/world/devices'],
      ['POST', '/api/world/devices/d1/revoke'],
      ['PUT', '/api/world/theme'],
      ['POST', '/api/world/pause'],
      ['POST', '/api/world/resume'],
      ['GET', '/api/world/last-uplink'],
      ['POST', '/api/world/leave'],
      ['POST', '/api/world/join'],
      ['GET', '/api/world/stream'],
      ['POST', '/api/world/cmd'],
      ['POST', '/api/world/delete-account'],
      ['POST', '/api/world/delete-account/confirm'],
      ['GET', '/api/world/export'],
      ['POST', '/api/world/summary/seen'],
      ['POST', '/api/world/unblock'],
    ];
    for (const [method, path] of routes) {
      const r = await request(s.remoteBase, path, { method, headers, ...(method === 'GET' ? {} : { body: {} }) });
      expect(r.status, `${method} ${path}`).toBe(403);
      expect(JSON.parse(r.body).error.code).toBe('local_only');
    }
    expect(s.worldCalls).toEqual([]);
    expect(JSON.parse((await request(s.remoteBase, '/api/access', { headers })).body).world).toBe(false);
    // On the local port, with local Host, the routes reach Habblaud World.
    expect((await request(s.localBase, '/api/world/status')).status).toBe(200);
    expect((await request(s.localBase, '/api/world/status', { headers: { Host: '192.168.0.10:4747' } })).status).toBe(403);
    expect(s.worldCalls).toEqual(['GET /api/world/status']);
    expect(JSON.parse((await request(s.localBase, '/api/access')).body).world).toBe(true);
  });

  it('new agent: only with spawn allowed on the phone; the host helper never through the remote port', async () => {
    const s = await start(['permissions']);
    const cookie = await login(s.remoteBase);
    const body = { folder: '/Users/you/project', prompt: 'hi' };
    expect((await request(s.remoteBase, '/api/spawn', { method: 'POST', body, headers: { Cookie: cookie } })).status).toBe(403);
    expect(JSON.parse((await request(s.remoteBase, '/api/access', { headers: { Cookie: cookie } })).body).spawn).toBe(false);

    const t = await start(['permissions', 'spawn']);
    const c2 = await login(t.remoteBase);
    expect(JSON.parse((await request(t.remoteBase, '/api/access', { headers: { Cookie: c2 } })).body).spawn).toBe(true);
    // Without the host helper running: 409 with the reason.
    const off = await request(t.remoteBase, '/api/spawn', { method: 'POST', body, headers: { Cookie: c2 } });
    expect(off.status).toBe(409);
    expect(off.body).toMatch(/codex:bridge/);
    expect((await request(t.remoteBase, '/api/host/spawn/poll', { method: 'POST', body: {}, headers: { Cookie: c2 } })).status).toBe(403);
    // The helper (local port) passes: the phone asks, the helper fetches, opens and confirms.
    expect(JSON.parse((await request(t.localBase, '/api/host/spawn/poll', { method: 'POST', body: {} })).body)).toEqual({ spawns: [] });
    const made = await request(t.remoteBase, '/api/spawn', { method: 'POST', body, headers: { Cookie: c2 } });
    expect(made.status).toBe(201);
    const { id } = JSON.parse(made.body);
    expect(JSON.parse((await request(t.localBase, '/api/host/spawn/poll', { method: 'POST', body: {} })).body).spawns).toEqual([{ id, ...body, files: [] }]);
    expect((await request(t.localBase, '/api/host/spawn/ack', { method: 'POST', body: { results: [{ id, ok: true }] } })).status).toBe(200);
    expect(JSON.parse((await request(t.remoteBase, `/api/spawn/${id}`, { headers: { Cookie: c2 } })).body).status).toBe('opened');
    expect((await request(t.localBase, '/api/spawn', { method: 'POST', body: { folder: 'relative', prompt: '' } })).status).toBe(400);
  });

  it('a login with a half-sent body does not block the login of anyone else', async () => {
    const s = await start();
    const hanging = http.request(new URL('/api/remote/login', s.remoteBase), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': '200' },
    });
    hanging.on('error', () => {});
    hanging.write('{"user":"ana","pass');
    await new Promise((r) => setTimeout(r, 50));
    await login(s.remoteBase);
    hanging.destroy();
  });

  it('Sign out: deletes the cookie and the same token stops working (even if kept in a copy)', async () => {
    const s = await start();
    const cookie = await login(s.remoteBase);
    expect((await request(s.remoteBase, '/api/access', { headers: { Cookie: cookie } })).status).toBe(200);
    expect((await request(s.remoteBase, '/api/remote/logout', { headers: { Cookie: cookie } })).status).toBe(405);
    const out = await request(s.remoteBase, '/api/remote/logout', { method: 'POST', body: {}, headers: { Cookie: cookie } });
    expect(out.status).toBe(200);
    expect(out.headers['set-cookie']?.[0]).toMatch(/Max-Age=0/);
    expect((await request(s.remoteBase, '/api/access', { headers: { Cookie: cookie } })).status).toBe(401);
    expect((await request(s.remoteBase, '/', { headers: { Cookie: cookie } })).headers.location).toBe('/login');
  });

  it('no login: the page becomes /login and the API answers 401', async () => {
    const h = await start();
    const page = await request(h.remoteBase, '/');
    expect(page.status).toBe(302);
    expect(page.headers.location).toBe('/login');
    const loginPage = await request(h.remoteBase, '/login');
    expect(loginPage.status).toBe(200);
    expect(loginPage.body).toContain('/api/remote/login');
    expect(loginPage.headers['x-frame-options']).toBe('DENY');
    expect((await request(h.remoteBase, '/api/snapshot')).status).toBe(401);
    expect((await request(h.remoteBase, '/api/stream')).status).toBe(401);
    const decision = await request(h.remoteBase, '/api/permissions/p1/decision', { method: 'POST', body: { behavior: 'allow' } });
    expect(decision.status).toBe(401);
    expect(h.permissionCalls).toEqual([]);
  });

  it('no login: only manifest and icons get through (the rest becomes /login)', async () => {
    const h = await start();
    for (const path of ['/manifest.webmanifest', '/assets/brand/icon-192.png']) {
      expect((await request(h.remoteBase, path)).status, path).not.toBe(302);
    }
    for (const path of ['/sw.js', '/manifest.webmanifest.map', '/assets/brand/../index.html', '/assets/app.js']) {
      expect((await request(h.remoteBase, path)).status, path).toBe(302);
    }
  });

  it('wrong password: 401 with no cookie; right one: session cookie and access to the API', async () => {
    const h = await start();
    const wrong = await request(h.remoteBase, '/api/remote/login', { method: 'POST', body: { user: 'ana', password: 'nope nope' } });
    expect(wrong.status).toBe(401);
    expect(wrong.headers['set-cookie']).toBeUndefined();
    const cookie = await login(h.remoteBase);
    expect((await request(h.remoteBase, '/api/snapshot', { headers: { Cookie: cookie } })).status).toBe(200);
    const page = await request(h.remoteBase, '/', { headers: { Cookie: cookie } });
    expect(page.status).toBe(200);
    expect((await request(h.remoteBase, '/login', { headers: { Cookie: cookie } })).headers.location).toBe('/');
  });

  it('logged in: approves permissions (the default) and the health says what applies on this port', async () => {
    const h = await start();
    const cookie = await login(h.remoteBase);
    const health = JSON.parse((await request(h.remoteBase, '/api/health', { headers: { Cookie: cookie } })).body);
    expect(health).toMatchObject({ remote: true, permissions: true, messages: false, terminal: false });
    const decision = await request(h.remoteBase, '/api/permissions/p1/decision', {
      method: 'POST',
      headers: { Cookie: cookie },
      body: { behavior: 'allow' },
    });
    expect(decision.status).toBe(200);
    expect(h.permissionCalls).toEqual(['remote POST /api/permissions/p1/decision']);
  });

  it('logged in with Host imitating localhost: still without what was not allowed', async () => {
    const h = await start();
    const cookie = await login(h.remoteBase);
    const headers = { Cookie: cookie, Host: 'localhost' };
    for (const [path, body] of [
      ['/api/messages', { agentId: 'x', text: 'hi' }],
      ['/api/rooms/rename', { id: 'r', name: 'n' }],
    ] as const) {
      const r = await request(h.remoteBase, path, { method: 'POST', headers, body });
      expect(r.status, path).toBe(403);
      expect(JSON.parse(r.body).error).toMatch(/HABBLAUD_REMOTE_ALLOW/);
    }
    expect((await request(h.remoteBase, '/api/agents/x/terminal', { headers })).status).toBe(403);
    expect((await request(h.remoteBase, '/api/sessions/recent', { headers })).status).toBe(403);
  });

  it('HABBLAUD_REMOTE_ALLOW=messages allows messages and "none" takes away even the permissions', async () => {
    const withMessages = await start(['messages']);
    const c1 = await login(withMessages.remoteBase);
    expect((await request(withMessages.remoteBase, '/api/messages', { method: 'POST', headers: { Cookie: c1 }, body: {} })).status).toBe(200);
    expect((await request(withMessages.remoteBase, '/api/permissions/p1/decision', { method: 'POST', headers: { Cookie: c1 }, body: {} })).status).toBe(403);
    const viewOnly = await start([]);
    const c2 = await login(viewOnly.remoteBase);
    expect((await request(viewOnly.remoteBase, '/api/permissions/p1/decision', { method: 'POST', headers: { Cookie: c2 }, body: {} })).status).toBe(403);
    expect((await request(viewOnly.remoteBase, '/api/snapshot', { headers: { Cookie: c2 } })).status).toBe(200);
  });

  it('a login from another origin is blocked by the guard (CSRF)', async () => {
    const h = await start();
    const r = await request(h.remoteBase, '/api/remote/login', { method: 'POST', headers: { Origin: 'http://evil.example' }, body: CREDS });
    expect(r.status).toBe(403);
  });
});

describe('local port (unchanged)', () => {
  it('with no login, the local Host lock applies as before', async () => {
    const h = await start();
    const ok = await request(h.localBase, '/api/permissions/p1/decision', { method: 'POST', body: { behavior: 'allow' } });
    expect(ok.status).toBe(200);
    const lanHost = await request(h.localBase, '/api/permissions/p1/decision', {
      method: 'POST',
      headers: { Host: '192.168.1.5:4747' },
      body: { behavior: 'allow' },
    });
    expect(lanHost.status).toBe(403);
    expect(JSON.parse(lanHost.body).error).toMatch(/computer running Habblaud/);
    expect(h.permissionCalls).toEqual(['local POST /api/permissions/p1/decision']);
    const health = JSON.parse((await request(h.localBase, '/api/health')).body);
    expect(health).toMatchObject({ remote: false, permissions: true, messages: true });
  });
});

/** Opens the stream (SSE) and waits for the first chunk; returns how to close it. */
function openStream(base: string, headers: Record<string, string>): Promise<{ status: number; close: () => void }> {
  return new Promise((ok, fail) => {
    const req = http.request(new URL('/api/stream', base), { headers }, (res) => {
      res.once('data', () => ok({ status: res.statusCode ?? 0, close: () => req.destroy() }));
      if (res.statusCode !== 200) ok({ status: res.statusCode ?? 0, close: () => req.destroy() });
    });
    req.on('error', fail);
    req.end();
  });
}

describe('who can answer (the hook only waits if there is a page that answers)', () => {
  it('a logged-in phone with permissions counts as a page that answers', async () => {
    const h = await start(['permissions']);
    const cookie = await login(h.remoteBase);
    expect(h.hub.localSize).toBe(0);
    const s = await openStream(h.remoteBase, { Cookie: cookie });
    expect(s.status).toBe(200);
    expect(h.hub.localSize).toBe(1);
    s.close();
  });

  it('a view-only phone does not count, not even imitating the local Host', async () => {
    const h = await start([]);
    const cookie = await login(h.remoteBase);
    const s = await openStream(h.remoteBase, { Cookie: cookie, Host: 'localhost' });
    expect(s.status).toBe(200);
    expect(h.hub.localSize).toBe(0);
    s.close();
  });
});

describe('GET /api/access (what the page can do)', () => {
  it('remote port: only what is allowed; local port: everything with the local Host; network Host on the local one: nothing', async () => {
    const h = await start(['permissions']);
    const cookie = await login(h.remoteBase);
    expect(JSON.parse((await request(h.remoteBase, '/api/access', { headers: { Cookie: cookie, Host: 'localhost' } })).body)).toEqual({
      remote: true,
      local: false,
      permissions: true,
      messages: false,
      terminal: false,
      spawn: false,
      world: false,
    });
    expect(JSON.parse((await request(h.localBase, '/api/access')).body)).toEqual({ remote: false, local: true, permissions: true, messages: true, terminal: false, spawn: true, world: true });
    expect(JSON.parse((await request(h.localBase, '/api/access', { headers: { Host: '192.168.1.5:4747' } })).body)).toMatchObject({
      local: false,
      permissions: false,
      messages: false,
      spawn: false,
      world: false,
    });
    expect((await request(h.remoteBase, '/api/access')).status).toBe(401);
  });
});

describe('Secure cookie and CA download', () => {
  it('with HTTPS the cookie carries Secure; /remote/ca.crt is public and only exists with the CA', async () => {
    const tmp = tempDir();
    const caFile = join(tmp.dir, 'ca.crt');
    const gate = createRemoteGate({ config: CFG, sessions: new RemoteSessions(SECRET, CFG), secure: true, caFile, trustProxy: new Set(['127.0.0.1']) });
    const server = http.createServer((req, res) => {
      if (!gate(req, res, new URL(req.url ?? '/', 'http://x'))) {
        res.writeHead(204);
        res.end();
      }
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    closers.push(async () => {
      await new Promise<void>((ok) => server.close(() => ok()));
      tmp.cleanup();
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const r = await request(base, '/api/remote/login', { method: 'POST', body: CREDS });
    expect(r.headers['set-cookie']?.[0]).toMatch(/; Secure$/);
    // A trusted proxy can add Secure, never take it away.
    const http1 = { 'X-Forwarded-Proto': 'http' };
    const viaProxy = await request(base, '/api/remote/login', { method: 'POST', body: CREDS, headers: http1 });
    expect(viaProxy.headers['set-cookie']?.[0]).toMatch(/; Secure$/);
    const out = await request(base, '/api/remote/logout', { method: 'POST', body: {}, headers: http1 });
    expect(out.headers['set-cookie']?.[0]).toMatch(/Max-Age=0; Secure$/);
    expect((await request(base, '/remote/ca.crt')).status).toBe(404);
    expect((await request(base, '/login')).body).not.toContain('/remote/ca.crt');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(caFile, '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----\n');
    const ca = await request(base, '/remote/ca.crt');
    expect(ca.status).toBe(200);
    expect(ca.headers['content-type']).toBe('application/x-x509-ca-cert');
    expect((await request(base, '/login')).body).toContain('/remote/ca.crt');
  });
});

describe('per-address brake on the remote port (HTTP)', () => {
  const WRONG = { user: 'ana', password: 'wrong' };
  const tryLogin = (base: string, headers: Record<string, string>, body: unknown = WRONG) =>
    request(base, '/api/remote/login', { method: 'POST', headers, body });
  const from = (ip: string) => ({ 'X-Forwarded-For': ip });

  /** A password check that waits until released, to hold checks open. */
  function heldVerify() {
    const waiting: Array<() => void> = [];
    const verify: RemoteGateDeps['verify'] = (password) =>
      new Promise((ok) => waiting.push(() => ok(password === PASSWORD)));
    const until = async (n: number) => {
      for (let i = 0; i < 200 && waiting.length < n; i++) await new Promise((r) => setTimeout(r, 5));
      expect(waiting.length).toBe(n);
    };
    const releaseAll = () => {
      while (waiting.length) waiting.shift()!();
    };
    return { verify, until, releaseAll };
  }

  it("behind a trusted proxy, an attacker's wrong passwords don't lock the owner out", async () => {
    const s = await start([], { trustProxy: ['127.0.0.1'], throttle: new LoginThrottle(() => 0) });
    for (let i = 0; i < 5; i++) expect((await tryLogin(s.remoteBase, from('203.0.113.9'))).status).toBe(401);
    const blocked = await tryLogin(s.remoteBase, from('203.0.113.9'));
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    // A forged address on the left doesn't get the attacker a fresh brake.
    expect((await tryLogin(s.remoteBase, from('198.51.100.7, 203.0.113.9'))).status).toBe(429);
    const owner = await tryLogin(s.remoteBase, from('198.51.100.7'), CREDS);
    expect(owner.status).toBe(200);
    expect(owner.headers['set-cookie']?.[0]).toMatch(/habblaud_remote=/);
  });

  it('without a trusted proxy, changing X-Forwarded-For does not escape the brake', async () => {
    const s = await start([], { throttle: new LoginThrottle(() => 0) });
    for (let i = 0; i < 5; i++) expect((await tryLogin(s.remoteBase, from(`203.0.113.${i + 1}`))).status).toBe(401);
    expect((await tryLogin(s.remoteBase, from('198.51.100.99'))).status).toBe(429);
  });

  it("a second try from an address while its first is still being checked is refused, without blocking other addresses", async () => {
    const held = heldVerify();
    const s = await start([], { trustProxy: ['127.0.0.1'], verify: held.verify });
    const first = tryLogin(s.remoteBase, from('203.0.113.1'));
    await held.until(1);
    const again = await tryLogin(s.remoteBase, from('203.0.113.1'));
    expect(again.status).toBe(429);
    expect(JSON.parse(again.body).error).toBe('Too many attempts. Try again in 1 s.');
    const other = tryLogin(s.remoteBase, from('198.51.100.7'), CREDS);
    await held.until(2);
    held.releaseAll();
    expect((await first).status).toBe(401);
    expect((await other).status).toBe(200);
  });

  it('at most 4 checks at once: a 5th from a 5th address gets "try again in 1 s"', async () => {
    const held = heldVerify();
    const s = await start([], { trustProxy: ['127.0.0.1'], verify: held.verify });
    const running = [1, 2, 3, 4].map((i) => tryLogin(s.remoteBase, from(`203.0.113.${i}`)));
    await held.until(4);
    const fifth = await tryLogin(s.remoteBase, from('203.0.113.5'));
    expect(fifth.status).toBe(429);
    expect(fifth.headers['retry-after']).toBe('1');
    expect(JSON.parse(fifth.body).error).toBe('Too many attempts. Try again in 1 s.');
    held.releaseAll();
    for (const r of await Promise.all(running)) expect(r.status).toBe(401);
    const later = tryLogin(s.remoteBase, from('203.0.113.5'), CREDS);
    await held.until(1);
    held.releaseAll();
    expect((await later).status).toBe(200);
  });

  it('Secure only when a trusted proxy reports HTTPS, for sign-in and sign-out', async () => {
    const cookieOf = async (base: string, path: string, headers: Record<string, string>) =>
      (await request(base, path, { method: 'POST', headers, body: path.endsWith('login') ? CREDS : {} })).headers['set-cookie']?.[0] ?? '';
    const https = { 'X-Forwarded-Proto': 'https' };
    const trusted = await start([], { trustProxy: ['127.0.0.1'] });
    expect(await cookieOf(trusted.remoteBase, '/api/remote/login', https)).toMatch(/; Secure$/);
    expect(await cookieOf(trusted.remoteBase, '/api/remote/logout', https)).toMatch(/Max-Age=0; Secure$/);
    // The nearest proxy's value (the last one) counts.
    expect(await cookieOf(trusted.remoteBase, '/api/remote/login', { 'X-Forwarded-Proto': 'http, https' })).toMatch(/; Secure$/);
    expect(await cookieOf(trusted.remoteBase, '/api/remote/login', { 'X-Forwarded-Proto': 'https, http' })).not.toMatch(/Secure/);
    expect(await cookieOf(trusted.remoteBase, '/api/remote/login', {})).not.toMatch(/Secure/);
    expect(await cookieOf(trusted.remoteBase, '/api/remote/logout', {})).not.toMatch(/Secure/);
    const untrusted = await start();
    expect(await cookieOf(untrusted.remoteBase, '/api/remote/login', https)).not.toMatch(/Secure/);
    expect(await cookieOf(untrusted.remoteBase, '/api/remote/logout', https)).not.toMatch(/Secure/);
  });
});
