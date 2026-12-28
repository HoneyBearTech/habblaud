#!/usr/bin/env node
// Habblaud Antigravity usage helper: fetches the Antigravity 5-hour and weekly limits on the HOST and leaves them in
// <HABBLAUD_USAGE_DIR or ~/.habblaud/usage>/antigravity-usage.json, where the Habblaud server reads them. The server
// itself never runs `agy`, makes no network call and reads no credentials: this helper does the call, as the user that
// is signed in to Antigravity, from a background job (npm run antigravity-usage:install, every 5 minutes).
//
//   node scripts/antigravity-usage.mjs [--agy <path to agy>]   # runs `agy usage --json` (no shell, 30 s time limit)
//   node scripts/antigravity-usage.mjs --stdin < sample.json   # reads that output from stdin instead (tests)
//
// 1. runs `agy usage --json` directly (no shell). What `agy` writes to its error stream is never printed nor saved:
//    it is only checked for a sign-in message ("sign in" / "signed in"), and only when `agy` exited with an error;
// 2. accepts the output only with "status": "SUCCESS" for the `usage` command, and keeps ONLY, per model group, the
//    group name and each limit's id, window (5h or weekly), fraction left and reset time (when it has one: a limit
//    not used yet comes without). Everything else is dropped: the file records no folder and no account name. Every
//    value is checked; output over 64 KB, with more than 8 groups, more than 8 limits in a group or a name over 100
//    characters is refused; unknown windows are skipped;
// 3. writes the file atomically (tmp + rename), readable only by its owner (file 600, folder 700), with fetchedAt.
//
// On any failure it writes nothing, prints one fixed line to stderr and exits with EXIT_SIGN_IN (`agy` needs signing
// in) or EXIT_FAILED (anything else: no network, time limit, an `agy` without `usage`, unexpected output). The old file
// then turns "outdated" in Habblaud after 30 minutes. Plain Node and no dependencies.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const USAGE_FILE = 'antigravity-usage.json';
export const MAX_INPUT_BYTES = 64 * 1024;
export const MAX_GROUPS = 8;
export const MAX_LIMITS = 8;
export const MAX_NAME = 100;
export const TIMEOUT_MS = 30_000;
export const EXIT_FAILED = 1;
export const EXIT_SIGN_IN = 3;
/** What `agy` writes to stderr is kept (in memory, never printed) only up to this much, to look for the sign-in message. */
const MAX_STDERR_BYTES = 16 * 1024;
const WINDOWS = new Set(['5h', 'weekly']);
const MAX_RESET_TEXT = 64;

export const SIGN_IN_LINE = 'habblaud antigravity-usage: agy needs signing in; run agy once to sign in. Nothing was written.';
export const FAILED_LINE = "habblaud antigravity-usage: couldn't read the Antigravity usage. Nothing was written.";

function isObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** A name: a string of 1 to MAX_NAME characters, with no control characters. Undefined = refused. */
function cleanName(v) {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  if (!s || s.length > MAX_NAME || /[\u0000-\u001f\u007f]/.test(s)) return undefined;
  return s;
}

class Refused extends Error {}

function refuse() {
  throw new Refused();
}

/** One limit ("bucket") of a group, or undefined when its window is unknown (skipped). Throws Refused on a bad value. */
function limitOf(b) {
  if (!isObject(b)) refuse();
  if (typeof b.window !== 'string') refuse();
  if (!WINDOWS.has(b.window)) return undefined;
  const id = cleanName(b.id) ?? refuse();
  const left = b.remaining_fraction;
  if (typeof left !== 'number' || !Number.isFinite(left) || left < 0 || left > 1) refuse();
  const limit = { id, window: b.window, remaining_fraction: left };
  const reset = b.reset_time;
  // A limit not used yet has no reset time. One that is there (null included) must be a valid date.
  if (reset === undefined) return limit;
  if (typeof reset !== 'string' || !reset.trim() || reset.length > MAX_RESET_TEXT) refuse();
  const t = Date.parse(reset);
  if (Number.isNaN(t)) refuse();
  return { ...limit, reset_time: new Date(t).toISOString() };
}

/**
 * The groups kept from the output of `agy usage --json` (a string), or undefined when the output is refused (not a
 * success of the `usage` command, too big, a value of the wrong kind or no usable limit at all).
 */
export function parseUsageOutput(text) {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text, 'utf8') > MAX_INPUT_BYTES) return undefined;
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(j) || j.status !== 'SUCCESS') return undefined;
  const cmd = j.command;
  if (!isObject(cmd) || cmd.name !== 'usage' || !isObject(cmd.data)) return undefined;
  const raw = cmd.data.groups;
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_GROUPS) return undefined;
  try {
    const groups = [];
    for (const g of raw) {
      if (!isObject(g)) refuse();
      const name = cleanName(g.name) ?? refuse();
      if (!Array.isArray(g.buckets) || g.buckets.length > MAX_LIMITS) refuse();
      const limits = g.buckets.map(limitOf).filter(Boolean);
      if (limits.length) groups.push({ name, limits });
    }
    return groups.length ? groups : undefined;
  } catch (err) {
    if (err instanceof Refused) return undefined;
    throw err;
  }
}

/** The record written to the usage file. */
export function usageRecord(groups, now) {
  return { fetchedAt: now, groups };
}

export function usageDirOf(env = process.env, home = env.HOME || homedir()) {
  const d = (env.HABBLAUD_USAGE_DIR ?? '').trim();
  return d ? resolve(d.replace(/^~(?=\/|$)/, home)) : join(home, '.habblaud', 'usage');
}

/**
 * Writes atomically (tmp + rename): file 600, folder 700. The tmp name can't be guessed (pid and random bytes) and is
 * created new ('wx'): a file or symlink already at that name is never followed nor overwritten. Returns the file's path.
 */
export function writeUsageFile(rec, dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, USAGE_FILE);
  const tmp = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  let created = false;
  try {
    writeFileSync(tmp, `${JSON.stringify(rec)}\n`, { mode: 0o600, flag: 'wx' });
    created = true;
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (err) {
    // Only removes a tmp file this call created (never something that was already there).
    if (created) rmSync(tmp, { force: true });
    throw err;
  }
  return file;
}

/** Does what `agy` printed say it needs signing in ("sign in", "signed in", any case)? (Only looked at, never printed.) */
export function needsSignIn(text) {
  return typeof text === 'string' && /\bsign(ed)?[\s-]?in\b/i.test(text);
}

/**
 * Runs `<agy> usage --json` with no shell. Resolves with the exit code, stdout (undefined when it went over
 * MAX_INPUT_BYTES: the process is stopped) and the start of stderr; `failed` = it couldn't start or hit the time limit.
 */
export function runAgy(agy, env = process.env, timeoutMs = TIMEOUT_MS) {
  return new Promise((done) => {
    let child;
    // Its own process group (outside Windows), so that a stop also reaches whatever `agy` started.
    const group = process.platform !== 'win32';
    try {
      child = spawn(agy, ['usage', '--json'], { env, shell: false, detached: group, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch {
      done({ code: null, stdout: undefined, stderr: '', failed: true });
      return;
    }
    const out = [];
    const err = [];
    let outBytes = 0;
    let errBytes = 0;
    let tooBig = false;
    let finished = false;
    const finish = (r) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      done(r);
    };
    const stop = () => {
      try {
        if (group && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // already gone
      }
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
    };
    const timer = setTimeout(() => {
      stop();
      finish({ code: null, stdout: undefined, stderr: '', failed: true });
    }, timeoutMs);
    child.stdout.on('data', (c) => {
      if (tooBig) return;
      outBytes += c.length;
      if (outBytes > MAX_INPUT_BYTES) {
        tooBig = true;
        stop();
        finish({ code: null, stdout: undefined, stderr: '', failed: false });
        return;
      }
      out.push(c);
    });
    child.stderr.on('data', (c) => {
      if (errBytes >= MAX_STDERR_BYTES) return;
      errBytes += c.length;
      err.push(c);
    });
    child.on('error', () => finish({ code: null, stdout: undefined, stderr: '', failed: true }));
    child.on('close', (code) =>
      finish({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8').slice(0, MAX_STDERR_BYTES),
        failed: false,
      }),
    );
  });
}

/**
 * One fetch: runs `agy` (or takes `stdinText`), checks the output and writes the file. Returns the exit code
 * (0, EXIT_SIGN_IN or EXIT_FAILED) and never throws.
 */
export async function fetchUsage({ agy = 'agy', env = process.env, stdinText, now = () => Date.now(), timeoutMs = TIMEOUT_MS } = {}) {
  try {
    let stdout;
    let stderr = '';
    let code = 0;
    if (stdinText !== undefined) stdout = stdinText;
    else {
      const r = await runAgy(agy, env, timeoutMs);
      if (r.failed) return EXIT_FAILED;
      stdout = r.stdout;
      stderr = r.stderr;
      code = r.code;
    }
    const groups = stdout === undefined ? undefined : parseUsageOutput(stdout);
    // "Needs signing in" only when agy failed (exit code not 0) AND its error text says so; anything else is a failure.
    if (!groups) return typeof code === 'number' && code !== 0 && needsSignIn(stderr) ? EXIT_SIGN_IN : EXIT_FAILED;
    writeUsageFile(usageRecord(groups, now()), usageDirOf(env));
    return 0;
  } catch {
    return EXIT_FAILED;
  }
}

async function readStdin() {
  const chunks = [];
  let n = 0;
  for await (const c of process.stdin) {
    n += c.length;
    if (n > MAX_INPUT_BYTES) return undefined;
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** `--agy <path>` and `--stdin`; undefined on anything else. */
export function parseArgs(argv) {
  const opts = { agy: 'agy', stdin: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--stdin') opts.stdin = true;
    else if (a === '--agy' && argv[i + 1]) opts.agy = argv[++i];
    else return undefined;
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let code = EXIT_FAILED;
  if (opts) {
    if (opts.stdin) {
      const text = await readStdin().catch(() => undefined);
      code = text === undefined ? EXIT_FAILED : await fetchUsage({ stdinText: text });
    } else code = await fetchUsage({ agy: opts.agy });
  }
  if (code === EXIT_SIGN_IN) process.stderr.write(`${SIGN_IN_LINE}\n`);
  else if (code !== 0) process.stderr.write(`${FAILED_LINE}\n`);
  process.exitCode = code;
}

/** Called directly (and not imported by the tests)? Compares real paths (the repo may be a symlink). */
function isMain() {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main().catch(() => {
    process.stderr.write(`${FAILED_LINE}\n`);
    process.exitCode = EXIT_FAILED;
  });
}
