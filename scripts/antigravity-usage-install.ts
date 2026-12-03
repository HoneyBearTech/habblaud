// Turns the Antigravity usage helper (scripts/antigravity-usage.mjs) on and off as a background job. Runs on the HOST,
// with tsx, as the same user that is signed in to Antigravity (and that runs Habblaud):
//
//   npm run antigravity-usage:install     # background job that runs the helper every 5 minutes and at login
//   npm run antigravity-usage:uninstall   # stops and removes the job and its usage file
//   npm run antigravity-usage:status      # whether the job is installed and how old the last numbers are
//   (options: --dry-run shows what would change without writing anything; --agy <path> and --node <path> pick them)
//
// macOS: a launchd agent in ~/Library/LaunchAgents (StartInterval 300, RunAtLoad). Linux: a systemd user service
// (Type=oneshot) and a timer that starts it every 5 minutes, in ~/.config/systemd/user, enabled with
// `systemctl --user enable --now`; to keep it running while logged out, `loginctl enable-linger`. Other systems: no job,
// nothing changes. Background jobs start with an almost empty environment, so the job gets HOME, a PATH with the agy
// and node folders and HABBLAUD_USAGE_DIR (when set at install time); the helper's one line goes to
// ~/.habblaud/logs/antigravity-usage.log. After installing, the helper runs once and the result is said in one line
// (never `agy`'s own output). The remote-access job (scripts/remote-setup.ts) is separate and not touched.
import { spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tr } from '../shared/i18n';
import { formatAge, tildify, usageDirOf } from './statusline-install';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const HELPER_SCRIPT = join(ROOT, 'scripts', 'antigravity-usage.mjs');
/** Same as USAGE_FILE in scripts/antigravity-usage.mjs and the server's reader. */
export const USAGE_FILE = 'antigravity-usage.json';
export const JOB_LABEL = 'com.habblaud.antigravity-usage';
export const UNIT_NAME = 'habblaud-antigravity-usage';
export const INTERVAL_S = 300;
/** Exit codes of the helper. */
export const EXIT_SIGN_IN = 3;
const HELPER_TIMEOUT_MS = 45_000;

const USAGE = tr(`Usage: npm run antigravity-usage:<install|uninstall|status> [-- options]

  install     adds a background job that fetches the Antigravity usage every 5 minutes (macOS: launchd; Linux: systemd)
  uninstall   stops and removes the job and the usage file it wrote
  status      shows whether the job is installed and how old the last numbers are

Options:
  --dry-run        shows what would change, without writing anything
  --agy <path>     the agy to run (default: found in PATH, else ~/.local/bin/agy)
  --node <path>    the node that runs the helper (default: the one running this command)
  -h, --help       shows this help

Run it on the computer where you are signed in to Antigravity, as the same user that runs Habblaud. Usage written to
HABBLAUD_USAGE_DIR (default ~/.habblaud/usage).`);

export type Platform = NodeJS.Platform;

export interface RunOptions {
  command: 'install' | 'uninstall' | 'status';
  dryRun: boolean;
  agy?: string;
  node?: string;
}

export class FatalError extends Error {}

export function parseArgs(argv: string[]): RunOptions | 'help' {
  let command: RunOptions['command'] | undefined;
  let dryRun = false;
  let agy: string | undefined;
  let node: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') return 'help';
    if (a === '--dry-run') dryRun = true;
    else if (a === '--agy') {
      agy = argv[++i];
      if (!agy) throw new FatalError(tr('--agy needs a path.'));
    } else if (a === '--node') {
      node = argv[++i];
      if (!node) throw new FatalError(tr('--node needs a path.'));
    } else if ((a === 'install' || a === 'uninstall' || a === 'status') && !command) command = a;
    else throw new FatalError(tr('unknown option: {0}\n\n{1}', [a, USAGE]));
  }
  if (!command) throw new FatalError(tr('specify what to do: install, uninstall or status.\n\n{0}', [USAGE]));
  return { command, dryRun, agy, node };
}

// ---------------------------------------------------------------------------------------------
// Pure functions (tested in server/test/antigravity-usage.test.ts)
// ---------------------------------------------------------------------------------------------

/** What the background job runs, and with what. All paths absolute. */
export interface Job {
  node: string;
  helper: string;
  agy: string;
  home: string;
  /** HABBLAUD_USAGE_DIR at install time (absolute), passed on to the job. */
  usageDir?: string;
  logFile: string;
}

export function canExecute(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** agy to run: `--agy` (must be executable), else the first in PATH, else ~/.local/bin/agy. Absolute; undefined if none. */
export function findAgy(given: string | undefined, env: NodeJS.ProcessEnv, home: string, isExecutable: (p: string) => boolean = canExecute): string | undefined {
  if (given) {
    const p = resolve(given.replace(/^~(?=\/|$)/, home));
    return isExecutable(p) ? p : undefined;
  }
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const p = join(dir, 'agy');
    if (isExecutable(p)) return p;
  }
  const local = join(home, '.local', 'bin', 'agy');
  return isExecutable(local) ? local : undefined;
}

/** PATH of the job: the agy and node folders first, then the system ones (no duplicates). */
export function jobPath(job: Pick<Job, 'agy' | 'node'>): string {
  return [...new Set([dirname(job.agy), dirname(job.node), '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(':');
}

/** Environment of the job (a background job starts with an almost empty one). */
export function jobEnv(job: Job): [string, string][] {
  const env: [string, string][] = [
    ['HOME', job.home],
    ['PATH', jobPath(job)],
  ];
  if (job.usageDir) env.push(['HABBLAUD_USAGE_DIR', job.usageDir]);
  return env;
}

export function jobArgs(job: Job): string[] {
  return [job.node, job.helper, '--agy', job.agy];
}

/** A line break, carriage return, NUL or any other control character: a job file can't hold it safely. */
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;

/** The first value with a control character, as [what it is, value]; undefined when all are fine. */
export function firstUnsafe(values: [string, string | undefined][]): [string, string] | undefined {
  for (const [what, v] of values) if (v !== undefined && CONTROL_CHAR.test(v)) return [what, v];
  return undefined;
}

/** Every value the job file is made of: the paths and the environment (names for the message). */
export function jobValues(job: Job): [string, string | undefined][] {
  return [
    ['HOME', job.home],
    ['HABBLAUD_USAGE_DIR', job.usageDir],
    ['--agy', job.agy],
    ['--node', job.node],
    [tr('the Habblaud folder'), job.helper],
    [tr('the log file'), job.logFile],
  ];
}

/** Why the job can't be written (a control character in one of its values), or undefined. */
export function unsafeJob(values: [string, string | undefined][]): string | undefined {
  const bad = firstUnsafe(values);
  return bad
    ? tr("✗ {0} has a line break or another control character ({1}): a background job can't use it. Nothing was changed.", [bad[0], JSON.stringify(bad[1])])
    : undefined;
}

function assertSafe(job: Job): void {
  const why = unsafeJob(jobValues(job));
  if (why) throw new FatalError(why);
}

function xml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** launchd agent: every 5 minutes and at login; no KeepAlive (each run ends on its own). */
export function plistFor(job: Job): string {
  assertSafe(job);
  const env = jobEnv(job)
    .map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${JOB_LABEL}</string>
  <key>ProgramArguments</key>
  <array>${jobArgs(job)
    .map((a) => `<string>${xml(a)}</string>`)
    .join('')}</array>
  <key>EnvironmentVariables</key>
  <dict>${env}</dict>
  <key>StartInterval</key><integer>${INTERVAL_S}</integer>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(job.logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(job.logFile)}</string>
</dict>
</plist>
`;
}

/** A word of ExecStart= in double quotes: `\`, `"`, `%` (specifiers) and `$` (variables) escaped. */
export function systemdArg(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
}

/** The whole `KEY=value` of an Environment= line in double quotes (`$` is not expanded there). */
export function systemdEnv(k: string, v: string): string {
  return `"${`${k}=${v}`.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
}

/**
 * The path of `StandardOutput=append:` / `StandardError=append:`. systemd takes everything after `append:` to the end
 * of the line as the path, with no unquoting (systemd.exec(5); config_parse_exec_output in load-fragment.c): quotes
 * would become part of it. So it goes raw, spaces included, with only `%` doubled (specifiers are expanded there).
 * What can't be written that way is refused: not absolute, blank at either end, or a backslash at the end (it would
 * join the next line).
 */
export function systemdLogPath(p: string): string {
  if (!p.startsWith('/') || p !== p.trim() || p.endsWith('\\') || CONTROL_CHAR.test(p))
    throw new FatalError(tr("✗ the log file {0} can't be written in a systemd unit. Nothing was changed.", [JSON.stringify(p)]));
  return p.replace(/%/g, '%%');
}

/** systemd user service: one run each time the timer starts it. */
export function systemdService(job: Job): string {
  assertSafe(job);
  const log = systemdLogPath(job.logFile);
  return `[Unit]
Description=${tr('Habblaud: fetches the Antigravity usage limits')}

[Service]
Type=oneshot
${jobEnv(job)
  .map(([k, v]) => `Environment=${systemdEnv(k, v)}`)
  .join('\n')}
ExecStart=${jobArgs(job).map(systemdArg).join(' ')}
StandardOutput=append:${log}
StandardError=append:${log}
`;
}

/** systemd user timer: starts the service a minute after the timer starts (not after boot) and then every 5 minutes. */
export function systemdTimer(): string {
  return `[Unit]
Description=${tr('Habblaud: fetches the Antigravity usage limits every 5 minutes')}

[Timer]
OnActiveSec=1min
OnUnitActiveSec=${INTERVAL_S / 60}min
Unit=${UNIT_NAME}.service

[Install]
WantedBy=timers.target
`;
}

export function plistPath(home: string): string {
  return join(home, 'Library', 'LaunchAgents', `${JOB_LABEL}.plist`);
}

export function unitDir(home: string): string {
  return join(home, '.config', 'systemd', 'user');
}

/** The job's files on this system; undefined where background jobs aren't supported. */
export function jobFiles(platform: Platform, home: string, job?: Job): { path: string; content: string }[] | undefined {
  if (platform === 'darwin') return [{ path: plistPath(home), content: job ? plistFor(job) : '' }];
  if (platform === 'linux')
    return [
      { path: join(unitDir(home), `${UNIT_NAME}.service`), content: job ? systemdService(job) : '' },
      { path: join(unitDir(home), `${UNIT_NAME}.timer`), content: job ? systemdTimer() : '' },
    ];
  return undefined;
}

/** Commands that start (install) or stop (uninstall) the job; `uid` for launchd's gui/<uid> domain. */
export function jobCommands(platform: Platform, home: string, uid: number, action: 'start' | 'stop'): string[][] {
  if (platform === 'darwin') {
    const domain = `gui/${uid}`;
    const bootout = ['launchctl', 'bootout', `${domain}/${JOB_LABEL}`];
    return action === 'start' ? [bootout, ['launchctl', 'bootstrap', domain, plistPath(home)]] : [bootout];
  }
  if (platform === 'linux') {
    return action === 'start'
      ? [
          ['systemctl', '--user', 'daemon-reload'],
          ['systemctl', '--user', 'enable', '--now', `${UNIT_NAME}.timer`],
        ]
      : [
          ['systemctl', '--user', 'disable', '--now', `${UNIT_NAME}.timer`],
          ['systemctl', '--user', 'daemon-reload'],
        ];
  }
  return [];
}

/** The first command of the list whose failure is ignored (stopping a job that wasn't loaded). */
function ignoresFailure(platform: Platform, cmd: string[], action: 'start' | 'stop'): boolean {
  if (platform === 'darwin') return cmd[1] === 'bootout';
  return action === 'stop';
}

/** One line for the helper's exit code (it never shows what `agy` printed). */
export function helperResult(code: number | null): string {
  if (code === 0) return tr('✓ First fetch worked: the Antigravity card shows the bars within a few seconds.');
  if (code === EXIT_SIGN_IN) return tr('! agy needs signing in: run agy once and sign in. The job keeps trying every 5 minutes.');
  return tr("! The first fetch didn't work (no network, an agy older than 1.5.22 or unexpected output). The job keeps trying every 5 minutes; see ~/.habblaud/logs/antigravity-usage.log.");
}

export function unsupported(platform: Platform): string {
  return tr("Background jobs aren't supported on {0}: nothing was changed. Run node scripts/antigravity-usage.mjs every few minutes some other way.", [platform]);
}

/** Age and percents of the last numbers in the usage file, or undefined. */
export function lastNumbers(file: string, now: number): string | undefined {
  let j: unknown;
  try {
    j = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
  if (!j || typeof j !== 'object') return undefined;
  const r = j as { fetchedAt?: unknown; groups?: unknown };
  if (typeof r.fetchedAt !== 'number' || !Array.isArray(r.groups)) return undefined;
  const parts: string[] = [];
  for (const g of r.groups.slice(0, 8) as Array<{ name?: unknown; limits?: unknown }>) {
    if (!g || typeof g.name !== 'string' || !Array.isArray(g.limits)) continue;
    const pct = (w: string) => {
      const l = (g.limits as Array<{ window?: unknown; remaining_fraction?: unknown }>).find((x) => x?.window === w);
      return l && typeof l.remaining_fraction === 'number' ? `${Math.round((1 - l.remaining_fraction) * 100)}%` : '—';
    };
    parts.push(tr('{0}: 5h {1} · week {2}', [g.name.slice(0, 100), pct('5h'), pct('weekly')]));
  }
  return tr('last numbers fetched {0} ago{1}', [formatAge(now - r.fetchedAt), parts.length ? ` (${parts.join('; ')})` : '']);
}

// ---------------------------------------------------------------------------------------------
// Effects
// ---------------------------------------------------------------------------------------------

export interface ExecResult {
  status: number | null;
  stderr: string;
}

export interface RunContext {
  env: NodeJS.ProcessEnv;
  home: string;
  platform: Platform;
  uid: number;
  user: string;
  now: Date;
  /** Node running this command (default for the job). */
  nodePath: string;
  helperPath: string;
  out: (line: string) => void;
  /** Runs a command (launchctl, systemctl or the helper) and waits for it; never through a shell. */
  exec: (cmd: string, args: string[], env?: NodeJS.ProcessEnv) => ExecResult;
  isExecutable?: (p: string) => boolean;
}

function realExec(cmd: string, args: string[], env?: NodeJS.ProcessEnv): ExecResult {
  // The helper's own line is not shown either: only its exit code is used.
  const r = spawnSync(cmd, args, { encoding: 'utf8', env: env ?? process.env, timeout: HELPER_TIMEOUT_MS, stdio: ['ignore', 'ignore', 'pipe'] });
  return { status: r.error ? null : r.status, stderr: String(r.stderr ?? '').trim() };
}

function usageFile(env: NodeJS.ProcessEnv, home: string): string {
  return join(usageDirOf(env, home), USAGE_FILE);
}

/** HABBLAUD_USAGE_DIR saved in a job file (plist or systemd service), or undefined when it has none. */
export function savedUsageDir(content: string): string | undefined {
  const plist = /<key>HABBLAUD_USAGE_DIR<\/key>\s*<string>([^<]*)<\/string>/.exec(content);
  if (plist) return plist[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const unit = /^Environment="HABBLAUD_USAGE_DIR=((?:[^"\\]|\\.)*)"$/m.exec(content);
  if (unit) return unit[1].replace(/\\(.)/g, '$1').replace(/%%/g, '%');
  return undefined;
}

/**
 * The usage file of the installed job: the HABBLAUD_USAGE_DIR saved in its plist or service, else the default folder
 * (never the HABBLAUD_USAGE_DIR of the current shell, which may differ from the one the job was installed with).
 */
export function installedUsageFile(platform: Platform, home: string): string {
  const files = jobFiles(platform, home);
  let content = '';
  try {
    if (files?.[0]) content = readFileSync(files[0].path, 'utf8');
  } catch {
    // not installed: the default folder
  }
  const saved = savedUsageDir(content);
  return join(saved && isAbsolute(saved) ? saved : usageDirOf({}, home), USAGE_FILE);
}

/** Extra environment a background job gets (launchd/systemd), passed on to the first run when the installer has it. */
const FIRST_RUN_ENV = ['USER', 'TMPDIR', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] as const;

/** Environment of the installer's first run: the job's, plus the extra variables above that this shell has. */
export function firstRunEnv(job: Job, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of FIRST_RUN_ENV) if (env[k]) out[k] = env[k];
  return { ...out, ...Object.fromEntries(jobEnv(job)) };
}

function logFileOf(home: string): string {
  return join(home, '.habblaud', 'logs', 'antigravity-usage.log');
}

function install(opts: RunOptions, ctx: RunContext): number {
  const { env, home, out, platform } = ctx;
  const isExec = ctx.isExecutable ?? canExecute;
  const files = jobFiles(platform, home);
  if (!files) {
    out(unsupported(platform));
    return 1;
  }
  const given = unsafeJob([
    ['HOME', home],
    ['HABBLAUD_USAGE_DIR', env.HABBLAUD_USAGE_DIR],
    ['--agy', opts.agy],
    ['--node', opts.node],
    [tr('the Habblaud folder'), ctx.helperPath],
  ]);
  if (given) {
    out(given);
    return 1;
  }
  const agy = findAgy(opts.agy, env, home, isExec);
  if (!agy) {
    out(opts.agy ? tr("✗ {0} isn't an executable file; nothing was changed.", [opts.agy]) : tr('✗ agy not found in PATH nor in ~/.local/bin; nothing was changed. Point to it with --agy <path>.'));
    return 1;
  }
  const node = opts.node ? resolve(opts.node) : ctx.nodePath;
  if (!isExec(node)) {
    out(tr("✗ {0} isn't an executable file; nothing was changed.", [node]));
    return 1;
  }
  const usageDir = env.HABBLAUD_USAGE_DIR?.trim() ? usageDirOf(env, home) : undefined;
  const job: Job = { node, helper: ctx.helperPath, agy, home, logFile: logFileOf(home), ...(usageDir ? { usageDir } : {}) };
  // Also the agy found in PATH and the node of this command.
  const unsafe = unsafeJob(jobValues(job));
  if (unsafe) {
    out(unsafe);
    return 1;
  }
  let planned: { path: string; content: string }[];
  try {
    planned = jobFiles(platform, home, job)!;
  } catch (err) {
    if (!(err instanceof FatalError)) throw err;
    out(err.message);
    return 1;
  }
  const commands = jobCommands(platform, home, ctx.uid, 'start');
  if (opts.dryRun) {
    for (const f of planned) {
      out(tr('~ {0} (dry run: nothing written):', [tildify(f.path, home)]));
      for (const line of f.content.trimEnd().split('\n')) out(`    ${line}`);
    }
    for (const c of commands) out(tr('~ would run: {0}', [c.join(' ')]));
    out(tr('~ would then run the helper once: {0}', [jobArgs(job).join(' ')]));
    return 0;
  }
  // The log folder is 700 even when it already existed; the log file is created 600 (an existing one is left as is).
  const logDir = dirname(job.logFile);
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  chmodSync(logDir, 0o700);
  try {
    writeFileSync(job.logFile, '', { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  for (const f of planned) {
    mkdirSync(dirname(f.path), { recursive: true });
    writeFileSync(f.path, f.content, { mode: 0o644 });
    out(tr('✓ {0} written', [tildify(f.path, home)]));
  }
  for (const c of commands) {
    const r = ctx.exec(c[0], c.slice(1));
    if (r.status !== 0 && !ignoresFailure(platform, c, 'start')) {
      out(tr("✗ couldn't start the job ({0}): {1}", [c.join(' '), r.stderr.slice(0, 300) || tr('exit code {0}', [String(r.status)])]));
      return 1;
    }
  }
  out(platform === 'darwin' ? tr('✓ launchd job {0} on: runs every 5 minutes and at login.', [JOB_LABEL]) : tr('✓ systemd timer {0}.timer on: runs every 5 minutes.', [UNIT_NAME]));
  const r = ctx.exec(job.node, jobArgs(job).slice(1), firstRunEnv(job, env));
  out(helperResult(r.status));
  if (platform === 'linux') out(tr('  To keep it running while you are logged out: loginctl enable-linger {0}', [ctx.user]));
  out(tr('  Usage written to {0}. Log: {1}. To undo: npm run antigravity-usage:uninstall', [tildify(usageFile(env, home), home), tildify(job.logFile, home)]));
  return 0;
}

function uninstall(opts: RunOptions, ctx: RunContext): number {
  const { home, out, platform } = ctx;
  const files = jobFiles(platform, home);
  if (!files) {
    out(unsupported(platform));
    return 1;
  }
  const present = files.filter((f) => existsSync(f.path));
  const usage = installedUsageFile(platform, home);
  const hasUsage = existsSync(usage);
  if (!present.length && !hasUsage) {
    out(tr("= the Antigravity usage job wasn't installed"));
    return 0;
  }
  const commands = present.length ? jobCommands(platform, home, ctx.uid, 'stop') : [];
  if (opts.dryRun) {
    for (const c of commands) out(tr('~ would run: {0}', [c.join(' ')]));
    for (const f of present) out(tr('~ would remove {0} (dry run: nothing removed)', [tildify(f.path, home)]));
    if (hasUsage) out(tr('~ would remove {0} (dry run: nothing removed)', [tildify(usage, home)]));
    return 0;
  }
  let failures = 0;
  // Stops first (the files are still there for systemctl disable), then removes the files.
  const [first, ...rest] = commands;
  if (first) ctx.exec(first[0], first.slice(1));
  for (const f of present) {
    rmSync(f.path, { force: true });
    out(tr('✓ {0} removed', [tildify(f.path, home)]));
  }
  for (const c of rest) {
    const r = ctx.exec(c[0], c.slice(1));
    if (r.status !== 0) {
      out(tr("! {0} didn't work: {1}", [c.join(' '), r.stderr.slice(0, 300) || tr('exit code {0}', [String(r.status)])]));
      failures++;
    }
  }
  if (hasUsage) {
    rmSync(usage, { force: true });
    out(tr('✓ {0} removed: the Antigravity card goes back to "no usage data yet"', [tildify(usage, home)]));
  }
  return failures ? 1 : 0;
}

function status(ctx: RunContext): number {
  const { home, out, platform } = ctx;
  const files = jobFiles(platform, home);
  if (!files) out(unsupported(platform));
  else {
    const present = files.filter((f) => existsSync(f.path));
    if (present.length !== files.length) out(present.length ? tr('• job: partly installed ({0}); run npm run antigravity-usage:install again', [present.map((f) => tildify(f.path, home)).join(', ')]) : tr('• job: not installed (npm run antigravity-usage:install)'));
    else {
      const check = platform === 'darwin' ? ['launchctl', 'print', `gui/${ctx.uid}/${JOB_LABEL}`] : ['systemctl', '--user', 'is-active', '--quiet', `${UNIT_NAME}.timer`];
      const on = ctx.exec(check[0], check.slice(1)).status === 0;
      out(on ? tr('• job: installed and on ({0}), every 5 minutes', [tildify(files[0].path, home)]) : tr('• job: installed but not running ({0}); run npm run antigravity-usage:install again', [tildify(files[0].path, home)]));
    }
  }
  const usage = installedUsageFile(platform, home);
  const last = lastNumbers(usage, ctx.now.getTime());
  out(`• ${usage}: ${last ?? tr('no numbers yet')}`);
  return 0;
}

/** Runs one command. Returns the exit code. */
export function run(opts: RunOptions, ctx: RunContext): number {
  if (opts.command === 'install') return install(opts, ctx);
  if (opts.command === 'uninstall') return uninstall(opts, ctx);
  return status(ctx);
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed === 'help') {
    console.log(USAGE);
    return;
  }
  const home = process.env.HOME || homedir();
  const info = userInfo();
  process.exitCode = run(parsed, {
    env: process.env,
    home,
    platform: process.platform,
    uid: process.getuid?.() ?? info.uid,
    user: info.username,
    now: new Date(),
    nodePath: process.execPath,
    helperPath: HELPER_SCRIPT,
    out: (l) => console.log(l),
    exec: realExec,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err: unknown) => {
    console.error(err instanceof FatalError ? tr('[antigravity-usage] Error: {0}', [err.message]) : tr('[antigravity-usage] Unexpected error: {0}', [String(err)]));
    process.exitCode = 1;
  });
}
