// Local key of the Codex hook (codex/key.ts) with node:fs partly faked: a chmod that fails is never ignored (the key
// is refused), and creating the key publishes it atomically, so a starter that loses the race reads the winner's
// whole key and never overwrites it; a temporary file that can't be removed doesn't stop the start, and a filesystem
// without hard links gets the key created in place. Synthetic keys, temporary folders.
import { appendFileSync, chmodSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../test/fixtures';
import { HOOK_KEY_FILE, readHookKey, startupHookKey } from './key';

const faults = vi.hoisted(() => ({
  chmod: false,
  beforeLink: undefined as undefined | (() => void),
  /** Error code link() fails with. */
  link: undefined as undefined | string,
  /** rm of the temporary file is denied. */
  rmTmp: false,
  /** The write (1 = the first writeSync call, 2 = the second...) that fails with ENOSPC. */
  failWrite: 0,
  writes: 0,
  /** Runs before each lstat of a path (to change the file between two steps of the reader). */
  beforeLstat: undefined as undefined | ((path: string) => void),
}));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const chmodSync: typeof fs.chmodSync = (path, mode) => {
    if (faults.chmod) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    return fs.chmodSync(path, mode);
  };
  const linkSync: typeof fs.linkSync = (existing, target) => {
    faults.beforeLink?.();
    if (faults.link) throw Object.assign(new Error(`link failed (${faults.link})`), { code: faults.link });
    return fs.linkSync(existing, target);
  };
  const rmSync: typeof fs.rmSync = (path, opts) => {
    if (faults.rmTmp && String(path).endsWith('.tmp')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return fs.rmSync(path, opts);
  };
  const writeSync = ((...args: Parameters<typeof fs.writeSync>) => {
    faults.writes += 1;
    if (faults.writes === faults.failWrite) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    return (fs.writeSync as (...a: unknown[]) => number)(...args);
  }) as typeof fs.writeSync;
  const lstatSync = ((path: Parameters<typeof fs.lstatSync>[0], opts?: Parameters<typeof fs.lstatSync>[1]) => {
    faults.beforeLstat?.(String(path));
    return fs.lstatSync(path, opts);
  }) as typeof fs.lstatSync;
  return {
    ...fs,
    default: { ...fs, chmodSync, linkSync, rmSync, writeSync, lstatSync },
    chmodSync,
    linkSync,
    rmSync,
    writeSync,
    lstatSync,
  };
});

const KEY = Buffer.alloc(32, 1);
const noModes = process.platform === 'win32';

const cleanups: Array<() => void> = [];
afterEach(() => {
  faults.chmod = false;
  faults.beforeLink = undefined;
  faults.link = undefined;
  faults.rmTmp = false;
  faults.failWrite = 0;
  faults.writes = 0;
  faults.beforeLstat = undefined;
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

describe('creating the key: clean-up and filesystems without hard links', () => {
  it('a temporary file that can\'t be removed: startup still returns the key, with a warning naming the file', () => {
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    faults.rmTmp = true;
    const r = startupHookKey({ codex: true, inDocker: false, home: tmp.dir, env: {} });
    expect(r.key).toHaveLength(32);
    const d = join(tmp.dir, '.habblaud');
    const left = readdirSync(d).filter((n) => n.endsWith('.tmp'));
    expect(left).toHaveLength(1);
    expect(r.warning).toContain(join(d, left[0]));
    // The published key is the one read next time.
    faults.rmTmp = false;
    expect(readHookKey(d).key!.equals(r.key!)).toBe(true);
  });

  it.each(['EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'EXDEV', 'ENOSYS'])('link() failing with %s: the key is created in place (0600, 32 bytes) and read', (code) => {
    const d = dir();
    faults.link = code;
    const r = readHookKey(d, { create: true });
    expect(r.key).toHaveLength(32);
    expect(r.createError).toBeUndefined();
    const file = join(d, HOOK_KEY_FILE);
    expect(readFileSync(file).equals(r.key!)).toBe(true);
    if (!noModes) expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(d)).toEqual([HOOK_KEY_FILE]);
    // Created in place, never overwritten: a second start reads the same key.
    expect(readHookKey(d, { create: true }).key!.equals(r.key!)).toBe(true);
  });

  it('link() failing for another reason: no key, and the startup warning names the error code', () => {
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    faults.link = 'EIO';
    const r = startupHookKey({ codex: true, inDocker: false, home: tmp.dir, env: {} });
    expect(r.key).toBeUndefined();
    expect(r.warning).toContain('(EIO)');
    expect(readdirSync(join(tmp.dir, '.habblaud'))).toEqual([]);
  });
});

describe('creating the key: a write that fails', () => {
  it('writing the temporary file fails (ENOSPC): the temporary file is removed, no key, the code is reported', () => {
    const d = dir();
    faults.failWrite = 1;
    const r = readHookKey(d, { create: true });
    expect(r).toMatchObject({ problem: 'missing', createError: 'ENOSPC' });
    expect(r.key).toBeUndefined();
    expect(readdirSync(d)).toEqual([]);
  });

  it('without hard links, writing the key in place fails (ENOSPC): neither the key file nor the temporary file is left', () => {
    const d = dir();
    faults.link = 'EOPNOTSUPP';
    faults.failWrite = 2;
    const r = readHookKey(d, { create: true });
    expect(r).toMatchObject({ problem: 'missing', createError: 'ENOSPC' });
    expect(readdirSync(d)).toEqual([]);
    // The next start creates it normally.
    faults.failWrite = 0;
    expect(readHookKey(d, { create: true }).key).toHaveLength(32);
  });
});

describe('reading a new short key: the order of the checks', () => {
  it('a writer that finishes between the first read and the freshness check is accepted (read again after the check)', () => {
    const d = dir();
    readHookKey(d, { create: true });
    const file = join(d, HOOK_KEY_FILE);
    writeFileSync(file, KEY.subarray(0, 10));
    if (!noModes) chmodSync(file, 0o600);
    let lstats = 0;
    faults.beforeLstat = (p) => {
      if (p !== file) return;
      lstats += 1;
      // 1st lstat: the reader sees 10 bytes. 2nd: the freshness check; the writer finishes just before it.
      if (lstats === 2) appendFileSync(file, KEY.subarray(10));
    };
    const r = readHookKey(d);
    expect(lstats).toBeGreaterThanOrEqual(3);
    expect(r.key).toEqual(KEY);
  });
});
