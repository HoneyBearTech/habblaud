// Local key of the Codex hook: a 32-byte secret in ~/.habblaud/codex-hook.key, the folder of the codex-hook.json the
// hook already reads (outside CODEX_HOME). Outside Docker the server creates the key if it is missing; in Docker,
// docker:up creates it on the host and mounts only that file, read-only, in the container (HABBLAUD_CODEX_HOOK_KEY).
// Every call of the hook carries a one-time number (nonce, `<epoch ms>.<16 bytes hex>`) and its HMAC proof; the
// server checks age, reuse and proof (in constant time) and answers with its own proof of the same nonce, so the hook
// knows it is talking to the Habblaud of this computer, and not to whoever took the port. Nothing here throws.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, closeSync, constants as fsConstants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, rmSync, type Stats, writeSync } from 'node:fs';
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
 * Why there is no key: `missing` = no file (and none was created); `invalid` = something that is not a 32-byte
 * regular file (it is never overwritten: someone has to delete it); `insecure` = a symlink, a file owned by someone
 * else, or a key whose mode gives more access than asked for and couldn't be fixed; `unreadable` = a key file that
 * couldn't be read or created.
 */
export type HookKeyProblem = 'missing' | 'invalid' | 'insecure' | 'unreadable';

export interface HookKeyResult {
  /** `<dir>/codex-hook.key`. */
  file: string;
  key?: Buffer;
  problem?: HookKeyProblem;
  /** Why creating the key failed (the error code, such as EACCES or ENOSPC), when it did. */
  createError?: string;
  /** A temporary file of the creation that couldn't be removed (the key itself is fine; it can be deleted by hand). */
  leftover?: string;
}

/** open() flags: never through a symlink, never waiting on a FIFO (0 where the system doesn't have them). */
const OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

const errCode = (err: unknown) => (err as { code?: unknown }).code;

/**
 * Reads an existing key. `secure` (the host): the file must be a regular file of ours; its mode is put back to `mode`
 * first (also from an unreadable 0000, before opening it), and a chmod that fails, or a mode that still isn't `mode`,
 * refuses the key. Without `secure` (the file mounted read-only in the container, whose owner and mode are the host's),
 * only regular file and size count. Outside Windows only: there the owner and the mode say nothing.
 */
function readExisting(file: string, mode: number, secure: boolean): HookKeyResult {
  const uid = process.getuid?.();
  const checkOwner = secure && uid !== undefined;
  let st: Stats;
  try {
    st = lstatSync(file);
  } catch (err) {
    return { file, problem: errCode(err) === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  if (st.isSymbolicLink()) return { file, problem: 'insecure' };
  if (!st.isFile() || st.size !== KEY_BYTES) return { file, problem: 'invalid' };
  if (checkOwner && st.uid !== uid) return { file, problem: 'insecure' };
  if (checkOwner && (st.mode & 0o777) !== mode) {
    try {
      chmodSync(file, mode);
    } catch {
      return { file, problem: 'insecure' };
    }
  }
  let fd: number | undefined;
  try {
    fd = openSync(file, OPEN_FLAGS);
    const fst = fstatSync(fd);
    if (!fst.isFile()) return { file, problem: 'invalid' };
    if (checkOwner && (fst.uid !== uid || (fst.mode & 0o777) !== mode)) return { file, problem: 'insecure' };
    // At most one byte more than a key: a file that grew in the meantime is never read whole.
    const buf = Buffer.alloc(KEY_BYTES + 1);
    let n = 0;
    for (let r = 1; r > 0 && n < buf.length; n += r) r = readSync(fd, buf, n, buf.length - n, n);
    return n === KEY_BYTES ? { file, key: Buffer.from(buf.subarray(0, KEY_BYTES)) } : { file, problem: 'invalid' };
  } catch (err) {
    return { file, problem: errCode(err) === 'ELOOP' ? 'insecure' : 'unreadable' };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Writes all of `data` at the start of `fd`. */
function writeAll(fd: number, data: Buffer): void {
  for (let n = 0; n < data.length; ) n += writeSync(fd, data, n, data.length - n, n);
}

/** link() errors that mean "this filesystem has no hard links": then the key is created in place (createInPlace). */
const NO_HARD_LINKS = new Set(['EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'EXDEV', 'ENOSYS']);

interface Published {
  /** Error code when nothing was created (EEXIST = someone else's key is there: read it). */
  error?: string;
  /** Temporary file that couldn't be removed. */
  leftover?: string;
}

/**
 * Creates the key directly at its final name, for filesystems without hard links: exclusive create ('wx', 0600, so
 * nothing is overwritten), then the bytes. A write that fails removes the file it created. Here a second starter that
 * reads in between may see a short file (refused as invalid until it is restarted); with hard links that can't happen.
 */
function createInPlace(file: string, key: Buffer): string | undefined {
  let fd: number;
  try {
    fd = openSync(file, 'wx', 0o600);
  } catch (err) {
    return String(errCode(err) ?? 'EIO');
  }
  try {
    writeAll(fd, key);
    return undefined;
  } catch (err) {
    try {
      rmSync(file, { force: true });
    } catch {
      // The short file stays refused (invalid) and is never overwritten; the warning says to delete it.
    }
    return String(errCode(err) ?? 'EIO');
  } finally {
    closeSync(fd);
  }
}

/**
 * Publishes a new key atomically: 32 random bytes in a temporary file of the same folder (0600), linked to the final
 * name (link() fails if it already exists, so nothing is overwritten), then the temporary file goes. Whoever finds
 * the final file always sees the whole key; a second process that loses the race keeps the winner's. Where the
 * filesystem has no hard links (NO_HARD_LINKS), createInPlace. Never throws: a temporary file that can't be removed
 * is only reported (`leftover`), since the key is already published.
 */
function publishKey(dir: string, file: string): Published {
  const tmp = join(dir, `.${HOOK_KEY_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const key = randomBytes(KEY_BYTES);
  const out: Published = {};
  // Ours from the moment the exclusive open succeeds: a write that fails (ENOSPC...) still removes it.
  let ownTmp = false;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = openSync(tmp, 'wx', 0o600);
    ownTmp = true;
    try {
      writeAll(fd, key);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmp, file);
    } catch (err) {
      const code = String(errCode(err) ?? 'EIO');
      out.error = NO_HARD_LINKS.has(code) ? createInPlace(file, key) : code;
    }
  } catch (err) {
    out.error = String(errCode(err) ?? 'EIO');
  }
  if (ownTmp) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      out.leftover = tmp;
    }
  }
  return out;
}

/** How long a new short key file is waited for (a creation in place still writing it), and how often it is read again. */
const SETTLE_MS = 200;
const SETTLE_STEP_MS = 20;
/** A file modified less than this long ago counts as new. */
const FRESH_MS = 5_000;

/** A regular file shorter than a key and modified in the last FRESH_MS: maybe another process is still writing it. */
function freshShortFile(file: string): boolean {
  try {
    const st = lstatSync(file);
    return st.isFile() && st.size < KEY_BYTES && Math.abs(Date.now() - st.mtimeMs) < FRESH_MS;
  } catch {
    return false;
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * readExisting, waiting a little for a new short file: where the filesystem has no hard links another process creates
 * the key in place (createInPlace), and a reader in between sees it short. Such a file is read again every
 * SETTLE_STEP_MS for up to SETTLE_MS; one that stays the wrong size, or an old one, is still refused as invalid (by a
 * read made after the freshness check).
 */
function readSettled(file: string, mode: number, secure: boolean): HookKeyResult {
  let r = readExisting(file, mode, secure);
  const deadline = Date.now() + SETTLE_MS;
  while (r.problem === 'invalid') {
    const waitMore = Date.now() < deadline && freshShortFile(file);
    if (waitMore) sleepSync(Math.min(SETTLE_STEP_MS, Math.max(1, deadline - Date.now())));
    // Read again after the freshness check (and the wait): a writer that finished in between is accepted, so a file is
    // only refused by a read made after it was found not to be a new short file.
    r = readExisting(file, mode, secure);
    if (!waitMore) break;
  }
  return r;
}

/**
 * Reads `<dir>/codex-hook.key` (32 bytes). create=true creates it (random, born 0600) if it is missing, in a folder
 * created only for you (0700). mode: the key's mode (0600; 0640 when the group needs to read it, on Linux without
 * Docker Desktop), applied also to an existing key of ours, before reading it. repair=false (the key mounted
 * read-only in the container) never changes the mode and doesn't check owner or mode.
 * dir = `~/.habblaud` on the host; in Docker, the folder of the mounted file (`HABBLAUD_CODEX_HOOK_KEY`).
 * Anything that is not a 32-byte regular file is never overwritten, not even with create: it stays refused until
 * someone deletes it.
 */
export function readHookKey(dir: string, opts: { create?: boolean; mode?: number; repair?: boolean } = {}): HookKeyResult {
  const file = join(dir, HOOK_KEY_FILE);
  const mode = opts.mode ?? 0o600;
  const secure = opts.repair ?? true;
  const r = readSettled(file, mode, secure);
  if (r.problem !== 'missing' || !opts.create) return r;
  const published = publishKey(dir, file);
  // The new key (or, if another process won the race, its key), with the mode asked for.
  const after = readSettled(file, mode, secure);
  if (published.leftover) after.leftover = published.leftover;
  if (!after.key && published.error && published.error !== 'EEXIST') after.createError = published.error;
  return after;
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
 * ours; a link, a file of someone else or a mode that can't be fixed is refused). In Docker, only read from the file
 * docker:up mounts (HABBLAUD_CODEX_HOOK_KEY, named codex-hook.key), never created or changed. `warning`: what to log when there is no key.
 */
export function startupHookKey(o: { codex: boolean; inDocker: boolean; home: string; env: NodeJS.ProcessEnv }): { key?: Buffer; warning?: string } {
  if (!o.codex) return {};
  if (!o.inDocker) {
    const r = readHookKey(join(o.home, '.habblaud'), { create: true });
    if (r.key) {
      return r.leftover
        ? { key: r.key, warning: tr("Codex: the hook key is ready, but its temporary file {0} couldn't be removed; you can delete it.", [r.leftover]) }
        : { key: r.key };
    }
    return {
      warning:
        r.createError
          ? tr("Codex: couldn't create the hook key {0} ({1}); Codex approvals stay in the terminal.", [r.file, r.createError])
          : r.problem === 'invalid'
          ? tr('Codex: {0} is not a valid hook key (it must be a 32-byte file). Delete it and restart Habblaud to create a new one; until then, Codex approvals stay in the terminal.', [r.file])
          : r.problem === 'insecure'
            ? tr("Codex: {0} is not a safe hook key (it must be a regular file, not a link, owned by you and readable only by you, and its mode couldn't be fixed). Fix or delete it and restart Habblaud; until then, Codex approvals stay in the terminal.", [r.file])
            : tr("Codex: couldn't read or create the hook key {0}; Codex approvals stay in the terminal.", [r.file]),
    };
  }
  const file = o.env[HOOK_KEY_ENV]?.trim();
  const r = file && basename(file) === HOOK_KEY_FILE ? readHookKey(dirname(file), { repair: false }) : undefined;
  if (r?.key) return { key: r.key };
  return {
    warning:
      r?.problem === 'invalid' || r?.problem === 'insecure'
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
