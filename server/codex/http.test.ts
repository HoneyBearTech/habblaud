// Route of the Codex hook events (POST /api/codex/events) through the real routes (guard and app): passes them on
// to the live Codex source (a fake one) with the right account (by the CODEX_HOME folder), only with a local Host,
// only POST with JSON, body up to 256 KB; without the source, {ok: false}. The hook's local key: in Docker every call
// needs the nonce and its proof (also one through the container's loopback); outside Docker, only through the
// loopback, with or without proof. The key loaded at start only with Codex. Synthetic data and keys.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountsService } from '../accounts/service';
import { type ApiDeps, createApiHandler, sendJson } from '../http/app';
import { createRequestGuard } from '../http/guard';
import { Hub } from '../http/sse';
import { setQuiet } from '../log';
import { NameStore } from '../model/names';
import { Office } from '../model/office';
import type { CodexLive } from '../sources/codex/live';
import { tempDir } from '../test/fixtures';
import { request } from '../test/permission-server';
import { codexAccountOf, parseCodexEvent, verifyHookCall } from './http';
import { HOOK_KEY_FILE, keyProof, NONCE_HEADER, PROOF_HEADER, startupHookKey } from './key';

setQuiet(true);

const EVENT = { session_id: '0199b0c0-1234-7abc-8def-0123456789ab', hook_event_name: 'UserPromptSubmit', cwd: '/p/store', prompt: 'hi' };
const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 8);
/** Docker gateway address (documentation range stand-in): where the hook (on the host) reaches the container from. */
const GATEWAY = '198.51.100.1';
/** Header only of the test server: simulates the address of whoever connects. */
const REMOTE = 'x-test-remote';

const nonceAt = (at = Date.now()) => `${at}.${randomBytes(16).toString('hex')}`;
const signed = (nonce: string, key = KEY, role: 'hook' | 'server' = 'hook') => ({ [NONCE_HEADER]: nonce, [PROOF_HEADER]: keyProof(key, role, nonce) });

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

/** POST with JSON and free headers; also returns the server's proof (x-habblaud-proof) of the response. */
function post(base: string, path: string, headers: Record<string, string>, body: unknown = { event: EVENT }): Promise<{ status: number; json: unknown; proof?: string }> {
  const u = new URL(base);
  const data = JSON.stringify(body);
  return new Promise((ok, fail) => {
    const req = http.request({ host: u.hostname, port: u.port, path, method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (text += c));
      res.on('end', () => {
        const proof = res.headers[PROOF_HEADER];
        ok({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : undefined, proof: typeof proof === 'string' ? proof : undefined });
      });
    });
    req.on('error', fail);
    req.end(data);
  });
}

async function serve(
  live?: CodexLive,
  opts: { inDocker?: boolean; codexHookKey?: Buffer; permissions?: ApiDeps['permissions']; remote?: ApiDeps['remote'] } = {},
): Promise<{ base: string; accounts: AccountsService }> {
  const tmp = tempDir();
  const office = new Office({ names: new NameStore(null), version: 't', startedAt: 0, accounts: () => [], sources: () => [], accountName: () => undefined });
  const hub = new Hub(office, { throttleMs: 10 });
  const accounts = new AccountsService({ dirs: [], home: tmp.dir, env: {}, onChange: () => {} });
  // Disambiguated Codex account (".codex~2"): the host path is the one that counts.
  accounts.setProviderAccounts('codex', [
    { dir: '/mounted/a', detected: { id: '.codex', configDir: '/Users/x/.codex', short: 'X', name: 'Codex X', color: '#000' } },
    { dir: '/mounted/b', detected: { id: '.codex', configDir: '/Volumes/y/.codex', short: 'Y', name: 'Codex Y', color: '#111' } },
  ]);
  const api = createApiHandler({
    office,
    hub,
    accounts,
    sources: () => [],
    version: 't',
    inDocker: opts.inDocker ?? false,
    codexLive: live,
    codexHookKey: opts.codexHookKey,
    permissions: opts.permissions,
    terminal: !!opts.permissions,
    remote: opts.remote,
  });
  const guard = createRequestGuard({ allowedHosts: new Set(['habblaud.lan']) });
  const server = http.createServer((req, res) => {
    // The server listens on 127.0.0.1; the test header swaps the address of whoever connects. Per request, because
    // keep-alive reuses the socket.
    const remote = req.headers[REMOTE];
    Object.defineProperty(req.socket, 'remoteAddress', { value: typeof remote === 'string' ? remote : '127.0.0.1', configurable: true });
    if (guard(req, res)) return;
    if (!api(req, res, new URL(req.url ?? '/', 'http://x'))) res.writeHead(404).end();
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  close = () =>
    new Promise((ok) => {
      hub.stop();
      server.closeAllConnections();
      server.close(() => {
        tmp.cleanup();
        ok();
      });
    });
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, accounts };
}

describe('POST /api/codex/events', () => {
  it('forwards the event to the Codex source with the account of the CODEX_HOME folder (or the one from the hook) and returns {ok}', async () => {
    const calls: Array<[string | undefined, Record<string, unknown>]> = [];
    const { base } = await serve({ applyHookEvent: (a, e) => (calls.push([a, e]), true) });
    let r = await request(base, '/api/codex/events', { method: 'POST', body: { account: '.codex', codexHome: '/Volumes/y/.codex', event: EVENT } });
    expect(r).toMatchObject({ status: 200, json: { ok: true } });
    r = await request(base, '/api/codex/events', { method: 'POST', body: { account: '.codex', codexHome: '/mounted/a/', event: EVENT } });
    r = await request(base, '/api/codex/events', { method: 'POST', body: { account: '.codex-new', codexHome: '/other/.codex-new', event: EVENT } });
    r = await request(base, '/api/codex/events', { method: 'POST', body: { event: EVENT } });
    expect(calls).toEqual([
      ['.codex~2', EVENT],
      ['.codex', EVENT],
      ['.codex-new', EVENT],
      [undefined, EVENT],
    ]);
  });

  it('without the Codex source (or if it fails): 200 {ok: false}', async () => {
    let s = await serve();
    expect(await request(s.base, '/api/codex/events', { method: 'POST', body: { event: EVENT } })).toMatchObject({ status: 200, json: { ok: false } });
    await close!();
    s = await serve({
      applyHookEvent: () => {
        throw new Error('broke');
      },
    });
    expect(await request(s.base, '/api/codex/events', { method: 'POST', body: { event: EVENT } })).toMatchObject({ status: 200, json: { ok: false } });
  });

  it('Host that is not local: 403; GET: 405; no JSON: 415; invalid body: 400; above 256 KB: 413', async () => {
    const calls: unknown[] = [];
    const { base } = await serve({ applyHookEvent: (_a, e) => (calls.push(e), true) });
    for (const host of ['habblaud.lan:4747', '192.168.0.10:4747']) {
      const r = await request(base, '/api/codex/events', { method: 'POST', headers: { Host: host }, body: { event: EVENT } });
      expect(r.status, host).toBe(403);
    }
    expect((await request(base, '/api/codex/events')).status).toBe(405);
    expect((await request(base, '/api/codex/events', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status).toBe(415);
    for (const body of [{}, { event: 'x' }, { event: { session_id: 's' } }, []]) {
      expect((await request(base, '/api/codex/events', { method: 'POST', body })).status, JSON.stringify(body)).toBe(400);
    }
    const big = { event: { ...EVENT, prompt: 'x'.repeat(300 * 1024) } };
    expect((await request(base, '/api/codex/events', { method: 'POST', body: big })).status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  it('pure pieces: parseCodexEvent and codexAccountOf', () => {
    expect(parseCodexEvent({ account: ' .codex ', codexHome: '/u/.codex', event: EVENT })).toEqual({ account: '.codex', codexHome: '/u/.codex', event: EVENT });
    expect(() => parseCodexEvent({ event: {} })).toThrow();
    expect(codexAccountOf([], '.codex', 'relative/.codex')).toBe('.codex');
  });
});

describe("POST /api/codex/events: the hook's local key", () => {
  const PATH = '/api/codex/events';

  it('Docker, without proof, with a "server" proof, another key or only the nonce: 403 without touching the source; valid proof: 200 with the server proof', async () => {
    const calls: unknown[] = [];
    const { base } = await serve({ applyHookEvent: (_a, e) => (calls.push(e), true) }, { inDocker: true, codexHookKey: KEY });
    for (const remote of [GATEWAY, '::ffff:198.51.100.2', '127.0.0.1']) {
      expect((await post(base, PATH, { [REMOTE]: remote })).status, remote).toBe(403);
    }
    const n = nonceAt();
    const wrong: Array<Record<string, string>> = [signed(n, KEY, 'server'), signed(n, OTHER_KEY), { [NONCE_HEADER]: n }, { [PROOF_HEADER]: keyProof(KEY, 'hook', n) }];
    for (const headers of wrong) {
      expect((await post(base, PATH, { [REMOTE]: GATEWAY, ...headers })).status, JSON.stringify(headers)).toBe(403);
    }
    expect(calls).toHaveLength(0);
    // The refusals didn't burn the nonce: the right proof passes, and the answer proves it is Habblaud (role "server").
    const r = await post(base, PATH, { [REMOTE]: GATEWAY, ...signed(n) });
    expect(r).toMatchObject({ status: 200, json: { ok: true }, proof: keyProof(KEY, 'server', n) });
    expect(calls).toEqual([EVENT]);
  });

  it('Docker: reused or old nonce: 403; invalid body without proof: 403 (the guard comes before the body)', async () => {
    const calls: unknown[] = [];
    const { base } = await serve({ applyHookEvent: (_a, e) => (calls.push(e), true) }, { inDocker: true, codexHookKey: KEY });
    const n = nonceAt();
    expect((await post(base, PATH, { [REMOTE]: GATEWAY, ...signed(n) })).status).toBe(200);
    expect((await post(base, PATH, { [REMOTE]: GATEWAY, ...signed(n) })).status).toBe(403);
    const old = nonceAt(Date.now() - 61_000);
    expect((await post(base, PATH, { [REMOTE]: GATEWAY, ...signed(old) })).status).toBe(403);
    expect((await post(base, PATH, { [REMOTE]: GATEWAY }, {})).status).toBe(403);
    // With a valid proof, the body is read (and refused).
    expect((await post(base, PATH, { [REMOTE]: GATEWAY, ...signed(nonceAt()) }, {})).status).toBe(400);
    expect(calls).toHaveLength(1);
  });

  it("Docker: a call from inside the container (loopback) without proof is refused; with proof, it counts", async () => {
    const calls: unknown[] = [];
    const { base } = await serve({ applyHookEvent: (_a, e) => (calls.push(e), true) }, { inDocker: true, codexHookKey: KEY });
    for (const remote of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      expect((await post(base, PATH, { [REMOTE]: remote })).status, remote).toBe(403);
    }
    const n = nonceAt();
    expect(await post(base, PATH, { ...signed(n) })).toMatchObject({ status: 200, proof: keyProof(KEY, 'server', n) });
    expect(calls).toHaveLength(1);
  });

  it('Docker without the mounted key: always 403, from the gateway or the loopback, with or without proof', async () => {
    const calls: unknown[] = [];
    const { base } = await serve({ applyHookEvent: (_a, e) => (calls.push(e), true) }, { inDocker: true });
    expect((await post(base, PATH, { [REMOTE]: GATEWAY, ...signed(nonceAt()) })).status).toBe(403);
    expect((await post(base, PATH, { ...signed(nonceAt()) })).status).toBe(403);
    expect((await post(base, PATH, {})).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('outside Docker: from another computer 403 even with proof; through the loopback without proof (older hook) it counts, and with a valid proof the answer carries the server proof', async () => {
    const calls: unknown[] = [];
    const { base } = await serve({ applyHookEvent: (_a, e) => (calls.push(e), true) }, { codexHookKey: KEY });
    expect((await post(base, PATH, { [REMOTE]: '192.0.2.20', ...signed(nonceAt()) })).status).toBe(403);
    expect(await post(base, PATH, {})).toMatchObject({ status: 200, proof: undefined });
    expect(await post(base, PATH, { [REMOTE]: '::1', ...signed(nonceAt(), OTHER_KEY) })).toMatchObject({ status: 200, proof: undefined });
    const n = nonceAt();
    expect(await post(base, PATH, { [REMOTE]: '::ffff:127.0.0.1', ...signed(n) })).toMatchObject({ status: 200, proof: keyProof(KEY, 'server', n) });
    expect(calls).toHaveLength(3);
  });

  it('the phone-login port still refuses the route, even with login and proof', async () => {
    const calls: unknown[] = [];
    const { base } = await serve({ applyHookEvent: (_a, e) => (calls.push(e), true) }, { codexHookKey: KEY, remote: { is: () => true, allows: () => true } });
    expect((await post(base, PATH, { ...signed(nonceAt()) })).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('the permission routes get the same guard (4th argument): a nonce used on the events route is refused there', async () => {
    const seen: string[] = [];
    const permissions: ApiDeps['permissions'] = (req, res, _path, codexHook) => {
      const r = verifyHookCall(req, res, codexHook);
      seen.push(r);
      req.resume();
      sendJson(res, r === 'denied' ? 403 : 200, { r });
    };
    const { base } = await serve({ applyHookEvent: () => true }, { inDocker: true, codexHookKey: KEY, permissions });
    const n = nonceAt();
    expect((await post(base, PATH, { [REMOTE]: GATEWAY, ...signed(n) })).status).toBe(200);
    expect((await post(base, '/api/permissions', { [REMOTE]: GATEWAY, ...signed(n) }, {})).status).toBe(403);
    const n2 = nonceAt();
    expect(await post(base, '/api/permissions', { [REMOTE]: GATEWAY, ...signed(n2) }, {})).toMatchObject({ status: 200, json: { r: 'proof' }, proof: keyProof(KEY, 'server', n2) });
    expect(seen).toEqual(['denied', 'proof']);
  });
});

describe('startupHookKey: the key at server start', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const c of cleanups.splice(0)) c();
  });
  function home(): string {
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    return tmp.dir;
  }

  it('Codex off: no key, nothing created, nothing to log (also in Docker)', () => {
    const h = home();
    expect(startupHookKey({ codex: false, inDocker: false, home: h, env: {} })).toEqual({});
    expect(startupHookKey({ codex: false, inDocker: true, home: h, env: {} })).toEqual({});
    expect(existsSync(join(h, '.habblaud'))).toBe(false);
  });

  it('outside Docker with Codex: creates ~/.habblaud/codex-hook.key and reads the same key the next time', () => {
    const h = home();
    const a = startupHookKey({ codex: true, inDocker: false, home: h, env: {} });
    expect(a.warning).toBeUndefined();
    expect(a.key).toHaveLength(32);
    expect(existsSync(join(h, '.habblaud', HOOK_KEY_FILE))).toBe(true);
    expect(startupHookKey({ codex: true, inDocker: false, home: h, env: {} }).key!.equals(a.key!)).toBe(true);
  });

  it('outside Docker, a file of the wrong size: no key, and the warning says to delete it', () => {
    const h = home();
    mkdirSync(join(h, '.habblaud'), { recursive: true });
    writeFileSync(join(h, '.habblaud', HOOK_KEY_FILE), 'short');
    const r = startupHookKey({ codex: true, inDocker: false, home: h, env: {} });
    expect(r.key).toBeUndefined();
    expect(r.warning).toMatch(/Delete it/);
  });

  it('Docker: reads only the mounted file named codex-hook.key, never creates it; without it the warning says to run docker:up again', () => {
    const h = home();
    const keys = join(h, 'keys');
    let r = startupHookKey({ codex: true, inDocker: true, home: h, env: { HABBLAUD_CODEX_HOOK_KEY: join(keys, HOOK_KEY_FILE) } });
    expect(r.key).toBeUndefined();
    expect(r.warning).toMatch(/npm run docker:up again/);
    expect(existsSync(keys)).toBe(false);
    expect(existsSync(join(h, '.habblaud'))).toBe(false);
    mkdirSync(keys);
    writeFileSync(join(keys, HOOK_KEY_FILE), KEY);
    writeFileSync(join(keys, 'other.key'), KEY);
    r = startupHookKey({ codex: true, inDocker: true, home: h, env: { HABBLAUD_CODEX_HOOK_KEY: ` ${join(keys, HOOK_KEY_FILE)} ` } });
    expect(r).toEqual({ key: KEY });
    expect(startupHookKey({ codex: true, inDocker: true, home: h, env: { HABBLAUD_CODEX_HOOK_KEY: join(keys, 'other.key') } }).key).toBeUndefined();
    expect(startupHookKey({ codex: true, inDocker: true, home: h, env: {} }).warning).toMatch(/npm run docker:up again/);
  });
});
