// Local key of the Codex hook: a 32-byte secret in ~/.habblaud/codex-hook.key, the folder of the codex-hook.json the
// hook already reads (outside CODEX_HOME). Outside Docker the server creates the key if it is missing; in Docker,
// docker:up creates it on the host and mounts only that file, read-only, in the container (HABBLAUD_CODEX_HOOK_KEY).
// Every call of the hook carries a one-time number (nonce, `<epoch ms>.<16 bytes hex>`) and its HMAC proof; the
// server checks age, reuse and proof (in constant time) and answers with its own proof of the same nonce, so the hook
// knows it is talking to the Habblaud of this computer, and not to whoever took the port. Nothing here throws.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tr } from '../../shared/i18n';

export const HOOK_KEY_FILE = 'codex-hook.key';
export const PROOF_HEADER = 'x-habblaud-proof';
export const NONCE_HEADER = 'x-habblaud-nonce';
/** Nonce = `<epoch ms>.<16 bytes hex>`; it counts for NONCE_MAX_AGE_MS and only once. */
export const NONCE_MAX_AGE_MS = 60_000;

const KEY_BYTES = 32;
const NONCE_RE = /^(\d{1,16})\.[0-9a-f]{32}$/;
const PROOF_RE = /^[0-9a-f]{64}$/;

/**
 * Why there is no key: `missing` = no file (and none was created); `invalid` = something that is not a 32-byte file
 * (it is never overwritten: someone has to delete it); `unreadable` = a key file that couldn't be read or created.
 */
export type HookKeyProblem = 'missing' | 'invalid' | 'unreadable';

export interface HookKeyResult {
  /** `<dir>/codex-hook.key`. */
  file: string;
  key?: Buffer;
  problem?: HookKeyProblem;
}

/** The key in `file`: a Buffer only with exactly 32 bytes; 'invalid' with another size; undefined if unreadable. */
function readKey(file: string): Buffer | 'invalid' | undefined {
  try {
    const key = readFileSync(file);
    return key.length === KEY_BYTES ? key : 'invalid';
  } catch (err) {
    return (err as { code?: unknown }).code === 'EISDIR' ? 'invalid' : undefined;
  }
}

/**
 * Leaves the key with exactly `mode`, if it is a regular file (not a symlink) owned by the user of this process
 * (outside Windows, where the mode says nothing): fixes an older, more open key (0644), gives or takes the group's
 * read (0640 from docker:up, for the container) and makes readable again a key of ours whose mode was wrong (0000).
 * A key owned by someone else (the one mounted in the container) stays as it is.
 */
function fixMode(file: string, mode: number): void {
  try {
    const st = lstatSync(file);
    if (st.isFile() && st.uid === process.getuid?.() && (st.mode & 0o777) !== mode) chmodSync(file, mode);
  } catch {
    // No stat or no chmod: the key stays as it is.
  }
}

/**
 * Reads `<dir>/codex-hook.key` (32 bytes). create=true creates it (random) if it is missing, in a folder created only
 * for you (0700). mode: the key's mode (0600; 0640 when the group needs to read it, on Linux without Docker Desktop),
 * applied also to an existing key of ours, before reading it (so a key of ours left unreadable, 0000, is read again).
 * repair=false never changes the mode (the key mounted read-only in the container).
 * dir = `~/.habblaud` on the host; in Docker, the folder of the mounted file (`HABBLAUD_CODEX_HOOK_KEY`).
 * Anything that is not a 32-byte file is never overwritten, not even with create: it stays invalid until someone
 * deletes it.
 */
export function readHookKey(dir: string, opts: { create?: boolean; mode?: number; repair?: boolean } = {}): HookKeyResult {
  const file = join(dir, HOOK_KEY_FILE);
  const mode = opts.mode ?? 0o600;
  const repair = opts.repair ?? true;
  let exists = true;
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size !== KEY_BYTES) return { file, problem: 'invalid' };
  } catch (err) {
    if ((err as { code?: unknown }).code !== 'ENOENT') return { file, problem: 'unreadable' };
    exists = false;
  }
  if (exists) {
    if (repair) fixMode(file, mode);
    const key = readKey(file);
    return typeof key === 'string' || !key ? { file, problem: key ?? 'unreadable' } : { file, key };
  }
  if (!opts.create) return { file, problem: 'missing' };
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fresh = randomBytes(KEY_BYTES);
    // 'wx': only creates; if another process (the server or docker:up) created it in the meantime, theirs counts.
    writeFileSync(file, fresh, { mode, flag: 'wx' });
    // The umask may have taken the group's read from 0640.
    fixMode(file, mode);
    return { file, key: fresh };
  } catch {
    const key = readKey(file);
    return typeof key === 'string' || !key ? { file, problem: key ?? 'unreadable' } : { file, key };
  }
}

/** The key of readHookKey, or undefined (missing, invalid or unreadable). */
export function loadHookKey(dir: string, opts: { create?: boolean; mode?: number; repair?: boolean } = {}): Buffer | undefined {
  return readHookKey(dir, opts).key;
}

/** Environment variable with the path of the key mounted in the container (docker:up). */
export const HOOK_KEY_ENV = 'HABBLAUD_CODEX_HOOK_KEY';

/**
 * The key at server start. Only with Codex in the office (`codex`): without it, nothing is read, created or logged.
 * Outside Docker, `<home>/.habblaud/codex-hook.key`, created if missing (mode 0600, also put back on an existing key of
 * ours). In Docker, only read from the file docker:up mounts (HABBLAUD_CODEX_HOOK_KEY, named codex-hook.key), never
 * created or changed. `warning`: what to log when there is no key.
 */
export function startupHookKey(o: { codex: boolean; inDocker: boolean; home: string; env: NodeJS.ProcessEnv }): { key?: Buffer; warning?: string } {
  if (!o.codex) return {};
  if (!o.inDocker) {
    const r = readHookKey(join(o.home, '.habblaud'), { create: true });
    if (r.key) return { key: r.key };
    return {
      warning:
        r.problem === 'invalid'
          ? tr('Codex: {0} is not a valid hook key (it must be a 32-byte file). Delete it and restart Habblaud to create a new one; until then, Codex approvals stay in the terminal.', [r.file])
          : tr("Codex: couldn't read or create the hook key {0}; Codex approvals stay in the terminal.", [r.file]),
    };
  }
  const file = o.env[HOOK_KEY_ENV]?.trim();
  const r = file && basename(file) === HOOK_KEY_FILE ? readHookKey(dirname(file), { repair: false }) : undefined;
  if (r?.key) return { key: r.key };
  return {
    warning:
      r?.problem === 'invalid'
        ? tr('Codex: the hook key mounted in the container is not valid (it must be a 32-byte file). Delete ~/.habblaud/{0} on your computer and run npm run docker:up again; until then, Codex hook events and approvals are refused.', [HOOK_KEY_FILE])
        : tr('Codex: no hook key in the container ({0}); Codex hook events and approvals are refused. Run npm run docker:up again.', [HOOK_KEY_ENV]),
  };
}

/** HMAC-SHA256(key, `${role}:${nonce}`) in hex. role 'hook' = the caller proves it is the hook; 'server' = the server proves it is Habblaud. */
export function keyProof(key: Buffer, role: 'hook' | 'server', nonce: string): string {
  return createHmac('sha256', key).update(`${role}:${nonce}`).digest('hex');
}

/**
 * Checks the nonce (age; reuse: keeps the ones seen in the last NONCE_MAX_AGE_MS) and the hook's proof, in constant
 * time. The age counts backwards and forwards (the clock of Docker's VM may drift). Only a nonce with a valid proof is
 * kept (whoever doesn't have the key can't burn nonces or fill the memory), and each one leaves by its own timestamp,
 * when its age passes the limit: before that a replay would work.
 */
export function createProofChecker(key: Buffer | undefined, now: () => number = Date.now): (nonce: string | undefined, proof: string | undefined) => boolean {
  /** Accepted nonces → their timestamp. */
  const seen = new Map<string, number>();
  return (nonce, proof) => {
    if (!key || typeof nonce !== 'string' || typeof proof !== 'string') return false;
    const m = NONCE_RE.exec(nonce);
    if (!m || !PROOF_RE.test(proof)) return false;
    const t = now();
    const at = Number(m[1]);
    if (Math.abs(t - at) > NONCE_MAX_AGE_MS) return false;
    for (const [n, ts] of seen) if (t - ts > NONCE_MAX_AGE_MS) seen.delete(n);
    if (seen.has(nonce)) return false;
    if (!timingSafeEqual(Buffer.from(keyProof(key, 'hook', nonce), 'hex'), Buffer.from(proof, 'hex'))) return false;
    seen.set(nonce, at);
    return true;
  };
}
