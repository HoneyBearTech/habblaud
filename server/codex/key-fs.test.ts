// Local key of the Codex hook (codex/key.ts) with node:fs partly faked: a chmod that fails is never ignored (the key
// is refused), and creating the key publishes it atomically, so a starter that loses the race reads the winner's
// whole key and never overwrites it. Synthetic keys, temporary folders.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../test/fixtures';
import { HOOK_KEY_FILE, readHookKey } from './key';

const faults = vi.hoisted(() => ({ chmod: false, beforeLink: undefined as undefined | (() => void) }));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const chmodSync: typeof fs.chmodSync = (path, mode) => {
    if (faults.chmod) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    return fs.chmodSync(path, mode);
  };
  const linkSync: typeof fs.linkSync = (existing, target) => {
    faults.beforeLink?.();
    return fs.linkSync(existing, target);
  };
  return { ...fs, default: { ...fs, chmodSync, linkSync }, chmodSync, linkSync };
});

const KEY = Buffer.alloc(32, 1);
const noModes = process.platform === 'win32';

const cleanups: Array<() => void> = [];
afterEach(() => {
  faults.chmod = false;
  faults.beforeLink = undefined;
  for (const c of cleanups.splice(0)) c();
});

function dir(): string {
  const tmp = tempDir();
  cleanups.push(tmp.cleanup);
  return join(tmp.dir, '.habblaud');
}

describe('readHookKey: chmod that fails', () => {
  it.skipIf(noModes)('a key of ours with a too-open mode whose chmod fails is refused ("insecure"), not used', async () => {
    const d = dir();
    readHookKey(d, { create: true });
    const file = join(d, HOOK_KEY_FILE);
    (await vi.importActual<typeof import('node:fs')>('node:fs')).chmodSync(file, 0o644);
    faults.chmod = true;
    expect(readHookKey(d)).toEqual({ file, problem: 'insecure' });
    expect(statSync(file).mode & 0o777).toBe(0o644);
    // Once the chmod works, the key is fixed and read.
    faults.chmod = false;
    expect(readHookKey(d).key).toHaveLength(32);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.skipIf(noModes)('asking 0640 when the chmod fails: refused, the key stays 0600', () => {
    const d = dir();
    readHookKey(d, { create: true });
    faults.chmod = true;
    expect(readHookKey(d, { mode: 0o640 }).problem).toBe('insecure');
    expect(statSync(join(d, HOOK_KEY_FILE)).mode & 0o777).toBe(0o600);
  });
});

describe('readHookKey: creating the key atomically', () => {
  it("the starter that loses the race reads the winner's whole key, never overwrites it, and leaves no temporary file", () => {
    const d = dir();
    const file = join(d, HOOK_KEY_FILE);
    // Another starter publishes its key right before this one links its own.
    faults.beforeLink = () => {
      faults.beforeLink = undefined;
      writeFileSync(file, KEY, { mode: 0o600, flag: 'wx' });
    };
    const r = readHookKey(d, { create: true });
    expect(r).toEqual({ file, key: KEY });
    expect(readFileSync(file).equals(KEY)).toBe(true);
    expect(readdirSync(d)).toEqual([HOOK_KEY_FILE]);
  });

  it('the winner: the final file appears whole (32 bytes, 0600) and the temporary file is gone', () => {
    const d = dir();
    const file = join(d, HOOK_KEY_FILE);
    let seenBeforeLink: string[] = [];
    faults.beforeLink = () => {
      seenBeforeLink = readdirSync(d);
    };
    const r = readHookKey(d, { create: true });
    expect(r.key).toHaveLength(32);
    // Before the link, only the temporary file existed: the final name never shows a half-written key.
    expect(seenBeforeLink).toHaveLength(1);
    expect(seenBeforeLink[0]).toMatch(/^\.codex-hook\.key\..+\.tmp$/);
    expect(readFileSync(file).equals(r.key!)).toBe(true);
    if (!noModes) expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(d)).toEqual([HOOK_KEY_FILE]);
  });
});
