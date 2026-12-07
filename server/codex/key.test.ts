// Local key of the Codex hook (codex/key.ts): a 32-byte file in <dir>/codex-hook.key (created with mode 0600 only with
// create), its mode put back on a key of ours (also one left unreadable), never touching a file of another size or of
// another owner; the HMAC proof per role and the nonce checker (age, reuse, proof in constant time). Synthetic keys.
import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../test/fixtures';
import { createProofChecker, HOOK_KEY_FILE, keyProof, loadHookKey, NONCE_HEADER, NONCE_MAX_AGE_MS, PROOF_HEADER, readHookKey } from './key';

const KEY = Buffer.alloc(32, 1);
const OTHER = Buffer.alloc(32, 2);
const HEX = '0123456789abcdef0123456789abcdef';
const T0 = 1_700_000_000_000;
const nonceAt = (at: number, hex = HEX) => `${at}.${hex}`;
const noModes = process.platform === 'win32';
const hasMkfifo = (() => {
  try {
    execFileSync('sh', ['-c', 'command -v mkfifo'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const c of cleanups.splice(0)) c();
});

function dir(): string {
  const tmp = tempDir();
  cleanups.push(tmp.cleanup);
  return join(tmp.dir, '.habblaud');
}

function keyFile(d: string, content: Buffer = KEY, mode = 0o600): string {
  mkdirSync(d, { recursive: true });
  const file = join(d, HOOK_KEY_FILE);
  writeFileSync(file, content, { mode });
  chmodSync(file, mode);
  return file;
}

const modeOf = (file: string) => statSync(file).mode & 0o777;

describe('loadHookKey', () => {
  it('without create: missing = undefined and nothing is created; with create: creates the folder and 32 random bytes, and reads the same again', () => {
    const d = dir();
    expect(loadHookKey(d)).toBeUndefined();
    expect(readHookKey(d)).toEqual({ file: join(d, HOOK_KEY_FILE), problem: 'missing' });
    expect(() => statSync(d)).toThrow();
    const key = loadHookKey(d, { create: true });
    expect(key).toBeInstanceOf(Buffer);
    expect(key).toHaveLength(32);
    expect(readFileSync(join(d, HOOK_KEY_FILE)).equals(key!)).toBe(true);
    expect(loadHookKey(d)!.equals(key!)).toBe(true);
    expect(loadHookKey(d, { create: true })!.equals(key!)).toBe(true);
    const other = dir();
    expect(loadHookKey(other, { create: true })!.equals(key!)).toBe(false);
  });

  it.skipIf(noModes)('creates the file with mode 0600, in a folder only you can open (0700)', () => {
    const d = dir();
    loadHookKey(d, { create: true });
    expect(modeOf(join(d, HOOK_KEY_FILE))).toBe(0o600);
    expect(modeOf(d)).toBe(0o700);
  });

  it.skipIf(noModes)('with mode 0640, the created key is born 0640', () => {
    const d = dir();
    loadHookKey(d, { create: true, mode: 0o640 });
    expect(modeOf(join(d, HOOK_KEY_FILE))).toBe(0o640);
  });

  it('a file of the wrong size (empty, text, 33 bytes) or a folder in its place: undefined, "invalid", and never overwritten, not even with create', () => {
    const d = dir();
    const file = keyFile(d, Buffer.alloc(0));
    for (const bad of [Buffer.alloc(0), Buffer.from('a'.repeat(64)), Buffer.alloc(33, 3)]) {
      writeFileSync(file, bad);
      expect(loadHookKey(d)).toBeUndefined();
      expect(readHookKey(d, { create: true })).toEqual({ file, problem: 'invalid' });
      expect(readFileSync(file).equals(bad)).toBe(true);
    }
    const d2 = dir();
    mkdirSync(join(d2, HOOK_KEY_FILE), { recursive: true });
    expect(readHookKey(d2, { create: true }).problem).toBe('invalid');
    expect(statSync(join(d2, HOOK_KEY_FILE)).isDirectory()).toBe(true);
  });

  it.skipIf(noModes)('a file of the wrong size keeps its mode (it is not ours to fix)', () => {
    const d = dir();
    const file = keyFile(d, Buffer.alloc(33, 3), 0o644);
    expect(loadHookKey(d, { create: true })).toBeUndefined();
    expect(modeOf(file)).toBe(0o644);
  });

  it('reads the 32-byte key another process (docker:up) wrote', () => {
    const d = dir();
    keyFile(d);
    expect(loadHookKey(d)!.equals(KEY)).toBe(true);
  });

  it.skipIf(noModes)('existing key of ours with another mode: put back to the one asked for (0644 → 0600; 0666 → 0640; 0600 ↔ 0640)', () => {
    const d = dir();
    const file = keyFile(d, KEY, 0o644);
    expect(loadHookKey(d)!.equals(KEY)).toBe(true);
    expect(modeOf(file)).toBe(0o600);
    chmodSync(file, 0o666);
    expect(loadHookKey(d, { mode: 0o640 })!.equals(KEY)).toBe(true);
    expect(modeOf(file)).toBe(0o640);
    // Asking 0640 on a 0600 key gives the group read (docker:up, for the container); 0600 takes it away again.
    chmodSync(file, 0o600);
    loadHookKey(d, { create: true, mode: 0o640 });
    expect(modeOf(file)).toBe(0o640);
    loadHookKey(d);
    expect(modeOf(file)).toBe(0o600);
  });

  it.skipIf(noModes)('key of ours left unreadable by its mode (0000, 0200): the mode is fixed first, then the key is read', () => {
    const d = dir();
    const file = keyFile(d, KEY, 0o000);
    expect(loadHookKey(d)!.equals(KEY)).toBe(true);
    expect(modeOf(file)).toBe(0o600);
    chmodSync(file, 0o200);
    expect(loadHookKey(d, { create: true, mode: 0o640 })!.equals(KEY)).toBe(true);
    expect(modeOf(file)).toBe(0o640);
  });

  it.skipIf(noModes)('repair: false never changes the mode (the key mounted read-only in the container)', () => {
    const d = dir();
    const file = keyFile(d, KEY, 0o644);
    expect(loadHookKey(d, { repair: false })!.equals(KEY)).toBe(true);
    expect(modeOf(file)).toBe(0o644);
  });

  it.skipIf(noModes)('a key owned by someone else is refused ("insecure") and left as it is', () => {
    const d = dir();
    const file = keyFile(d, KEY, 0o644);
    const me = process.getuid!();
    // The file is "someone else's" for this process.
    vi.spyOn(process, 'getuid').mockReturnValue(me + 1);
    expect(readHookKey(d, { create: true })).toEqual({ file, problem: 'insecure' });
    expect(modeOf(file)).toBe(0o644);
    expect(readFileSync(file).equals(KEY)).toBe(true);
    // In the container (repair: false) the owner and the mode are the host's: the key is read.
    expect(loadHookKey(d, { repair: false })!.equals(KEY)).toBe(true);
  });

  it.skipIf(noModes)('a symlink in place of the key is refused ("insecure"), even pointing at a valid key of ours, and never replaced', () => {
    const d = dir();
    const real = keyFile(join(d, 'elsewhere'), KEY, 0o644);
    const file = join(d, HOOK_KEY_FILE);
    symlinkSync(real, file);
    expect(readHookKey(d, { create: true })).toEqual({ file, problem: 'insecure' });
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    // The target was not touched (no chmod through the link).
    expect(modeOf(real)).toBe(0o644);
  });

  it.skipIf(noModes || !hasMkfifo)('a FIFO in place of the key: refused at once, without waiting for a writer', () => {
    const d = dir();
    mkdirSync(d, { recursive: true });
    const file = join(d, HOOK_KEY_FILE);
    execFileSync('mkfifo', [file]);
    expect(readHookKey(d, { create: true })).toEqual({ file, problem: 'invalid' });
  });
});

describe('keyProof and headers', () => {
  it('HMAC-SHA256(key, "<role>:<nonce>") in hex; different roles and keys give different proofs', () => {
    const n = nonceAt(T0, '0'.repeat(32));
    expect(keyProof(KEY, 'hook', n)).toBe('a1c8a95d89542ee151ef9c96f726801afec7174eee93c2d090cb50290115caff');
    expect(keyProof(KEY, 'server', n)).toBe('3c6e17653b284617eb15138e0c66fa903b5653a71d0242b6801907158dd9843d');
    expect(keyProof(OTHER, 'hook', n)).not.toBe(keyProof(KEY, 'hook', n));
    expect([HOOK_KEY_FILE, PROOF_HEADER, NONCE_HEADER, NONCE_MAX_AGE_MS]).toEqual(['codex-hook.key', 'x-habblaud-proof', 'x-habblaud-nonce', 60_000]);
  });
});

describe('createProofChecker', () => {
  function checker(start = T0) {
    const clock = { now: start };
    return { clock, check: createProofChecker(KEY, () => clock.now) };
  }

  it('accepts the hook proof only once; role "server", another key, no key or something missing: refuses', () => {
    const { check } = checker();
    const n = nonceAt(T0);
    expect(check(n, keyProof(KEY, 'server', n))).toBe(false);
    expect(check(n, keyProof(OTHER, 'hook', n))).toBe(false);
    expect(check(n, undefined)).toBe(false);
    expect(check(undefined, keyProof(KEY, 'hook', n))).toBe(false);
    // The refusals above don't burn the nonce: the right proof still passes, but only once.
    expect(check(n, keyProof(KEY, 'hook', n))).toBe(true);
    expect(check(n, keyProof(KEY, 'hook', n))).toBe(false);
    expect(createProofChecker(undefined, () => T0)(n, keyProof(KEY, 'hook', n))).toBe(false);
  });

  it('nonce or proof out of format: refuses (uppercase, short hex, no dot, proof with trailing junk)', () => {
    const { check } = checker();
    const ok = nonceAt(T0);
    for (const n of [`${T0}.${HEX.toUpperCase()}`, `${T0}.${HEX.slice(2)}`, `${T0}${HEX}`, `x${T0}.${HEX}`, `${T0}.${HEX}\n`, '']) {
      expect(check(n, keyProof(KEY, 'hook', n)), JSON.stringify(n)).toBe(false);
    }
    const proof = keyProof(KEY, 'hook', ok);
    for (const p of [proof.toUpperCase(), `${proof}00`, proof.slice(0, 62), `${proof.slice(0, 62)}zz`, '']) {
      expect(check(ok, p), p).toBe(false);
    }
    expect(check(ok, proof)).toBe(true);
  });

  it('age: valid up to NONCE_MAX_AGE_MS backwards or forwards (Docker clock), never beyond', () => {
    const { check } = checker();
    for (const [at, ok] of [
      [T0 - NONCE_MAX_AGE_MS, true],
      [T0 - NONCE_MAX_AGE_MS - 1, false],
      [T0 + NONCE_MAX_AGE_MS, true],
      [T0 + NONCE_MAX_AGE_MS + 1, false],
    ] as const) {
      const n = nonceAt(at);
      expect(check(n, keyProof(KEY, 'hook', n)), String(at - T0)).toBe(ok);
    }
  });

  it('reuse: an accepted nonce is kept until its age passes the limit (by the nonce timestamp, not by its arrival)', () => {
    const { clock, check } = checker();
    const now = nonceAt(T0);
    const future = nonceAt(T0 + 30_000, 'f'.repeat(32));
    expect(check(now, keyProof(KEY, 'hook', now))).toBe(true);
    expect(check(future, keyProof(KEY, 'hook', future))).toBe(true);
    // At the edge of the window the T0 nonce still has a valid age: still kept, and the replay is refused.
    clock.now = T0 + NONCE_MAX_AGE_MS;
    expect(check(now, keyProof(KEY, 'hook', now))).toBe(false);
    // 80 s after arriving, the "future" nonce is only 50 s old: still kept.
    clock.now = T0 + 80_000;
    expect(check(future, keyProof(KEY, 'hook', future))).toBe(false);
    clock.now = T0 + 30_000 + NONCE_MAX_AGE_MS + 1;
    expect(check(future, keyProof(KEY, 'hook', future))).toBe(false);
    // A new nonce still passes after the pruning.
    const fresh = nonceAt(clock.now, 'a'.repeat(32));
    expect(check(fresh, keyProof(KEY, 'hook', fresh))).toBe(true);
  });
});

describe('readHookKey: a new short file (another process still writing the key in place)', () => {
  /** A short, new key file of ours (0600), as a creation in place leaves it mid-write. */
  function shortKey(d: string, bytes = 10): string {
    return keyFile(d, KEY.subarray(0, bytes));
  }

  it('is read again for a short while: a writer that finishes during the wait gives the whole key', async () => {
    const d = dir();
    const file = shortKey(d);
    // The writer runs in its own thread: the wait (a blocking sleep) doesn't stop it.
    const writer = new Worker(
      `const { workerData, parentPort } = require('node:worker_threads');
       const fs = require('node:fs');
       parentPort.postMessage('ready');
       setTimeout(() => { fs.appendFileSync(workerData.file, Buffer.from(workerData.rest, 'hex')); parentPort.postMessage('done'); }, 60);`,
      { eval: true, workerData: { file, rest: KEY.subarray(10).toString('hex') } },
    );
    const done = new Promise((ok) => writer.on('message', (m) => m === 'done' && ok(m)));
    await new Promise((ok) => writer.once('message', ok));
    const r = readHookKey(d);
    await done;
    await writer.terminate();
    expect(r.key).toEqual(KEY);
  });

  it('a short file that stays short is still refused, after a bounded wait', () => {
    const d = dir();
    const file = shortKey(d);
    const t0 = Date.now();
    expect(readHookKey(d, { create: true }).problem).toBe('invalid');
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(150);
    expect(took).toBeLessThan(1_000);
    expect(readFileSync(file)).toEqual(KEY.subarray(0, 10));
  });

  it('an old short file, or one that is too long, is refused at once', () => {
    const d = dir();
    const file = shortKey(d);
    const old = new Date(Date.now() - 60_000);
    utimesSync(file, old, old);
    let t0 = Date.now();
    expect(readHookKey(d).problem).toBe('invalid');
    expect(Date.now() - t0).toBeLessThan(100);
    keyFile(d, Buffer.alloc(40, 3));
    t0 = Date.now();
    expect(readHookKey(d).problem).toBe('invalid');
    expect(Date.now() - t0).toBeLessThan(100);
  });
});
