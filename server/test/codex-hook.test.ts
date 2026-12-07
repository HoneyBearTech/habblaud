// Codex hook (mod/habblaud-codex/hook.mjs) run as a real process against the test server (real routes
// and a fake Codex source): observation events (no output), the account by CODEX_HOME, by
// transcript_path or ~/.codex, the configuration in ~/.habblaud/codex-hook.json, and the PermissionRequest (approve,
// deny, terminal, timed out, Habblaud down). The hook's local key (~/.habblaud/codex-hook.key, server/codex/key.ts):
// every call carries a nonce and its proof, and only a 201 or a decision with the server's proof counts; fake servers
// ("port taken", wrong proof) never decide, and without a key the hook exits without deciding. Also the permission
// routes with the Codex hook's guard (in Docker, only with proof). HOME and CODEX_HOME always in temporary folders;
// synthetic stdin and keys.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, constants, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProofChecker, keyProof, NONCE_HEADER, PROOF_HEADER } from '../codex/key';
import { setQuiet } from '../log';
import { tempDir } from './fixtures';
import { CODEX_MAIN, CODEX_THREAD, hookJson, servePermissions, type PermissionServer } from './permission-server';

setQuiet(true);

const HOOK = resolve(__dirname, '../../mod/habblaud-codex/hook.mjs');
/** The hook's local key (synthetic) and another one, of someone who is not the Habblaud of this computer. */
const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 8);
/** Docker gateway address (documentation range stand-in): where the hook (on the host) reaches the container from. */
const GATEWAY = '198.51.100.1';
/** Header of the test server that swaps the address of whoever connects (server/test/permission-server.ts). */
const REMOTE = 'x-test-remote';
const hasMkfifo = (() => {
  try {
    execFileSync('sh', ['-c', 'command -v mkfifo'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const ALLOW = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };

/** Functions exported by the hook (plain JavaScript, no types). */
interface HookModule {
  readConfig(env: NodeJS.ProcessEnv): { port: number; waitMs: number };
  readKey(env: NodeJS.ProcessEnv, fsConstants?: Partial<typeof constants>): Buffer | undefined;
  keyProof(key: Buffer, role: 'hook' | 'server', nonce: string): string;
  provesServer(key: Buffer, nonce: string, header: unknown): boolean;
  codexHomeOf(env: NodeJS.ProcessEnv, input: unknown): string;
  accountOf(codexHome: string): string;
  eventBody(input: Record<string, unknown>, account: string, codexHome: string): Record<string, unknown>;
  permissionBody(input: Record<string, unknown>, account: string, codexHome: string, timeoutMs: number): Record<string, unknown>;
  decisionOutput(result: unknown): unknown;
  run(env: NodeJS.ProcessEnv, stdinText: string): Promise<unknown>;
}
const hook = (await import(pathToFileURL(HOOK).href)) as HookModule;

/** Fake Codex source: keeps the events received. */
class FakeLive {
  calls: Array<{ account: string | undefined; input: Record<string, unknown> }> = [];
  applyHookEvent(account: string | undefined, input: Record<string, unknown>): boolean {
    this.calls.push({ account, input });
    return true;
  }
}

interface HookRun {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

let tmp: ReturnType<typeof tempDir>;
let home: string;
let codexHome: string;
let srv: PermissionServer | undefined;
let fake: FakeHabblaud | undefined;
let live: FakeLive;

beforeEach(() => {
  tmp = tempDir();
  home = join(tmp.dir, 'home');
  codexHome = join(home, '.codex-work');
  mkdirSync(codexHome, { recursive: true });
  writeKey(KEY);
  live = new FakeLive();
});
afterEach(async () => {
  await srv?.close();
  srv = undefined;
  await fake?.close();
  fake = undefined;
  tmp.cleanup();
});

/** ~/.habblaud/codex-hook.json in the fake HOME. */
function writeConfig(cfg: Record<string, unknown>): void {
  mkdirSync(join(home, '.habblaud'), { recursive: true });
  writeFileSync(join(home, '.habblaud', 'codex-hook.json'), JSON.stringify(cfg));
}

/** ~/.habblaud/codex-hook.key in the fake HOME (the real server creates it; here, synthetic). */
function writeKey(key: Buffer, mode = 0o600): string {
  mkdirSync(join(home, '.habblaud'), { recursive: true });
  const file = join(home, '.habblaud', 'codex-hook.key');
  rmSync(file, { force: true, recursive: true });
  writeFileSync(file, key, { mode });
  chmodSync(file, mode);
  return file;
}

/** Test server with the Codex agent, the fake source and the same key as the fake HOME. */
function serve(opts: Parameters<typeof servePermissions>[0] = {}): Promise<PermissionServer> {
  return servePermissions({ codex: true, codexLive: live, codexHookKey: KEY, ...opts });
}

function runHook(stdin: string, env: NodeJS.ProcessEnv = {}): Promise<HookRun> {
  return new Promise((ok, fail) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [HOOK], { env: { PATH: process.env.PATH, HOME: home, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c: string) => (stdout += c));
    child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
    const kill = setTimeout(() => child.kill('SIGKILL'), 25_000);
    child.on('error', fail);
    child.on('close', (code) => {
      clearTimeout(kill);
      ok({ code, stdout, stderr, ms: Date.now() - t0 });
    });
    child.stdin.end(stdin);
  });
}

/** JSON (synthetic) of a Codex hook event. */
function codexEvent(event: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: CODEX_THREAD,
    turn_id: 'turn-1',
    transcript_path: null,
    cwd: '/p/store',
    hook_event_name: event,
    model: 'gpt-test',
    permission_mode: 'default',
    ...over,
  };
}

const permission = (over: Record<string, unknown> = {}) => codexEvent('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'npm test', description: 'Run the tests' }, ...over });

async function pendingId(s: PermissionServer): Promise<string> {
  for (let i = 0; i < 200; i++) {
    const id = s.registry!.snapshot().get(CODEX_MAIN)?.id;
    if (id) return id;
    await new Promise((ok) => setTimeout(ok, 25));
  }
  throw new Error('the hook did not register the request');
}

async function deadPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((ok) => s.close(() => ok()));
  return port;
}

const nonceAt = (at = Date.now()) => `${at}.${randomBytes(16).toString('hex')}`;
const signed = (nonce: string, key = KEY, role: 'hook' | 'server' = 'hook') => ({ [NONCE_HEADER]: nonce, [PROOF_HEADER]: keyProof(key, role, nonce) });
const header = (v: string | string[] | undefined) => (typeof v === 'string' ? v : undefined);

/**
 * How the proof comes in the fake server's answer: the right one; none; the hook's own proof sent back (role "hook");
 * one of another key; or the right one for another nonce (a proof captured before, replayed).
 */
type ProofMode = 'right' | 'none' | 'echo' | 'other-key' | 'other-nonce';
type FakeRoute = 'event' | 'register' | 'wait';

interface FakeHabblaud {
  port: number;
  /** Calls received, in order: the route and the proof headers the hook sent. */
  hits: Array<{ route: FakeRoute | 'other'; nonce?: string; proof?: string }>;
  close(): Promise<void>;
}

/**
 * A server pretending to be Habblaud on the hook's port: event 200 {ok}, register 201 {id} and wait with `waitResult`
 * (default: approved). `proveOn` = which answers carry the proof (default: all), in the way of `mode`.
 */
async function fakeHabblaud(mode: ProofMode, opts: { proveOn?: FakeRoute[]; waitResult?: unknown } = {}): Promise<FakeHabblaud> {
  const hits: FakeHabblaud['hits'] = [];
  const proveOn = opts.proveOn ?? ['event', 'register', 'wait'];
  const server = http.createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0];
    const route: FakeRoute | 'other' =
      req.method === 'POST' && path === '/api/codex/events' ? 'event' : req.method === 'POST' && path === '/api/permissions' ? 'register' : path.endsWith('/wait') ? 'wait' : 'other';
    const nonce = header(req.headers[NONCE_HEADER]);
    const proof = header(req.headers[PROOF_HEADER]);
    hits.push({ route, nonce, proof });
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (route !== 'other' && proveOn.includes(route) && nonce) {
      const answer =
        mode === 'right'
          ? keyProof(KEY, 'server', nonce)
          : mode === 'echo'
            ? proof
            : mode === 'other-key'
              ? keyProof(OTHER_KEY, 'server', nonce)
              : mode === 'other-nonce'
                ? keyProof(KEY, 'server', nonceAt())
                : undefined;
      if (answer) headers[PROOF_HEADER] = answer;
    }
    const [status, body] =
      route === 'event'
        ? [200, { ok: true }]
        : route === 'register'
          ? [201, { id: 'p-fake', expiresAt: Date.now() + 30_000 }]
          : route === 'wait'
            ? [200, opts.waitResult ?? { status: 'decided', behavior: 'allow' }]
            : [404, { error: 'unknown route' }];
    req.resume();
    req.on('end', () => res.writeHead(status, headers).end(JSON.stringify(body)));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    port: (server.address() as AddressInfo).port,
    hits,
    close: () =>
      new Promise((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
}

/** Raw request that also returns the server's proof (x-habblaud-proof) of the answer. */
function hit(
  base: string,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<{ status: number; json: unknown; proof?: string }> {
  const u = new URL(base);
  const data = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((ok, fail) => {
    const req = http.request(
      { host: u.hostname, port: u.port, path, method, headers: { ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers } },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (text += c));
        res.on('end', () => {
          let json: unknown;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          ok({ status: res.statusCode ?? 0, json, proof: header(res.headers[PROOF_HEADER]) });
        });
      },
    );
    req.on('error', fail);
    req.end(data);
  });
}

/** Body of the Codex hook's POST /api/permissions (like hook.mjs's permissionBody). */
const codexBody = (over: Record<string, unknown> = {}) => ({
  provider: 'codex',
  account: '.codex',
  codexHome: '/u/.codex',
  session_id: CODEX_THREAD,
  cwd: '/p/store',
  tool_name: 'Bash',
  tool_input: { command: 'npm test' },
  timeout_ms: 25_000,
  ...over,
});

describe('Codex hook.mjs (process)', () => {
  it('observation event: goes to /api/codex/events with the account and the CODEX_HOME; nothing on stdout', async () => {
    srv = await serve();
    writeConfig({ port: srv.port });
    const input = codexEvent('PreToolUse', { tool_name: 'Bash', tool_use_id: 'call-1', tool_input: { command: 'ls' } });
    const r = await runHook(JSON.stringify(input), { CODEX_HOME: codexHome });
    expect(r).toMatchObject({ code: 0, stdout: '' });
    expect(r.ms).toBeLessThan(3_000);
    expect(live.calls).toEqual([{ account: '.codex-work', input }]);
    expect(srv.registry!.size).toBe(0);
  });

  it('the account comes from transcript_path when CODEX_HOME does not arrive (the environment of the hook is that of the daemon); otherwise ~/.codex', async () => {
    srv = await serve();
    writeConfig({ port: srv.port });
    const transcript = join(codexHome, 'sessions', '2026', '10', '09', `rollout-2026-10-09T09-00-00-${CODEX_THREAD}.jsonl`);
    await runHook(JSON.stringify(codexEvent('Stop', { transcript_path: transcript, last_assistant_message: 'done' })));
    await runHook(JSON.stringify(codexEvent('SessionEnd', { reason: 'other' })));
    expect(live.calls.map((c) => c.account)).toEqual(['.codex-work', '.codex']);
  });

  it('huge texts (command output in PostToolUse) go truncated, fitting in the server limit', async () => {
    srv = await serve();
    writeConfig({ port: srv.port });
    const big = codexEvent('PostToolUse', { tool_name: 'Bash', tool_use_id: 'c', tool_input: { command: 'cat x' }, tool_response: { output: 'x'.repeat(600_000) } });
    const r = await runHook(JSON.stringify(big), { CODEX_HOME: codexHome });
    expect(r).toMatchObject({ code: 0, stdout: '' });
    expect(live.calls).toHaveLength(1);
    expect((live.calls[0].input.tool_response as { output: string }).output.length).toBe(8_000);
  });

  it('PermissionRequest approved in Habblaud: sends the event, logs and prints allow (only that)', async () => {
    srv = await serve();
    writeConfig({ port: srv.port, permissionTimeoutS: 30 });
    const run = runHook(JSON.stringify(permission()), { CODEX_HOME: codexHome });
    const id = await pendingId(srv);
    expect(live.calls.map((c) => c.input.hook_event_name)).toEqual(['PermissionRequest']);
    const info = srv.registry!.detail(id)!;
    expect(info).toMatchObject({ provider: 'codex', tool: 'Bash', title: 'Bash(npm test)' });
    // The wait from the file (30 s) becomes the deadline of the request in the office.
    expect(info.expiresAt - info.createdAt).toBeGreaterThan(25_000);
    expect(info.expiresAt - info.createdAt).toBeLessThanOrEqual(30_000);
    expect(srv.registry!.decide(id, { behavior: 'allow' })).toBe('ok');
    const r = await run;
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}\n');
  });

  it('denied with a reason: deny with the message (no interrupt); "answer in the terminal": nothing on stdout', async () => {
    srv = await serve();
    writeConfig({ port: srv.port });
    let run = runHook(JSON.stringify(permission()), { CODEX_HOME: codexHome });
    expect(srv.registry!.decide(await pendingId(srv), { behavior: 'deny', message: 'use pnpm' })).toBe('ok');
    let r = await run;
    expect(JSON.parse(r.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'Denied by the user in Habblaud: use pnpm' } } });
    run = runHook(JSON.stringify(permission()), { CODEX_HOME: codexHome });
    srv.registry!.decide(await pendingId(srv), { behavior: 'terminal' });
    r = await run;
    expect(r).toMatchObject({ code: 0, stdout: '' });
  });

  it('HABBLAUD_PORT counts as a fallback when the file does not have the port', async () => {
    srv = await serve();
    const run = runHook(JSON.stringify(permission()), { CODEX_HOME: codexHome, HABBLAUD_PORT: String(srv.port) });
    srv.registry!.decide(await pendingId(srv), { behavior: 'allow' });
    expect(JSON.parse((await run).stdout).hookSpecificOutput.decision).toEqual({ behavior: 'allow' });
  });

  it('Habblaud down, no page open or unknown session: exits fast, without a decision', async () => {
    writeConfig({ port: await deadPort() });
    let r = await runHook(JSON.stringify(permission()), { CODEX_HOME: codexHome });
    expect(r).toMatchObject({ code: 0, stdout: '' });
    expect(r.ms).toBeLessThan(3_000);
    srv = await serve({ viewers: 0 });
    writeConfig({ port: srv.port });
    r = await runHook(JSON.stringify(permission()), { CODEX_HOME: codexHome });
    expect(r).toMatchObject({ code: 0, stdout: '' });
    r = await runHook(JSON.stringify(permission({ session_id: '0199ffff-0000-7000-8000-000000000000' })), { CODEX_HOME: codexHome });
    expect(r).toMatchObject({ code: 0, stdout: '' });
    expect(r.ms).toBeLessThan(3_000);
    expect(srv.registry!.size).toBe(0);
  });

  it('wait timed out (permissionTimeoutS: 5): gives up and exits without a decision (Codex follows the normal approval)', async () => {
    srv = await serve({ registry: { orphanMs: 300 } });
    writeConfig({ port: srv.port, permissionTimeoutS: 5 });
    const r = await runHook(JSON.stringify(permission()), { CODEX_HOME: codexHome });
    expect(r).toMatchObject({ code: 0, stdout: '' });
    expect(r.ms).toBeGreaterThanOrEqual(4_500);
    expect(r.ms).toBeLessThan(10_000);
  }, 20_000);

  it('invalid stdin or an event that Habblaud does not use: nothing is sent', async () => {
    srv = await serve();
    writeConfig({ port: srv.port });
    for (const stdin of ['', 'not json', '[]', JSON.stringify({ hook_event_name: 'Stop' }), JSON.stringify(codexEvent('PreCompact', { trigger: 'auto' }))]) {
      const r = await runHook(stdin, { CODEX_HOME: codexHome });
      expect(r, stdin).toMatchObject({ code: 0, stdout: '' });
    }
    expect(live.calls).toHaveLength(0);
  });
});

describe("Codex hook.mjs: the server's proof (the hook's local key)", () => {
  const env = (port: number): NodeJS.ProcessEnv => ({ HOME: home, CODEX_HOME: codexHome, HABBLAUD_PORT: String(port) });

  it("every call carries a new nonce and the hook's proof, which the server's checker accepts; with the server's proof on everything, the decision counts", async () => {
    fake = await fakeHabblaud('right');
    expect(await hook.run(env(fake.port), JSON.stringify(codexEvent('UserPromptSubmit', { prompt: 'hi' })))).toBeUndefined();
    expect(await hook.run(env(fake.port), JSON.stringify(permission()))).toEqual(ALLOW);
    expect(fake.hits.map((h) => h.route)).toEqual(['event', 'event', 'register', 'wait']);
    // A single checker, like the server's: all of them count, and no nonce repeats.
    const check = createProofChecker(KEY);
    for (const h of fake.hits) {
      expect(h.nonce).toMatch(/^\d+\.[0-9a-f]{32}$/);
      expect(h.proof).toBe(keyProof(KEY, 'hook', h.nonce!));
      expect(check(h.nonce, h.proof), h.route).toBe(true);
    }
  });

  it('"port taken" (answers the event, 201 and allow without proof): no decision, without even registering, in under 1 s', async () => {
    fake = await fakeHabblaud('none');
    const t0 = Date.now();
    expect(await hook.run(env(fake.port), JSON.stringify(permission()))).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(fake.hits.map((h) => h.route)).toEqual(['event']);
  });

  it.each<ProofMode>(['echo', 'other-key', 'other-nonce'])('a server pretending to be Habblaud with a wrong proof (%s): no decision', async (mode) => {
    fake = await fakeHabblaud(mode);
    expect(await hook.run(env(fake.port), JSON.stringify(permission()))).toBeUndefined();
    expect(fake.hits.map((h) => h.route)).toEqual(['event']);
  });

  it('every answer needs the proof: 201 without proof (event proven) and a decision or "pending" without proof (201 proven) → no decision', async () => {
    fake = await fakeHabblaud('right', { proveOn: ['event'] });
    expect(await hook.run(env(fake.port), JSON.stringify(permission()))).toBeUndefined();
    expect(fake.hits.map((h) => h.route)).toEqual(['event', 'register']);
    await fake.close();
    fake = await fakeHabblaud('right', { proveOn: ['event', 'register'] });
    expect(await hook.run(env(fake.port), JSON.stringify(permission()))).toBeUndefined();
    expect(fake.hits.map((h) => h.route)).toEqual(['event', 'register', 'wait']);
    await fake.close();
    // "pending" without proof: doesn't ask again.
    fake = await fakeHabblaud('right', { proveOn: ['event', 'register'], waitResult: { status: 'pending' } });
    expect(await hook.run(env(fake.port), JSON.stringify(permission()))).toBeUndefined();
    expect(fake.hits.map((h) => h.route)).toEqual(['event', 'register', 'wait']);
  });

  it('no key, a key of the wrong size or a folder in its place: the event goes without nonce or proof, and the hook exits without deciding in under 1 s', async () => {
    fake = await fakeHabblaud('right');
    const keyFile = join(home, '.habblaud', 'codex-hook.key');
    const cases: Array<[string, () => void]> = [
      ['missing', () => rmSync(keyFile)],
      ['16 bytes', () => writeFileSync(keyFile, randomBytes(16))],
      ['33 bytes', () => writeFileSync(keyFile, randomBytes(33))],
      ['folder in place of the file', () => (rmSync(keyFile), mkdirSync(keyFile))],
    ];
    for (const [name, setup] of cases) {
      setup();
      const t0 = Date.now();
      expect(await hook.run(env(fake.port), JSON.stringify(permission())), name).toBeUndefined();
      expect(Date.now() - t0, name).toBeLessThan(1_000);
    }
    expect(fake.hits).toEqual(cases.map(() => ({ route: 'event', nonce: undefined, proof: undefined })));
  });

  it.skipIf(process.platform === 'win32')('a symlink, a too-open mode or a key owned by someone else: the hook trusts no key, sends no proof and decides nothing', async () => {
    fake = await fakeHabblaud('right');
    const real = join(tmp.dir, 'elsewhere.key');
    writeFileSync(real, KEY, { mode: 0o600 });
    chmodSync(real, 0o600);
    const keyFile = join(home, '.habblaud', 'codex-hook.key');
    const cases: Array<[string, () => void]> = [
      ['symlink', () => (rmSync(keyFile), symlinkSync(real, keyFile))],
      ['0644', () => writeKey(KEY, 0o644)],
      ['0606', () => writeKey(KEY, 0o606)],
      ['0660', () => writeKey(KEY, 0o660)],
      ['someone else', () => (writeKey(KEY), vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1))],
    ];
    try {
      for (const [name, setup] of cases) {
        setup();
        expect(await hook.run(env(fake.port), JSON.stringify(permission())), name).toBeUndefined();
      }
    } finally {
      vi.restoreAllMocks();
    }
    expect(fake.hits).toEqual(cases.map(() => ({ route: 'event', nonce: undefined, proof: undefined })));
  });

  it("a server that redirects (to a server that would sign and approve): the redirect isn't followed, nothing reaches the target and nothing is decided", async () => {
    fake = await fakeHabblaud('right');
    const target = fake.port;
    const redirects: string[] = [];
    const redirector = http.createServer((req, res) => {
      redirects.push(req.url ?? '');
      req.resume();
      req.on('end', () => res.writeHead(307, { Location: `http://127.0.0.1:${target}${req.url}` }).end());
    });
    await new Promise<void>((ok) => redirector.listen(0, '127.0.0.1', ok));
    try {
      const port = (redirector.address() as AddressInfo).port;
      expect(await hook.run(env(port), JSON.stringify(permission()))).toBeUndefined();
      expect(await hook.run(env(port), JSON.stringify(codexEvent('UserPromptSubmit', { prompt: 'hi' })))).toBeUndefined();
    } finally {
      redirector.closeAllConnections();
      await new Promise<void>((ok) => redirector.close(() => ok()));
    }
    expect(redirects).toEqual(['/api/codex/events', '/api/codex/events']);
    expect(fake.hits).toEqual([]);
  });

  it("the real server without the hook's key (key changed or unreadable there): the event comes back without proof and nothing is registered or decided", async () => {
    srv = await servePermissions({ codex: true, codexLive: live });
    expect(await hook.run(env(srv.port), JSON.stringify(permission()))).toBeUndefined();
    expect(live.calls).toHaveLength(1);
    expect(srv.registry!.size).toBe(0);
  });

  it('the real server with another key: the events still arrive (loopback), but nothing is registered or decided', async () => {
    srv = await serve({ codexHookKey: OTHER_KEY });
    expect(await hook.run(env(srv.port), JSON.stringify(permission()))).toBeUndefined();
    expect(live.calls).toHaveLength(1);
    expect(srv.registry!.size).toBe(0);
  });

  it('the real server in Docker with the same key: the hook registers with proof and the office decision counts', async () => {
    srv = await serve({ inDocker: true });
    const run = hook.run(env(srv.port), JSON.stringify(permission()));
    expect(srv.registry!.decide(await pendingId(srv), { behavior: 'allow' })).toBe('ok');
    expect(await run).toEqual(ALLOW);
    expect(live.calls).toHaveLength(1);
  });
});

describe("permission routes: the Codex hook's guard", () => {
  it('Docker: a Codex request without proof, with another key, with a "server" proof or only the nonce → 403 and no card; with the proof → 201 with the server proof', async () => {
    srv = await serve({ inDocker: true });
    const n = nonceAt();
    const wrong: Array<Record<string, string>> = [{}, signed(n, OTHER_KEY), signed(n, KEY, 'server'), { [NONCE_HEADER]: n }];
    for (const remote of [GATEWAY, '127.0.0.1']) {
      for (const headers of wrong) {
        expect((await hit(srv.base, 'POST', '/api/permissions', { [REMOTE]: remote, ...headers }, codexBody())).status, `${remote} ${JSON.stringify(headers)}`).toBe(403);
      }
    }
    expect(srv.registry!.size).toBe(0);
    expect(srv.registry!.snapshot().get(CODEX_MAIN)).toBeUndefined();
    const ok = await hit(srv.base, 'POST', '/api/permissions', { [REMOTE]: GATEWAY, ...signed(n) }, codexBody());
    expect(ok).toMatchObject({ status: 201, proof: keyProof(KEY, 'server', n) });
    expect(srv.registry!.size).toBe(1);
  });

  it("Docker: waiting for a Codex request, even one already decided, only with proof (and the decision comes back with the server's); the Claude hook keeps working without proof", async () => {
    srv = await serve({ inDocker: true });
    const reg = await hit(srv.base, 'POST', '/api/permissions', { [REMOTE]: GATEWAY, ...signed(nonceAt()) }, codexBody());
    const id = encodeURIComponent((reg.json as { id: string }).id);
    expect(srv.registry!.decide((reg.json as { id: string }).id, { behavior: 'allow' })).toBe('ok');
    expect((await hit(srv.base, 'GET', `/api/permissions/${id}/wait?timeout=0.1`, { [REMOTE]: GATEWAY })).status).toBe(403);
    const n = nonceAt();
    expect(await hit(srv.base, 'GET', `/api/permissions/${id}/wait?timeout=0.1`, { [REMOTE]: GATEWAY, ...signed(n) })).toMatchObject({
      status: 200,
      json: { status: 'decided', behavior: 'allow' },
      proof: keyProof(KEY, 'server', n),
    });
    // Claude hook: in Docker it also arrives through the gateway and never sends a proof; it keeps the usual lock.
    const claude = await hit(srv.base, 'POST', '/api/permissions', { [REMOTE]: GATEWAY }, hookJson());
    expect(claude).toMatchObject({ status: 201, proof: undefined });
    const claudeId = encodeURIComponent((claude.json as { id: string }).id);
    expect(await hit(srv.base, 'GET', `/api/permissions/${claudeId}/wait?timeout=0.1`, { [REMOTE]: GATEWAY })).toMatchObject({ status: 200, json: { status: 'pending' }, proof: undefined });
  });

  it('Docker: after more than 1,024 other registrations, a live Codex request still needs the proof to wait, and its answers (pending and the decision) are signed', async () => {
    srv = await serve({ inDocker: true, registry: { maxPending: 2_000 } });
    const reg = await hit(srv.base, 'POST', '/api/permissions', { [REMOTE]: GATEWAY, ...signed(nonceAt()) }, codexBody());
    expect(reg.status).toBe(201);
    const rawId = (reg.json as { id: string }).id;
    const id = encodeURIComponent(rawId);
    for (let i = 0; i < 1_100; i += 50) {
      const batch = Array.from({ length: 50 }, () => hit(srv!.base, 'POST', '/api/permissions', { [REMOTE]: GATEWAY, ...signed(nonceAt()) }, codexBody()));
      for (const r of await Promise.all(batch)) expect(r.status).toBe(201);
    }
    expect(srv.registry!.size).toBe(1_101);
    expect((await hit(srv.base, 'GET', `/api/permissions/${id}/wait?timeout=0.1`, { [REMOTE]: GATEWAY })).status).toBe(403);
    expect((await hit(srv.base, 'GET', `/api/permissions/${id}/wait?timeout=0.1`, {})).status).toBe(403);
    let n = nonceAt();
    expect(await hit(srv.base, 'GET', `/api/permissions/${id}/wait?timeout=0.1`, { [REMOTE]: GATEWAY, ...signed(n) })).toMatchObject({
      status: 200,
      json: { status: 'pending' },
      proof: keyProof(KEY, 'server', n),
    });
    expect(srv.registry!.decide(rawId, { behavior: 'deny' })).toBe('ok');
    // Decided and not delivered yet: still Codex's request, still only with the proof.
    expect((await hit(srv.base, 'GET', `/api/permissions/${id}/wait?timeout=0.1`, { [REMOTE]: GATEWAY })).status).toBe(403);
    n = nonceAt();
    expect(await hit(srv.base, 'GET', `/api/permissions/${id}/wait?timeout=0.1`, { [REMOTE]: GATEWAY, ...signed(n) })).toMatchObject({
      status: 200,
      json: { status: 'decided', behavior: 'deny' },
      proof: keyProof(KEY, 'server', n),
    });
  }, 30_000);

  it("outside Docker: from another computer 403 even with proof; through the loopback without proof (older hook) it counts, without the server's proof", async () => {
    srv = await serve();
    expect((await hit(srv.base, 'POST', '/api/permissions', { [REMOTE]: '192.0.2.20', ...signed(nonceAt()) }, codexBody())).status).toBe(403);
    expect(srv.registry!.size).toBe(0);
    expect(await hit(srv.base, 'POST', '/api/permissions', {}, codexBody())).toMatchObject({ status: 201, proof: undefined });
  });
});

describe('Codex hook.mjs (functions)', () => {
  it('readConfig: file, HABBLAUD_PORT fallback, defaults and wait limits', () => {
    expect(hook.readConfig({ HOME: home })).toEqual({ port: 4747, waitMs: 25_000 });
    expect(hook.readConfig({ HOME: home, HABBLAUD_PORT: '4851' })).toEqual({ port: 4851, waitMs: 25_000 });
    writeConfig({ port: 4900, permissionTimeoutS: 60 });
    expect(hook.readConfig({ HOME: home, HABBLAUD_PORT: '4851' })).toEqual({ port: 4900, waitMs: 60_000 });
    writeConfig({ port: 'x', permissionTimeoutS: 1 });
    expect(hook.readConfig({ HOME: home })).toEqual({ port: 4747, waitMs: 5_000 });
    writeConfig({ permissionTimeoutS: 999 });
    expect(hook.readConfig({ HOME: home })).toEqual({ port: 4747, waitMs: 120_000 });
    writeFileSync(join(home, '.habblaud', 'codex-hook.json'), '{ broken');
    expect(hook.readConfig({ HOME: home })).toEqual({ port: 4747, waitMs: 25_000 });
  });

  it.skipIf(process.platform === 'win32')("readKey: only a regular file of ours, 0600 or 0640; never a link, a too-open mode or someone else's", () => {
    expect(hook.readKey({ HOME: home })).toEqual(KEY);
    writeKey(KEY, 0o640);
    expect(hook.readKey({ HOME: home })).toEqual(KEY);
    writeKey(KEY, 0o400);
    expect(hook.readKey({ HOME: home })).toEqual(KEY);
    for (const mode of [0o644, 0o604, 0o660, 0o650, 0o666]) {
      writeKey(KEY, mode);
      expect(hook.readKey({ HOME: home }), mode.toString(8)).toBeUndefined();
    }
    const file = writeKey(KEY);
    const real = join(tmp.dir, 'elsewhere.key');
    writeFileSync(real, KEY, { mode: 0o600 });
    rmSync(file);
    symlinkSync(real, file);
    expect(hook.readKey({ HOME: home })).toBeUndefined();
    writeKey(KEY);
    vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1);
    try {
      expect(hook.readKey({ HOME: home })).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.skipIf(process.platform === 'win32' || !hasMkfifo)('readKey: a FIFO in place of the key is refused at once (never waits for a writer)', () => {
    const file = join(home, '.habblaud', 'codex-hook.key');
    rmSync(file);
    execFileSync('mkfifo', ['-m', '600', file]);
    const t0 = Date.now();
    expect(hook.readKey({ HOME: home })).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it.skipIf(process.platform === 'win32')('readKey without O_NOFOLLOW / O_NONBLOCK (as on Windows): no crash, and lstat still refuses a link, a FIFO and a huge file', () => {
    const noFlags = { O_RDONLY: constants.O_RDONLY };
    expect(hook.readKey({ HOME: home }, noFlags)).toEqual(KEY);
    expect(hook.readKey({ HOME: home }, {})).toEqual(KEY);
    // A link to a perfectly good key of ours: refused by lstat, before any open that would follow it.
    const file = writeKey(KEY);
    const real = join(tmp.dir, 'elsewhere.key');
    writeFileSync(real, KEY, { mode: 0o600 });
    chmodSync(real, 0o600);
    rmSync(file);
    symlinkSync(real, file);
    expect(hook.readKey({ HOME: home }, noFlags)).toBeUndefined();
    rmSync(file);
    if (hasMkfifo) {
      execFileSync('mkfifo', ['-m', '600', file]);
      const t0 = Date.now();
      expect(hook.readKey({ HOME: home }, noFlags)).toBeUndefined();
      expect(Date.now() - t0).toBeLessThan(1_000);
      rmSync(file);
    }
    writeFileSync(file, Buffer.alloc(16 * 1024 * 1024, 1), { mode: 0o600 });
    expect(hook.readKey({ HOME: home }, noFlags)).toBeUndefined();
  });

  it('readKey: a huge file is refused by its size, without being read', () => {
    const file = writeKey(Buffer.alloc(32, 9));
    writeFileSync(file, Buffer.alloc(16 * 1024 * 1024, 1));
    const t0 = Date.now();
    expect(hook.readKey({ HOME: home })).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('readKey/keyProof/provesServer: only a 32-byte key; the same proof as the server; only the server proof for this nonce', () => {
    expect(hook.readKey({ HOME: home })).toEqual(KEY);
    writeKey(randomBytes(31));
    expect(hook.readKey({ HOME: home })).toBeUndefined();
    expect(hook.readKey({ HOME: join(tmp.dir, 'no-habblaud') })).toBeUndefined();
    const n = nonceAt();
    expect(hook.keyProof(KEY, 'hook', n)).toBe(keyProof(KEY, 'hook', n));
    expect(hook.keyProof(KEY, 'server', n)).toBe(keyProof(KEY, 'server', n));
    expect(hook.provesServer(KEY, n, keyProof(KEY, 'server', n))).toBe(true);
    for (const bad of [undefined, '', 'zz', keyProof(KEY, 'hook', n), keyProof(OTHER_KEY, 'server', n), keyProof(KEY, 'server', nonceAt()), keyProof(KEY, 'server', n).toUpperCase(), ['a']]) {
      expect(hook.provesServer(KEY, n, bad), String(bad)).toBe(false);
    }
  });

  it('codexHomeOf/accountOf: CODEX_HOME (with ~), transcript_path (sessions/ or archived_sessions/) and ~/.codex', () => {
    // resolve/join like the hook: on Windows, with the drive letter and `\`.
    expect(hook.codexHomeOf({ HOME: '/u', CODEX_HOME: '~/.codex-b/' }, {})).toBe(resolve('/u/.codex-b'));
    expect(hook.codexHomeOf({ HOME: '/u' }, { transcript_path: `/x/.codex-c/sessions/2026/10/09/rollout-a-${CODEX_THREAD}.jsonl` })).toBe(resolve('/x/.codex-c'));
    expect(hook.codexHomeOf({ HOME: '/u' }, { transcript_path: `/x/.codex-d/archived_sessions/rollout-a.jsonl` })).toBe(resolve('/x/.codex-d'));
    expect(hook.codexHomeOf({ HOME: '/u' }, { transcript_path: 'relative/sessions/2026/10/09/r.jsonl' })).toBe(join('/u', '.codex'));
    expect(hook.codexHomeOf({ HOME: '/u' }, { transcript_path: null })).toBe(join('/u', '.codex'));
    expect(hook.accountOf('/u/.codex')).toBe('.codex');
  });

  it('permissionBody: provider codex, account and only what Habblaud uses', () => {
    const body = hook.permissionBody(permission({ agent_id: 'child', agent_type: 'worker', tool_input: { command: 'y'.repeat(20_000) } }), '.codex', '/u/.codex', 25_000);
    expect(Object.keys(body).sort()).toEqual(['account', 'agent_id', 'agent_type', 'codexHome', 'cwd', 'provider', 'session_id', 'timeout_ms', 'tool_input', 'tool_name', 'turn_id']);
    expect(body).toMatchObject({ provider: 'codex', account: '.codex', codexHome: '/u/.codex', session_id: CODEX_THREAD, tool_name: 'Bash', timeout_ms: 25_000 });
    expect((body.tool_input as { command: string }).command.length).toBe(8_000);
    // A long command is sent as its exact first characters (the card must match the transcript).
    const command = `printf '%s' ${'a'.repeat(10_000)}`;
    const exact = hook.permissionBody(permission({ tool_input: { command } }), '.codex', '/u/.codex', 25_000);
    expect((exact.tool_input as { command: string }).command).toBe(command.slice(0, 8_000));
    expect(JSON.stringify(hook.eventBody(codexEvent('Stop'), '.codex', '/u/.codex'))).toContain('"hook_event_name":"Stop"');
  });

  it('decisionOutput: only allow and deny (+message); never updatedInput, updatedPermissions or interrupt', () => {
    const allow = hook.decisionOutput({ status: 'decided', behavior: 'allow', suggestion: 0 });
    expect(allow).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
    expect(hook.decisionOutput({ status: 'decided', behavior: 'deny', interrupt: true })).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'Denied by the user in Habblaud.' } },
    });
    expect(hook.decisionOutput({ status: 'decided', behavior: 'answer', answers: [] })).toBeUndefined();
    expect(hook.decisionOutput({ status: 'released', reason: 'terminal' })).toBeUndefined();
    expect(hook.decisionOutput({ status: 'pending' })).toBeUndefined();
    expect(hook.decisionOutput(undefined)).toBeUndefined();
  });
});
