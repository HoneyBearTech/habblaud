// Brings up (or takes down) Habblaud in the local Docker. Runs on the HOST, with tsx:
//
//   npm run docker:up                 # detects the accounts, generates the override, builds and brings it up
//   npm run docker:up -- --no-build   # brings it up without rebuilding the image
//   npm run docker:down               # takes down the container
//
// What it does when bringing it up:
// 1. Finds the Claude Code config dirs on the host (same rule as the server: ~/.claude*,
//    CLAUDE_CONFIG_DIR or HABBLAUD_CLAUDE_DIRS) and reads the accounts' metadata with detectAccounts.
// 2. Generates docker-compose.override.yml mounting ONLY <account>/projects and <account>/sessions,
//    read-only, at /claude/<account>/... — never the account's whole folder, where credentials
//    and settings are — and the usage folder (~/.habblaud/usage, created if missing: the numbers of the mod or the
//    statusline tap, and antigravity-usage.json of the Antigravity usage helper) at /usage, also read-only. Passes
//    HABBLAUD_CLAUDE_DIRS, HABBLAUD_ACCOUNTS, HABBLAUD_USAGE_DIR and the host's time zone (TZ) to the container.
//    Codex accounts (~/.codex*, CODEX_HOME or HABBLAUD_CODEX_DIRS; HABBLAUD_CODEX=0 turns it off): ONLY
//    sessions/, archived_sessions/ and thread-writer-locks/ of each one, read-only, at /codex/<account>/... —
//    never auth.json, config.toml, shell_snapshots/, history.jsonl, logs or the SQLite files. They go in
//    HABBLAUD_CODEX_DIRS and, with `provider: 'codex'` and the HOST folder (where `codex queue` runs), in
//    HABBLAUD_ACCOUNTS. With a Codex account mounted, also the local key of the Codex hook (~/.habblaud/codex-hook.key,
//    created if missing, after the step 3 migration; only that file, read-only) at /keys/codex-hook.key, with that path
//    in HABBLAUD_CODEX_HOOK_KEY: in the container, every call of the hook only counts with the proof of that key. On
//    Linux without Docker Desktop, when your uid isn't the container user's (1000) and the key's group is yours alone,
//    the key becomes readable by that group (0640) and the container joins it (group_add); otherwise it stays 0600 and
//    a warning says the container can't read it.
//    Copilot CLI accounts (COPILOT_HOME or ~/.copilot with session-state/, or HABBLAUD_COPILOT_DIRS; HABBLAUD_COPILOT=0
//    turns it off): ONLY session-state/ (folder) and open-sessions-state.json (single file, skipped if missing) of
//    each one, read-only, at /copilot/<account>/... — never config.json, permissions-config.json, session-store.db*,
//    logs/, command-history-state.json, settings.json or hooks/. They go in HABBLAUD_COPILOT_DIRS and, with
//    `provider: 'copilot'` and the HOST folder (and the account's `creditLimit`, when set), in HABBLAUD_ACCOUNTS.
//    HABBLAUD_COPILOT_CREDIT_LIMIT (the monthly AI-credit allowance for the usage bar) goes in too, when valid; when
//    invalid it is written EMPTY (so compose's `${...:-}` pass-through can't hand the raw string in), with one
//    warning, and so is an invalid `creditLimit` of a Copilot account in the host's HABBLAUD_ACCOUNTS (one warning).
//    Antigravity CLI accounts (~/.gemini/antigravity-cli with conversations/, or HABBLAUD_ANTIGRAVITY_DIRS;
//    HABBLAUD_ANTIGRAVITY=0 turns it off): ONLY conversations/ of each one, read-only, at
//    /antigravity/<account>/conversations — never its sign-in, settings, logs or anything else in the folder. They go
//    in HABBLAUD_ANTIGRAVITY_DIRS and, with `provider: 'antigravity'` and the HOST folder, in HABBLAUD_ACCOUNTS.
//    Read-only is enough: the server reads copies of the conversations in its own temporary folder (/tmp).
// 3. Migrates what is left of the old name (CodeTown, up to 0.3.2): ~/.codetown becomes ~/.habblaud, the
//    `codetown` container and the codetown_default network are removed and, if the new volume doesn't exist yet,
//    the data from codetown_codetown-data is copied into it (the old one stays, to delete by hand). Warns about
//    CODETOWN_* in the environment and in .env, which no longer apply.
// 4. Runs `docker compose up -d --build`, waits for /api/health and shows the URL.
// 5. Says at the end whether Habblaud World is on (HABBLAUD_WORLD_URL from the environment or from .env, checked as
//    the server checks it) and for which server; without the variable, it comes on pointing at server.habblaud.com
//    ("(default)"), and HABBLAUD_WORLD=0 turns everything off.
// 6. Updates the Habblaud mod in the accounts where it is ALREADY installed with another version (after
//    updating Habblaud): rereads the marketplace from this folder and runs `claude plugin update` with each
//    account's CLAUDE_CONFIG_DIR. Never installs by itself; if `claude` is missing or fails, it is only a warning.
//    In an account with the mod and without the messages plugin (which came later), it only gives the tip to run
//    npm run mod:install.
//
// Live 5h/weekly usage: the Habblaud mod (npm run mod:install; Claude Code 2.1.287+) or, in
// earlier versions, the statusline tap (npm run usage:install). Both write the numbers to the folder
// mounted at /usage. Without them, the /usage cache read from the accounts at startup is used.
// Antigravity 5h/weekly usage: the helper that runs on the host (npm run antigravity-usage:install) writes
// antigravity-usage.json to the same folder; nothing more is mounted. The summary at the end says whether it is up to date.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AccountInfo, SourceInfo } from '../shared/types';
import { codexDirsRefused, detectAccounts, discoverClaudeDirs, type DetectedAccount } from '../server/accounts/detect';
import { detectCodexAccounts, discoverCodexDirs } from '../server/sources/codex/accounts';
import { HOOK_KEY_ENV, HOOK_KEY_FILE, type HookKeyResult, readHookKey } from '../server/codex/key';
import { copilotOverrides, CREDIT_LIMIT_ENV, detectCopilotAccounts, discoverCopilotDirs, parseCreditLimit } from '../server/sources/copilot/accounts';
import { detectAntigravityAccounts, discoverAntigravityDirs } from '../server/sources/antigravity/accounts';
import { describeStateMigration, LEGACY_NAME, legacyEnvWarning, migrateLegacyStateDir } from '../server/legacy';
import { makeClaudeRunner, MIN_CLAUDE_VERSION, readPackageVersion, updateInstalledMods, type ModUpdateResult } from './mod-install';
import { tr } from '../shared/i18n';
import { readEnvValue } from '../server/remote/envfile';
import { isTruthy, parseWorldConfig } from '../server/config';
import { ensureServerCert, remoteTargets, remoteTlsBase, tlsPaths } from '../server/remote/tls';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOME = process.env.HOME || homedir();
const STATE_DIR = join(HOME, '.habblaud');
const OVERRIDE_FILE = join(ROOT, 'docker-compose.override.yml');
/** This folder's .env, which Compose reads by itself. */
const ENV_FILE = join(ROOT, '.env');
/** Usage captured on the host by the Habblaud mod or by the statusline tap (scripts/statusline-tap.mjs). */
const USAGE_DIR = process.env.HABBLAUD_USAGE_DIR?.trim() ? resolve(process.env.HABBLAUD_USAGE_DIR.trim()) : join(STATE_DIR, 'usage');
/** Where that folder appears in the container. */
const CONTAINER_USAGE_DIR = '/usage';
/** Where the container reads the remote access certificate (server/http/remote.ts). */
const CONTAINER_REMOTE_TLS_DIR = '/remote-tls';
const SERVICE = 'habblaud';
/** Root of the mounts inside the container: /claude/<account>/{projects,sessions}. */
const CONTAINER_ROOT = '/claude';
/** Only these subfolders of each account go into the container. */
const MOUNTED_SUBDIRS = ['projects', 'sessions'] as const;
/** Root of the Codex mounts inside the container: /codex/<account>/{sessions,archived_sessions,thread-writer-locks}. */
const CODEX_CONTAINER_ROOT = '/codex';
/**
 * Only these subfolders of each Codex folder go into the container (the conversations and the locks of the open sessions).
 * auth.json, config.toml, shell_snapshots/, history.jsonl, logs and the SQLite files stay on the host.
 */
export const CODEX_MOUNTED_SUBDIRS = ['sessions', 'archived_sessions', 'thread-writer-locks'] as const;
/** Root of the Copilot mounts inside the container: /copilot/<account>/{session-state,open-sessions-state.json}. */
const COPILOT_CONTAINER_ROOT = '/copilot';
/** The folder of each Copilot home that goes into the container (the events and workspace.yaml of each session). */
export const COPILOT_MOUNTED_SUBDIRS = ['session-state'] as const;
/** The single file of each Copilot home that goes into the container (the open sessions: only a hint). */
export const COPILOT_MOUNTED_FILES = ['open-sessions-state.json'] as const;
/** Root of the Antigravity mounts inside the container: /antigravity/<account>/conversations. */
const ANTIGRAVITY_CONTAINER_ROOT = '/antigravity';
/** The only folder of each Antigravity home that goes into the container (one SQLite database per conversation). */
export const ANTIGRAVITY_MOUNTED_SUBDIRS = ['conversations'] as const;
/**
 * Where the local key of the Codex hook (server/codex/key.ts) shows up in the container. The file name has to be
 * HOOK_KEY_FILE: the server reads the folder of HABBLAUD_CODEX_HOOK_KEY with readHookKey.
 */
export const CONTAINER_HOOK_KEY = posix.join('/keys', HOOK_KEY_FILE);
/** uid of the image's `node` user (Dockerfile: `USER node`), who reads the mounted key. */
export const CONTAINER_UID = 1000;
const DEFAULT_PORT = 4747;
const HEALTH_TIMEOUT_MS = 120_000;
/** Image and data volume as Compose names them (`name: habblaud` in docker-compose.yml). */
const IMAGE = 'habblaud:local';
const DATA_VOLUME = 'habblaud_habblaud-data';
/** The same in CodeTown (up to 0.3.2), only for the migration: fixed container_name, default network, volume and image. */
const LEGACY_DOCKER = {
  container: LEGACY_NAME,
  network: `${LEGACY_NAME}_default`,
  volume: `${LEGACY_NAME}_${LEGACY_NAME}-data`,
  image: `${LEGACY_NAME}:local`,
} as const;

const USAGE = tr("Usage: npm run docker:up [-- options]\n\nOptions:\n  --no-build   starts without rebuilding the image\n  --down       stops the container (same as npm run docker:down)\n  -h, --help   shows this help\n\nVariables: HABBLAUD_PORT (host port, default {0}), HABBLAUD_CLAUDE_DIRS\n(comma-separated config dirs, if the accounts aren't in ~/.claude*), HABBLAUD_CODEX_DIRS\n(Codex folders, if they aren't in ~/.codex* or CODEX_HOME), HABBLAUD_CODEX=0 (without Codex),\nHABBLAUD_COPILOT_DIRS (Copilot CLI folders, if they aren't COPILOT_HOME or ~/.copilot) and\nHABBLAUD_COPILOT=0 (without Copilot).", [DEFAULT_PORT]);

// ---------------------------------------------------------------------------------------------
// Terminal output
// ---------------------------------------------------------------------------------------------

const say = (msg: string) => console.log(`[docker-up] ${msg}`);
const warn = (msg: string) => console.warn(tr('[docker-up] Warning: {0}', [msg]));

class FatalError extends Error {}

function fail(msg: string): never {
  throw new FatalError(msg);
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** " · usage up to date" (or outdated, or none) after an account's line; '' when the server didn't say. */
export function usageNote(status: AccountInfo['usageStatus'] | undefined): string {
  return status ? ` · ${USAGE_STATUS[status]}` : '';
}

const USAGE_STATUS: Record<AccountInfo['usageStatus'], string> = {
  ok: tr('usage up to date'),
  stale: tr('usage outdated'),
  disabled: tr('no usage data'),
};

// ---------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------

export interface Options {
  down: boolean;
  build: boolean;
  help: boolean;
}

export function parseArgs(argv: string[]): Options {
  const opts: Options = { down: false, build: true, help: false };
  for (const arg of argv) {
    if (arg === '--down') opts.down = true;
    else if (arg === '--no-build') opts.build = false;
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else fail(tr('unknown option: {0}\n\n{1}', [arg, USAGE]));
  }
  return opts;
}

export function hostPort(env: NodeJS.ProcessEnv): number {
  const raw = env.HABBLAUD_PORT?.trim();
  if (!raw) return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) fail(tr('Invalid HABBLAUD_PORT: "{0}" (use a number from 1 to 65535).', [raw]));
  return port;
}

// ---------------------------------------------------------------------------------------------
// Mount plan and Compose override (pure functions, no side effects)
// ---------------------------------------------------------------------------------------------

export interface BindMount {
  /** Real path on the host (symlinks resolved: Docker Desktop doesn't follow them). */
  source: string;
  /** Path inside the container. */
  target: string;
}

export interface AccountMount {
  account: DetectedAccount;
  /** The account's config dir on the host. */
  hostDir: string;
  /** Where the account appears in the container: /claude/<id>. */
  mountDir: string;
  binds: BindMount[];
}

/** Usage windows the server shows (the other cache keys are ignored). */
const USAGE_WINDOWS = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'] as const;

type CachedWindow = { utilization: unknown; resets_at?: unknown };
type CachedUsage = { fetchedAtMs: unknown; utilization: Partial<Record<(typeof USAGE_WINDOWS)[number], CachedWindow>> };

export interface AccountPayload {
  id: string;
  /** Only on Codex, Copilot and Antigravity accounts (absent = Claude Code). */
  provider?: 'codex' | 'copilot' | 'antigravity';
  configDir: string;
  mountDir: string;
  short: string;
  name: string;
  email?: string;
  organization?: string;
  plan?: string;
  color: string;
  cachedUsage?: CachedUsage;
  /** Copilot only: the account's monthly AI-credit allowance (from the host's HABBLAUD_ACCOUNTS). */
  creditLimit?: number;
}

/** Real path of an existing folder, or undefined. */
function realDir(p: string): string | undefined {
  try {
    const real = realpathSync(p);
    return statSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Mounts only projects/ and sessions/ of each account (the ones that exist). `accounts` comes from
 * detectAccounts(dirs) and is in the same order as `dirs`; the id (disambiguated basename) becomes the
 * folder name in the container, so the server in there derives exactly the same id.
 */
export function planMounts(dirs: string[], accounts: DetectedAccount[], resolveDir: (p: string) => string | undefined = realDir): AccountMount[] {
  const out: AccountMount[] = [];
  dirs.forEach((hostDir, i) => {
    const account = accounts[i];
    const mountDir = posix.join(CONTAINER_ROOT, account.id);
    const binds: BindMount[] = [];
    for (const sub of MOUNTED_SUBDIRS) {
      const source = resolveDir(join(hostDir, sub));
      if (source) binds.push({ source, target: posix.join(mountDir, sub) });
    }
    if (binds.length) out.push({ account, hostDir, mountDir, binds });
  });
  return out;
}

/**
 * Mounts only sessions/, archived_sessions/ and thread-writer-locks/ of each Codex folder (the ones that exist), in
 * /codex/<id>. `accounts` comes from detectCodexAccounts(dirs), in the same order as `dirs`; the id becomes the
 * folder name in the container, so the server in there derives the same id.
 */
export function planCodexMounts(dirs: string[], accounts: DetectedAccount[], resolveDir: (p: string) => string | undefined = realDir): AccountMount[] {
  const out: AccountMount[] = [];
  dirs.forEach((hostDir, i) => {
    const account = accounts[i];
    const mountDir = posix.join(CODEX_CONTAINER_ROOT, account.id);
    const binds: BindMount[] = [];
    for (const sub of CODEX_MOUNTED_SUBDIRS) {
      const source = resolveDir(join(hostDir, sub));
      if (source) binds.push({ source, target: posix.join(mountDir, sub) });
    }
    if (binds.length) out.push({ account, hostDir, mountDir, binds });
  });
  return out;
}

/** `path` is `root` or inside it (both already real paths). */
function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** `path` is inside `root` and is not `root` itself (both already real paths). */
export function isStrictlyInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Real path of an existing regular file, or undefined. */
function realFile(p: string): string | undefined {
  try {
    const real = realpathSync(p);
    return statSync(real).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Mounts only session-state/ (folder) and open-sessions-state.json (single file, skipped if missing) of each Copilot
 * folder, in /copilot/<id>. `accounts` comes from detectCopilotAccounts(dirs), in the same order as `dirs`; the id
 * becomes the folder name in the container, so the server in there derives the same id. A home without
 * session-state/ is not mounted. Each source, after realpath, must still be inside the realpath of the home: one that a
 * symlink takes outside it is not mounted (`onOutside` gets the path and the home; by default, a warning line).
 */
export function planCopilotMounts(
  dirs: string[],
  accounts: DetectedAccount[],
  resolveDir: (p: string) => string | undefined = realDir,
  resolveFile: (p: string) => string | undefined = realFile,
  onOutside: (path: string, hostDir: string) => void = (path, hostDir) => warn(tr('{0} points outside {1}; not mounted.', [tildify(path), tildify(hostDir)])),
): AccountMount[] {
  const out: AccountMount[] = [];
  dirs.forEach((hostDir, i) => {
    const account = accounts[i];
    const realHome = resolveDir(hostDir);
    if (!realHome) return;
    const mountDir = posix.join(COPILOT_CONTAINER_ROOT, account.id);
    const binds: BindMount[] = [];
    const add = (path: string, source: string | undefined, target: string) => {
      if (!source) return;
      if (isInside(realHome, source)) binds.push({ source, target });
      else onOutside(path, hostDir);
    };
    for (const sub of COPILOT_MOUNTED_SUBDIRS) add(join(hostDir, sub), resolveDir(join(hostDir, sub)), posix.join(mountDir, sub));
    if (!binds.length) return;
    for (const file of COPILOT_MOUNTED_FILES) add(join(hostDir, file), resolveFile(join(hostDir, file)), posix.join(mountDir, file));
    out.push({ account, hostDir, mountDir, binds });
  });
  return out;
}

/** Metadata of the Copilot accounts for HABBLAUD_ACCOUNTS: `provider: 'copilot'` and the HOST folder in `configDir`. */
export function copilotAccountsPayload(mounts: AccountMount[]): AccountPayload[] {
  return mounts.map(({ account: a, hostDir, mountDir }) => {
    const payload: AccountPayload = { id: a.id, provider: 'copilot', configDir: hostDir, mountDir, short: a.short, name: a.name, color: a.color };
    if (a.creditLimit !== undefined) payload.creditLimit = a.creditLimit;
    return payload;
  });
}

/**
 * HABBLAUD_COPILOT_CREDIT_LIMIT of whoever runs docker:up, checked: a positive number goes into the container;
 * anything else is written empty (`invalid`: docker:up warns once, see copilotCreditWarnings).
 */
export function copilotCreditLimit(env: NodeJS.ProcessEnv): { limit?: number; invalid: boolean } {
  return parseCreditLimit(env[CREDIT_LIMIT_ENV]);
}

/**
 * The warnings about the AI-credit allowance in the environment of whoever runs docker:up: one for an invalid
 * HABBLAUD_COPILOT_CREDIT_LIMIT and one (however many accounts) for an invalid Copilot `creditLimit` in
 * HABBLAUD_ACCOUNTS (that account falls back to HABBLAUD_COPILOT_CREDIT_LIMIT). The same texts as the server's.
 */
export function copilotCreditWarnings(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  if (copilotCreditLimit(env).invalid) out.push(tr('{0} must be a positive number (e.g. 1500); ignored.', [CREDIT_LIMIT_ENV]));
  if (copilotOverrides(env.HABBLAUD_ACCOUNTS).some((o) => parseCreditLimit(o.creditLimit).invalid))
    out.push(tr('HABBLAUD_ACCOUNTS: a Copilot creditLimit must be a positive number (e.g. 1500); ignored.'));
  return out;
}

/**
 * Mounts only conversations/ of each Antigravity folder, in /antigravity/<id>/conversations. `accounts` comes from
 * detectAntigravityAccounts(dirs), in the same order as `dirs`; the id becomes the folder name in the container, so the
 * server in there derives the same id. A home without conversations/ is not mounted. The source, after realpath, must
 * be a directory strictly inside the realpath of the home (never the home itself: `conversations -> .` would mount the
 * sign-in and settings too): one that a symlink takes outside it, or back to the home, is not mounted (`onOutside` gets
 * the path and the home; by default, a warning line).
 */
export function planAntigravityMounts(
  dirs: string[],
  accounts: DetectedAccount[],
  resolveDir: (p: string) => string | undefined = realDir,
  onOutside: (path: string, hostDir: string) => void = (path, hostDir) => warn(tr('{0} points outside {1}; not mounted.', [tildify(path), tildify(hostDir)])),
): AccountMount[] {
  const out: AccountMount[] = [];
  dirs.forEach((hostDir, i) => {
    const account = accounts[i];
    const realHome = resolveDir(hostDir);
    if (!realHome) return;
    const mountDir = posix.join(ANTIGRAVITY_CONTAINER_ROOT, account.id);
    const binds: BindMount[] = [];
    for (const sub of ANTIGRAVITY_MOUNTED_SUBDIRS) {
      const path = join(hostDir, sub);
      const source = resolveDir(path);
      if (!source) continue;
      if (isStrictlyInside(realHome, source)) binds.push({ source, target: posix.join(mountDir, sub) });
      else onOutside(path, hostDir);
    }
    if (binds.length) out.push({ account, hostDir, mountDir, binds });
  });
  return out;
}

/** Metadata of the Antigravity accounts for HABBLAUD_ACCOUNTS: `provider: 'antigravity'` and the HOST folder. */
export function antigravityAccountsPayload(mounts: AccountMount[]): AccountPayload[] {
  return mounts.map(({ account: a, hostDir, mountDir }) => ({ id: a.id, provider: 'antigravity', configDir: hostDir, mountDir, short: a.short, name: a.name, color: a.color }));
}

/** HABBLAUD_ANTIGRAVITY turned off (0, false, off, no) in the environment of whoever runs docker:up. */
export function antigravityDisabled(env: NodeJS.ProcessEnv): boolean {
  const v = env.HABBLAUD_ANTIGRAVITY?.trim();
  return !!v && !/^(1|true|yes|sim|on)$/i.test(v);
}

/** HABBLAUD_COPILOT turned off (0, false, off, no) in the environment of whoever runs docker:up. */
export function copilotDisabled(env: NodeJS.ProcessEnv): boolean {
  const v = env.HABBLAUD_COPILOT?.trim();
  return !!v && !/^(1|true|yes|sim|on)$/i.test(v);
}

/** Metadata of the Codex accounts for HABBLAUD_ACCOUNTS: `provider: 'codex'` and the HOST folder in `configDir`. */
export function codexAccountsPayload(mounts: AccountMount[]): AccountPayload[] {
  return mounts.map(({ account: a, hostDir, mountDir }) => {
    const p: AccountPayload = { id: a.id, provider: 'codex', configDir: hostDir, mountDir, short: a.short, name: a.name, color: a.color };
    if (a.plan) p.plan = a.plan;
    return p;
  });
}

/** The service of docker-compose.yml whose environment the server gets. */
const COMPOSE_SERVICE = 'habblaud';
/** How long `docker compose config` may take; past it, the switch is unresolved. */
export const COMPOSE_CONFIG_TIMEOUT_MS = 20_000;

/** The files Compose looks for when no file is named (compose-go's defaults), base and override, in its order. */
const COMPOSE_DEFAULT_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];
const COMPOSE_DEFAULT_OVERRIDES = ['compose.override.yaml', 'compose.override.yml', 'docker-compose.override.yaml', 'docker-compose.override.yml'];

/**
 * The Compose files of the real launch (`docker compose up` in `root`, which names no file), minus only the override
 * docker:up generates (`override`): `COMPOSE_FILE` split by `COMPOSE_PATH_SEPARATOR` (default `:`, `;` on Windows),
 * paths relative to `root`; without it, Compose's own defaults found in `root` (the first base file and the first
 * override file). [] = nothing left to read.
 */
export function composeFilesForLookup(env: NodeJS.ProcessEnv, root: string, override: string, exists: (file: string) => boolean, platform: NodeJS.Platform = process.platform): string[] {
  const listed = env.COMPOSE_FILE?.trim();
  let files: string[];
  if (listed) {
    const sep = env.COMPOSE_PATH_SEPARATOR || (platform === 'win32' ? ';' : ':');
    files = listed.split(sep).map((f) => f.trim()).filter(Boolean);
  } else {
    const base = COMPOSE_DEFAULT_FILES.find((f) => exists(join(root, f)));
    const extra = base ? COMPOSE_DEFAULT_OVERRIDES.find((f) => exists(join(root, f))) : undefined;
    files = [base, extra].filter((f): f is string => !!f);
  }
  return files.filter((f) => resolve(root, f) !== resolve(override));
}

/** What running `docker compose config` gave (the fields of spawnSync's result that count). */
export interface ComposeRun {
  status: number | null;
  stdout?: string | null;
  signal?: string | null;
  error?: { code?: string; message?: string };
}

/** Runs `docker <args>` (the real one: spawnSync with a timeout); injectable for tests. */
export type ComposeRunner = (args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }) => ComposeRun;

const spawnRunner: ComposeRunner = (args, opts) =>
  spawnSync('docker', args, { cwd: opts.cwd, env: opts.env, encoding: 'utf8', timeout: opts.timeoutMs, maxBuffer: 16 * 1024 * 1024 }) as ComposeRun;

/**
 * Whether Codex is off in the container, from Compose's own resolved configuration: `services.habblaud.environment
 * .HABBLAUD_CODEX` of `docker compose config --format json`, read the way the server does (empty or missing = on;
 * otherwise on only when truthy, isTruthy). Never a guess: a run that failed, timed out or gave no configuration with
 * that service is `unresolved` (with the reason).
 */
export function codexSwitchFromCompose(run: ComposeRun): { disabled: boolean } | { unresolved: string } {
  if (run.error) return { unresolved: run.error.code === 'ETIMEDOUT' ? `timed out after ${COMPOSE_CONFIG_TIMEOUT_MS / 1000} s` : (run.error.code ?? run.error.message ?? 'error') };
  if (run.status !== 0) return { unresolved: run.signal ? `stopped (${run.signal})` : `exit code ${run.status}` };
  let service: unknown;
  try {
    service = (JSON.parse(run.stdout ?? '') as { services?: Record<string, unknown> }).services?.[COMPOSE_SERVICE];
  } catch {
    return { unresolved: 'output is not JSON' };
  }
  if (!service || typeof service !== 'object') return { unresolved: `no "${COMPOSE_SERVICE}" service` };
  const env = (service as { environment?: unknown }).environment;
  let raw: unknown;
  if (Array.isArray(env)) {
    // The list form (`- KEY=value`); the last one wins.
    for (const item of env) if (typeof item === 'string' && item.startsWith('HABBLAUD_CODEX=')) raw = item.slice('HABBLAUD_CODEX='.length);
  } else if (env && typeof env === 'object') {
    raw = (env as Record<string, unknown>).HABBLAUD_CODEX;
  }
  const value = raw === undefined || raw === null ? '' : String(raw).trim();
  return { disabled: !!value && !isTruthy(value) };
}

/**
 * HABBLAUD_CODEX as the real launch will resolve it: `docker compose [-f <file>...] config --format json` in `root`
 * with the launch's files (composeFilesForLookup: without only our override) and environment (`env` plus the
 * HABBLAUD_PORT docker:up passes), within COMPOSE_CONFIG_TIMEOUT_MS. `unresolved` when it can't be told.
 */
export function resolveCodexSwitch(o: {
  env: NodeJS.ProcessEnv;
  port: number;
  root: string;
  override: string;
  exists: (file: string) => boolean;
  platform?: NodeJS.Platform;
  run?: ComposeRunner;
}): { disabled: boolean } | { unresolved: string } {
  const files = composeFilesForLookup(o.env, o.root, o.override, o.exists, o.platform);
  if (!files.length) return { unresolved: 'no Compose file besides the generated override' };
  const args = ['compose', ...files.flatMap((f) => ['-f', f]), 'config', '--format', 'json'];
  return codexSwitchFromCompose((o.run ?? spawnRunner)(args, { cwd: o.root, env: composeEnv(o.env, o.port), timeoutMs: COMPOSE_CONFIG_TIMEOUT_MS }));
}

/** The environment of every `docker compose` docker:up runs: the shell's, with its HABBLAUD_PORT (it wins over a .env). */
function composeEnv(env: NodeJS.ProcessEnv, port: number): NodeJS.ProcessEnv {
  return { ...env, HABBLAUD_PORT: String(port) };
}

/**
 * From the Claude Code usage cache (`cachedUsageUtilization`) only the collection date goes through and, for
 * each window shown, the percentage and the reset time. Account identifiers, spending and
 * the other fields stay out (the container's environment is visible in `docker inspect`).
 */
export function sanitizeCachedUsage(raw: unknown): CachedUsage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const c = raw as Record<string, unknown>;
  const fetchedAtMs = c.fetchedAtMs ?? c.fetchedAt;
  if (fetchedAtMs === undefined || !c.utilization || typeof c.utilization !== 'object') return undefined;
  const util = c.utilization as Record<string, unknown>;
  const out: CachedUsage = { fetchedAtMs, utilization: {} };
  for (const key of USAGE_WINDOWS) {
    const w = util[key];
    if (!w || typeof w !== 'object') continue;
    const { utilization, resets_at } = w as Record<string, unknown>;
    if (utilization === undefined || utilization === null) continue;
    out.utilization[key] = resets_at === undefined || resets_at === null ? { utilization } : { utilization, resets_at };
  }
  return Object.keys(out.utilization).length ? out : undefined;
}

/** Metadata of the accounts for HABBLAUD_ACCOUNTS (the container does not see the host's .claude.json). */
export function accountsPayload(mounts: AccountMount[]): AccountPayload[] {
  return mounts.map(({ account: a, mountDir }) => {
    const p: AccountPayload = { id: a.id, configDir: a.configDir, mountDir, short: a.short, name: a.name, color: a.color };
    if (a.email) p.email = a.email;
    if (a.organization) p.organization = a.organization;
    if (a.plan) p.plan = a.plan;
    const cached = sanitizeCachedUsage(a.cachedUsage);
    if (cached) p.cachedUsage = cached;
    return p;
  });
}

/**
 * Safe YAML scalar: JSON string (valid as a double-quoted YAML string) with `$`
 * doubled, so that Compose does not try to interpolate variables inside the values.
 */
export function yamlString(value: string): string {
  return JSON.stringify(value.replaceAll('$', '$$$$'));
}

/**
 * Host time zone (TZ or the system's), for the container: without it the container's Node uses UTC and
 * the "day" of the timelapse and of the day panel would roll over at 21:00 Brasília time. Undefined if invalid.
 */
export function hostTimeZone(env: NodeJS.ProcessEnv = process.env): string | undefined {
  let tz = env.TZ?.trim().replace(/^:/, '');
  if (!tz) {
    try {
      tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      return undefined;
    }
  }
  return tz && /^[A-Za-z0-9_+\-]+(?:\/[A-Za-z0-9_+\-]+)*$/.test(tz) ? tz : undefined;
}

/** `docker info --format '{{.OperatingSystem}}'` says Docker Desktop (otherwise Docker Engine, e.g. "Ubuntu 24.04 LTS"). */
export function isDockerDesktop(operatingSystem: string): boolean {
  return /docker desktop/i.test(operatingSystem);
}

/**
 * Does the hook key need to be read by its group (mode 0640, with the container joining that group)? Only with Docker
 * on Linux without Docker Desktop: there the mounted file keeps its owner from the host, and with another uid the
 * container's `node` (CONTAINER_UID) can't read a 0600 key. On Docker Desktop, file sharing takes care of the owner.
 * The group still has to be private (isPrivateGroup).
 */
export function keyNeedsGroup(platform: NodeJS.Platform, hostUid: number | undefined, dockerDesktop: boolean): boolean {
  return platform === 'linux' && !dockerDesktop && hostUid !== undefined && hostUid !== CONTAINER_UID;
}

/**
 * Do passwd, group and initgroups come only from the local files, by the text of /etc/nsswitch.conf? Yes when there is
 * no file (undefined; glibc then uses the files), or when it has a passwd line and a group line, and every passwd, group and
 * initgroups line lists only `files` or `compat` (the `[...]` actions don't count; with no initgroups line, it follows
 * group). Any other source (systemd, sss, ldap, nis, winbind...), a missing passwd or group line, or a file that
 * can't be read (null): no.
 */
export function localFilesOnly(nsswitch: string | null | undefined): boolean {
  if (nsswitch === undefined) return true;
  if (nsswitch === null) return false;
  const seen = new Set<string>();
  for (const raw of nsswitch.split(/\r?\n/)) {
    const m = /^\s*(passwd|group|initgroups)\s*:(.*)$/.exec(raw.replace(/#.*/, ''));
    if (!m) continue;
    seen.add(m[1]);
    const sources = m[2].replace(/\[[^\]]*\]/g, ' ').split(/\s+/).filter(Boolean);
    if (!sources.length || sources.some((src) => src !== 'files' && src !== 'compat')) return false;
  }
  return seen.has('passwd') && seen.has('group');
}

/**
 * The system's own account lookup (`getent <db> [key]`, every source nsswitch.conf lists): its output, or undefined
 * when it is missing or fails.
 */
export type AccountLookup = (db: 'group' | 'passwd', key?: string) => string | undefined;

/** getent on this computer (AccountLookup). */
export function getentLookup(db: 'group' | 'passwd', key?: string): string | undefined {
  const r = spawnSync('getent', key === undefined ? [db] : [db, key], { encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 && typeof r.stdout === 'string' ? r.stdout : undefined;
}

/** /etc/nsswitch.conf: its text, undefined when there is none (glibc then uses the local files), null when it exists but can't be read. */
export function readNsswitch(file = '/etc/nsswitch.conf'): string | null | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    return (err as { code?: unknown }).code === 'ENOENT' ? undefined : null;
  }
}

const accountRows = (db: string) =>
  db
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.trimStart().startsWith('#'))
    .map((l) => l.split(':'));
const numericId = (v: string | undefined) => (v !== undefined && /^\d+$/.test(v.trim()) ? Number(v) : undefined);

/**
 * Does the system's own lookup show someone else in the group `gid`: another member (`getent group <gid>`) or another
 * user with it as primary group (`getent passwd`)? Only an extra reason to refuse: an empty or failing answer proves
 * nothing and never grants.
 */
function lookupShowsOthers(gid: number, uid: number, me: string, lookup: AccountLookup): boolean {
  const group = accountRows(lookup('group', String(gid)) ?? '').filter((f) => f.length >= 3 && numericId(f[2]) === gid);
  if (group.some((g) => (g[3] ?? '').split(',').some((m) => m.trim() && m.trim() !== me))) return true;
  const passwd = accountRows(lookup('passwd') ?? '');
  return passwd.some((f) => f.length >= 4 && numericId(f[3]) === gid && numericId(f[2]) !== uid);
}

/**
 * Is the group `gid` the user `uid`'s alone (a private group)? Only then may the hook key be 0640, and only when that
 * can be proven from the local files, so anything else keeps 0600:
 * - nsswitch.conf (`nsswitch`; undefined = no file, null = unreadable) lists only the local files for passwd, group and
 *   initgroups (localFilesOnly);
 * - by the texts of /etc/group and /etc/passwd: every /etc/group row with that GID (a group may be split over several
 *   rows) lists no member but the user, no other /etc/passwd user has it as primary group, and no NIS `+`/`-` lines;
 * - the system's own lookup (`lookup`, getent), if given, shows no one else either (lookupShowsOthers: it can only
 *   refuse, never grant).
 */
export function isPrivateGroup(gid: number, uid: number, groupDb: string, passwdDb: string, nsswitch?: string | null, lookup?: AccountLookup): boolean {
  if (!localFilesOnly(nsswitch)) return false;
  const passwd = accountRows(passwdDb);
  const group = accountRows(groupDb);
  if ([...passwd, ...group].some((f) => /^[+-]/.test(f[0]))) return false;
  const users = passwd.filter((f) => f.length >= 4);
  const me = users.find((f) => numericId(f[2]) === uid)?.[0];
  const groups = group.filter((f) => f.length >= 3 && numericId(f[2]) === gid);
  if (!me || !groups.length) return false;
  const members = groups.flatMap((g) => (g[3] ?? '').split(',').map((m) => m.trim()).filter(Boolean));
  if (members.some((m) => m !== me)) return false;
  if (users.some((f) => numericId(f[3]) === gid && numericId(f[2]) !== uid)) return false;
  return !(lookup && lookupShowsOthers(gid, uid, me, lookup));
}

/**
 * How the hook key is lent to the container: `mode` of the key on the host and, when the container reads it through
 * its group, `groupAdd` (that group, for group_add). `gid` = the group the key file really has. `nsswitch`: the text
 * of /etc/nsswitch.conf (undefined = no file, null = unreadable); `lookup`: the system's account lookup (getent, only
 * an extra reason to refuse). `warning`: the container needs the group and it can't be proven yours alone from the
 * local files, so the key stays 0600 and the container can't read it.
 */
export function hookKeyAccess(o: {
  platform: NodeJS.Platform;
  uid: number | undefined;
  gid: number | undefined;
  dockerDesktop: boolean;
  groupDb: string;
  passwdDb: string;
  nsswitch?: string | null;
  lookup?: AccountLookup;
}): { mode: number; groupAdd?: number; warning?: string } {
  if (!keyNeedsGroup(o.platform, o.uid, o.dockerDesktop)) return { mode: 0o600 };
  if (o.uid !== undefined && o.gid !== undefined && isPrivateGroup(o.gid, o.uid, o.groupDb, o.passwdDb, o.nsswitch, o.lookup)) return { mode: 0o640, groupAdd: o.gid };
  return {
    mode: 0o600,
    warning: tr(
      "the Codex hook key stays readable only by you (0600): its group read is given only when your accounts come from the local files alone (/etc/passwd, /etc/group; files or compat in /etc/nsswitch.conf) and the group is yours alone, and that couldn't be proven here. The container's user (uid {0}) can't read the key, so Codex hook events won't reach Habblaud in Docker and approvals stay in the terminal. To have them, run docker:up as a user with uid {0}, or run Habblaud outside Docker (npm start).",
      [CONTAINER_UID],
    ),
  };
}

/**
 * `usageDir`: host folder with the usage captured by the statusline tap (already existing; real path),
 * mounted read-only at /usage. `timeZone`: the host's time zone, passed on as TZ. `codex`: mounts of the Codex
 * accounts (planCodexMounts). `copilot`: mounts of the Copilot accounts (planCopilotMounts). `copilotCreditLimit`:
 * HABBLAUD_COPILOT_CREDIT_LIMIT, already checked (copilotCreditLimit): a valid one goes in with Copilot accounts; an
 * invalid one is always written empty, so compose's pass-through of the raw value can't reach the container.
 * `antigravity`: mounts of the Antigravity accounts (planAntigravityMounts). `hookKey`: real path, on the host, of
 * the local key of the Codex hook (only that file), mounted read-only at /keys/codex-hook.key, with that path in
 * HABBLAUD_CODEX_HOOK_KEY. `hookKeyGid`: the key's group, added to the container's process (group_add) when it only
 * reads the key through its group (hookKeyAccess).
 */
export function renderOverride(
  mounts: AccountMount[],
  generatedAt: Date = new Date(),
  usageDir?: string,
  timeZone?: string,
  codex: AccountMount[] = [],
  remoteTlsDir?: string,
  extraPorts: string[] = [],
  copilot: AccountMount[] = [],
  copilotCreditLimit: { limit?: number; invalid?: boolean } = {},
  antigravity: AccountMount[] = [],
  hookKey?: string,
  hookKeyGid?: number,
): string {
  const env: Array<[string, string]> = [
    ['HABBLAUD_CLAUDE_DIRS', mounts.map((m) => m.mountDir).join(',')],
    ['HABBLAUD_ACCOUNTS', JSON.stringify([...accountsPayload(mounts), ...codexAccountsPayload(codex), ...copilotAccountsPayload(copilot), ...antigravityAccountsPayload(antigravity)])],
  ];
  if (codex.length) env.push(['HABBLAUD_CODEX_DIRS', codex.map((m) => m.mountDir).join(',')]);
  if (hookKey) env.push([HOOK_KEY_ENV, CONTAINER_HOOK_KEY]);
  if (copilot.length) env.push(['HABBLAUD_COPILOT_DIRS', copilot.map((m) => m.mountDir).join(',')]);
  if (antigravity.length) env.push(['HABBLAUD_ANTIGRAVITY_DIRS', antigravity.map((m) => m.mountDir).join(',')]);
  if (copilotCreditLimit.invalid) env.push([CREDIT_LIMIT_ENV, '']);
  else if (copilot.length && copilotCreditLimit.limit !== undefined) env.push([CREDIT_LIMIT_ENV, String(copilotCreditLimit.limit)]);
  if (usageDir) env.push(['HABBLAUD_USAGE_DIR', CONTAINER_USAGE_DIR]);
  if (timeZone) env.push(['TZ', timeZone]);
  const lines = [
    `# Generated by scripts/docker-up.ts at ${generatedAt.toISOString()} — do not edit: it is recreated on every \`npm run docker:up\`.`,
    '# Contains host paths and the emails of the accounts: it stays out of git and has permission 600.',
    '# Mounts: ONLY <account>/projects, <account>/sessions and the statusline usage folder, all read-only.',
    ...(codex.length ? ['# Codex: ONLY <folder>/sessions, <folder>/archived_sessions and <folder>/thread-writer-locks, read-only.'] : []),
    ...(copilot.length ? ['# Copilot: ONLY <folder>/session-state and <folder>/open-sessions-state.json, read-only.'] : []),
    ...(antigravity.length ? ['# Antigravity: ONLY <folder>/conversations, read-only.'] : []),
    ...(hookKey ? ['# Codex hook key: ONLY the file ~/.habblaud/codex-hook.key, read-only.'] : []),
    ...(hookKey && hookKeyGid !== undefined ? ["# group_add: the key's group (mode 0640), so the container's user can read the key from the host."] : []),
    'services:',
    `  ${SERVICE}:`,
    '    environment:',
    ...env.map(([k, v]) => `      ${k}: ${yamlString(v)}`),
  ];
  // Compose merges these ports with the ones in docker-compose.yml.
  if (extraPorts.length) lines.push('    ports:', ...extraPorts.map((p) => `      - ${yamlString(p)}`));
  if (hookKey && hookKeyGid !== undefined) lines.push('    group_add:', `      - ${yamlString(String(hookKeyGid))}`);
  const binds = [...mounts, ...codex, ...copilot, ...antigravity].flatMap((m) => m.binds);
  if (hookKey) binds.push({ source: hookKey, target: CONTAINER_HOOK_KEY });
  if (usageDir) binds.push({ source: usageDir, target: CONTAINER_USAGE_DIR });
  // Remote access: ONLY the server certificate's folder (the CA key stays on the host).
  if (remoteTlsDir) binds.push({ source: remoteTlsDir, target: CONTAINER_REMOTE_TLS_DIR });
  if (binds.length) {
    lines.push('    volumes:');
    for (const b of binds) {
      lines.push(
        '      - type: bind',
        `        source: ${yamlString(b.source)}`,
        `        target: ${yamlString(b.target)}`,
        '        read_only: true',
        '        bind:',
        '          create_host_path: false',
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Hint at the end of docker:up about the mod: it only shows when no account has the mod installed (whoever already
 * installed it gets the automatic update, or a notice). Without the Claude Code CLI, there is no way to know: it
 * stays quiet.
 */
export function modHint(mod: Pick<ModUpdateResult, 'installed' | 'unavailable'>): string[] {
  if (mod.installed || mod.unavailable) return [];
  return [
    tr('  Live 5h/weekly usage, replying and sending messages from the office: npm run mod:install (once; Claude Code {0}+).', [MIN_CLAUDE_VERSION]),
    tr('  On earlier Claude Code versions: npm run usage:install and npm run hooks:install. Without them, the /usage cache is used.'),
  ];
}

// ---------------------------------------------------------------------------------------------
// Old name (CodeTown, up to 0.3.2): plan for the startup in Docker and names from the .env (pure functions)
// ---------------------------------------------------------------------------------------------

/** What already exists in Docker before starting. */
export interface DockerState {
  /** CodeTown's `codetown` container (fixed container_name: it holds the name and the port). */
  legacyContainer: boolean;
  /** The codetown_default network. */
  legacyNetwork: boolean;
  /** The codetown_codetown-data volume (character names, timeline, statistics). */
  legacyVolume: boolean;
  /** The codetown:local image. */
  legacyImage: boolean;
  /** Habblaud's data volume (habblaud_habblaud-data). */
  dataVolume: boolean;
}

export type UpStep =
  | { kind: 'remove-container'; name: string }
  | { kind: 'remove-network'; name: string }
  | { kind: 'compose'; args: string[] }
  | { kind: 'copy-volume'; from: string; to: string };

export interface UpPlan {
  steps: UpStep[];
  /** Commands to delete what is left of CodeTown, shown at the end when this startup migrated something. */
  cleanup: string[];
}

/**
 * Steps to start Habblaud. First, it gets the CodeTown container and its network out of the way. If the old volume
 * exists and the new one does not yet, the data is copied: Compose creates the volume (with its labels; a volume
 * created by hand causes a warning and a request to recreate it) and the container, still stopped; the copy goes in
 * and only then does it start. The old volume is never deleted here.
 */
export function planUp(state: DockerState, build: boolean): UpPlan {
  const steps: UpStep[] = [];
  if (state.legacyContainer) steps.push({ kind: 'remove-container', name: LEGACY_DOCKER.container });
  if (state.legacyNetwork) steps.push({ kind: 'remove-network', name: LEGACY_DOCKER.network });
  const copy = state.legacyVolume && !state.dataVolume;
  if (copy) {
    steps.push(
      { kind: 'compose', args: build ? ['up', '--no-start', '--build'] : ['up', '--no-start'] },
      { kind: 'copy-volume', from: LEGACY_DOCKER.volume, to: DATA_VOLUME },
      { kind: 'compose', args: ['up', '-d'] },
    );
  } else steps.push({ kind: 'compose', args: build ? ['up', '-d', '--build'] : ['up', '-d'] });

  const cleanup: string[] = [];
  if (state.legacyContainer || copy) {
    if (state.legacyVolume) cleanup.push(`docker volume rm ${LEGACY_DOCKER.volume}`);
    if (state.legacyImage) cleanup.push(`docker image rm ${LEGACY_DOCKER.image}`);
  }
  return { steps, cleanup };
}

/**
 * Throwaway `docker run` that copies the volume `from` (read-only) to `to` with Habblaud's own
 * image, as root (it runs as `node`) and without network; the root of `to` gets the owner and the permissions of
 * the root of `from`. The --rm takes along the anonymous volume of the image's VOLUME /data.
 */
export function copyVolumeArgs(from: string, to: string, image: string = IMAGE): string[] {
  const script = 'set -e; cp -a /from/. /to/; chown "$(stat -c %u:%g /from)" /to; chmod "$(stat -c %a /from)" /to';
  const flags = ['--rm', '--pull', 'never', '--network', 'none', '--no-healthcheck', '--user', '0:0', '--entrypoint', 'sh'];
  return ['run', ...flags, '-v', `${from}:/from:ro`, '-v', `${to}:/to`, image, '-c', script];
}

/** Names of the variables in a .env (lines `NOME=valor`, with or without `export`). The values stay out. */
export function envFileKeys(text: string): string[] {
  const keys: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m) keys.push(m[1]);
  }
  return keys;
}

/** The Habblaud World variables that docker-compose.yml passes on to the container. */
const WORLD_ENV_KEYS = ['HABBLAUD_WORLD', 'HABBLAUD_WORLD_URL', 'HABBLAUD_WORLD_DEV'] as const;

/**
 * The Habblaud World line at the end of docker:up: what the container will read (the environment wins over the .env,
 * as in Compose), checked by the same parseWorldConfig as the server (in the container there is no `--dev`: only
 * HABBLAUD_WORLD_DEV). Shows only the already normalized address, never the raw value (which could have a user and
 * password).
 */
export function worldLine(env: NodeJS.ProcessEnv, envFile = ''): string {
  const vars: NodeJS.ProcessEnv = {};
  for (const key of WORLD_ENV_KEYS) {
    const value = key in env ? env[key] : readEnvValue(envFile, key);
    if (value !== undefined) vars[key] = value;
  }
  const world = parseWorldConfig(vars, []);
  if (!world.enabled) return tr('Habblaud World: off (HABBLAUD_WORLD={0}).', [vars.HABBLAUD_WORLD?.trim() ?? '0']);
  if (world.url) return world.defaultUrl ? tr('Habblaud World: on: {0} (default)', [world.url]) : tr('Habblaud World: on: {0}', [world.url]);
  return tr('Habblaud World: off ({0}).', [world.warning ?? tr('HABBLAUD_WORLD_URL rejected')]);
}

// ---------------------------------------------------------------------------------------------
// State on the host (~/.habblaud)
// ---------------------------------------------------------------------------------------------

/** This folder's .env ('' without one). */
function readEnvFile(): string {
  try {
    return readFileSync(ENV_FILE, 'utf8');
  } catch {
    return '';
  }
}

/** Warns about the CODETOWN_* variables (old name, ignored) in the environment and in this folder's .env. */
function warnLegacyEnv(): void {
  let fileKeys: string[] = [];
  try {
    fileKeys = envFileKeys(readFileSync(ENV_FILE, 'utf8'));
  } catch {
    // no .env (the normal case) or unreadable: nothing to warn about
  }
  for (const msg of [legacyEnvWarning(Object.keys(process.env)), legacyEnvWarning(fileKeys, tr('in .env'))]) {
    if (msg) warn(msg);
  }
}

/** Moves ~/.codetown (old name) to ~/.habblaud; runs before creating the usage folder, so that it is a rename. */
function migrateStateDir(): void {
  const result = migrateLegacyStateDir(HOME);
  const msg = describeStateMigration(result);
  if (msg) (result.error ? warn : say)(msg);
}

/** Creates the statusline usage folder if it is missing and returns the real path (or undefined, if it fails). */
function ensureUsageDir(): string | undefined {
  try {
    mkdirSync(USAGE_DIR, { recursive: true, mode: 0o700 });
    return realDir(USAGE_DIR);
  } catch (err) {
    warn(tr("couldn't create {0} ({1}); statusline usage won't show up in the container.", [tildify(USAGE_DIR), (err as Error).message]));
    return undefined;
  }
}

/** Text of a system file (/etc/group, /etc/passwd); empty if it can't be read. */
function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Prepares the local key of the Codex hook in `dir` (on the host, ~/.habblaud; server/codex/key.ts) for the container.
 * A new key is born 0600; only then, by the group the file really has (it may inherit a setgid folder's group), is
 * the group read decided (hookKeyAccess), the same way for a key that already exists. Only a secured key counts: a
 * symlink, something that isn't a 32-byte regular file, a file owned by someone else or a mode that can't be put
 * right refuses it. `file` = the real path to mount; `gid` = the group for group_add; `warnings` = what to say.
 * `uid`: the host's uid for the container's rule (keyNeedsGroup); the file's owner is always checked against this
 * process.
 */
export function prepareHookKey(o: {
  dir: string;
  platform: NodeJS.Platform;
  uid: number | undefined;
  dockerDesktop: boolean;
  groupDb: string;
  passwdDb: string;
  nsswitch?: string | null;
  lookup?: AccountLookup;
}): { file?: string; gid?: number; warnings: string[] } {
  const file = join(o.dir, HOOK_KEY_FILE);
  const refused = (problem: HookKeyResult['problem'], createError?: string) => ({
    warnings: [
      createError
        ? tr("couldn't create {0} ({1}); Codex hook events and approvals will be refused in the container.", [file, createError])
        : problem === 'invalid'
          ? tr('{0} is not a valid Codex hook key (it must be a 32-byte file); delete it and run docker:up again. Until then, Codex hook events and approvals are refused in the container.', [file])
          : problem === 'insecure'
            ? tr("{0} is not a safe Codex hook key (it must be a regular file, not a link, owned by you, and its mode couldn't be fixed); fix or delete it and run docker:up again. Until then, Codex hook events and approvals are refused in the container.", [file])
            : tr("couldn't read or create {0}; Codex hook events and approvals will be refused in the container.", [file]),
    ],
  });
  let exists = true;
  try {
    lstatSync(file);
  } catch {
    exists = false;
  }
  const notes: string[] = [];
  if (!exists) {
    // A new key is born 0600, whatever the group read will be.
    const created = readHookKey(o.dir, { create: true, mode: 0o600 });
    if (!created.key) return refused(created.problem, created.createError);
    if (created.leftover) notes.push(tr("the Codex hook key is ready, but its temporary file {0} couldn't be removed; you can delete it.", [created.leftover]));
  }
  // The group the file really has (an existing key keeps its mode until the decision; readHookKey checks the rest).
  let gid: number | undefined;
  try {
    gid = lstatSync(file).gid;
  } catch {
    return refused('unreadable');
  }
  const plan = hookKeyAccess({ ...o, gid });
  const r = readHookKey(o.dir, { mode: plan.mode });
  if (!r.key) return refused(r.problem);
  const real = realFile(file);
  if (!real) return refused('unreadable');
  return { file: real, gid: plan.groupAdd, warnings: [...notes, ...(plan.warning ? [plan.warning] : [])] };
}

/** Prepares the hook key in ~/.habblaud with this computer's facts, saying the warnings (prepareHookKey). */
function ensureHookKey(dockerDesktop: boolean): { file?: string; gid?: number } {
  const r = prepareHookKey({
    dir: STATE_DIR,
    platform: process.platform,
    uid: process.getuid?.(),
    dockerDesktop,
    groupDb: readText('/etc/group'),
    passwdDb: readText('/etc/passwd'),
    nsswitch: readNsswitch(),
    lookup: getentLookup,
  });
  for (const w of r.warnings) warn(w);
  return { file: r.file, gid: r.gid };
}

function tildify(p: string): string {
  return p === HOME || p.startsWith(`${HOME}/`) ? `~${p.slice(HOME.length)}` : p;
}

// ---------------------------------------------------------------------------------------------
// Docker
// ---------------------------------------------------------------------------------------------

/** Checks Docker and Compose; returns whether it is Docker Desktop (on Linux it can also be Docker Engine alone). */
function checkDocker(): { desktop: boolean } {
  const info = spawnSync('docker', ['info', '--format', '{{.OperatingSystem}}'], { encoding: 'utf8' });
  if (info.error) fail(tr('the "docker" command wasn\'t found. Install Docker Desktop: https://www.docker.com/products/docker-desktop/'));
  if (info.status !== 0) fail(tr("Docker isn't responding. Open Docker Desktop, wait for it to finish starting and try again."));
  const compose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' });
  if (compose.status !== 0) fail(tr('Docker Compose v2 ("docker compose") isn\'t available. Update Docker Desktop.'));
  return { desktop: isDockerDesktop(info.stdout ?? '') };
}

function compose(args: string[], port: number): void {
  // Explicit HABBLAUD_PORT: it wins over a possible .env in the project folder.
  const res = spawnSync('docker', ['compose', ...args], { cwd: ROOT, stdio: 'inherit', env: composeEnv(process.env, port) });
  if (res.error) fail(tr('couldn\'t run "docker compose {0}": {1}', [args.join(' '), res.error.message]));
  if (res.status !== 0) fail(tr('"docker compose {0}" failed (code {1}).', [args.join(' '), res.status ?? res.signal]));
}

/** `docker <args>` showing nothing in the terminal: whether it worked, the output and the last line of the error. */
function dockerQuiet(args: string[]): { ok: boolean; out: string; error: string } {
  const res = spawnSync('docker', args, { encoding: 'utf8' });
  // The last line from docker is usually just "Run 'docker run --help' for more information".
  const lines = (res.stderr ?? '').split('\n').filter((l) => l.trim() && !/^Run '.*--help'/.test(l));
  const error = res.error?.message || lines.pop()?.trim() || tr('code {0}', [res.status ?? res.signal]);
  return { ok: res.status === 0, out: res.stdout ?? '', error };
}

/** What already exists in Docker from CodeTown and from Habblaud (input of planUp). */
function inspectDocker(): DockerState {
  const exists = (kind: 'network' | 'volume' | 'image', name: string) => dockerQuiet([kind, 'inspect', name]).ok;
  // Only the `codetown` container that really is CodeTown's goes: from the old image or from the old Compose project.
  const { container, image } = LEGACY_DOCKER;
  const c = dockerQuiet(['container', 'inspect', '--format', '{{.Config.Image}} {{index .Config.Labels "com.docker.compose.project"}}', container]);
  const [cImage = '', cProject = ''] = c.out.trim().split(' ');
  const legacyContainer = c.ok && (cImage === image || cProject === LEGACY_NAME);
  if (c.ok && !legacyContainer) warn(tr("there's a container {0} that isn't from CodeTown (image {1}); leaving it as is.", [container, cImage || '?']));
  return {
    legacyContainer,
    legacyNetwork: exists('network', LEGACY_DOCKER.network),
    legacyVolume: exists('volume', LEGACY_DOCKER.volume),
    legacyImage: exists('image', image),
    dataVolume: exists('volume', DATA_VOLUME),
  };
}

/** Copies the data from CodeTown's volume to Habblaud's. Failure is only a warning: the office starts without it. */
function copyVolume(from: string, to: string): boolean {
  // The new volume has to come from Compose: `docker run -v` would create one without its labels.
  if (!dockerQuiet(['volume', 'inspect', to]).ok) {
    warn(tr("Compose didn't create the volume {0}; the CodeTown data wasn't copied and is still in {1}.", [to, from]));
    return false;
  }
  say(tr('Copying CodeTown data (character names, timeline and stats) from {0} to {1}…', [from, to]));
  const res = dockerQuiet(copyVolumeArgs(from, to));
  if (!res.ok) {
    warn(
      tr("couldn't copy the CodeTown data ({0}). The office starts without it; the data is still in {1}.\n", [res.error, from]) +
        tr('  To try again: npm run docker:down && docker volume rm {0} && npm run docker:up', [to]),
    );
    return false;
  }
  say(tr('Data copied; the volume {0} was left intact.', [from]));
  return true;
}

/** Runs the planUp steps. Only Compose and the old container that does not go away bring docker:up down. */
function runPlan(plan: UpPlan, port: number, build: boolean): { copyFailed: boolean } {
  let copyFailed = false;
  let created = false;
  for (const step of plan.steps) {
    switch (step.kind) {
      case 'remove-container': {
        say(tr('Removing the container {0} (CodeTown, the old name)…', [step.name]));
        const res = dockerQuiet(['rm', '-f', step.name]);
        if (!res.ok) fail(tr("couldn't remove the old container {0} ({1}). Remove it with docker rm -f {2} and run again.", [step.name, res.error, step.name]));
        break;
      }
      case 'remove-network': {
        const res = dockerQuiet(['network', 'rm', step.name]);
        if (!res.ok) warn(tr("couldn't remove the old network {0} ({1}); delete it later with docker network rm {2}.", [step.name, res.error, step.name]));
        break;
      }
      case 'copy-volume':
        copyFailed = !copyVolume(step.from, step.to);
        break;
      case 'compose':
        if (step.args.includes('--no-start')) {
          say(tr('{0} the container, still stopped, to receive the CodeTown data…', [build ? tr('Building the image and creating') : tr('Creating')]));
          created = true;
        } else if (created) say(tr('Starting the container…'));
        else say(build ? tr('Building the image and starting the container…') : tr('Starting the container (without rebuilding the image)…'));
        compose(step.args, port);
        break;
    }
  }
  return { copyFailed };
}

interface Health {
  ok: boolean;
  version?: string;
  demo?: boolean;
  docker?: boolean;
  sources?: SourceInfo[];
  accounts?: Array<{ id: string; usageStatus: AccountInfo['usageStatus'] }>;
}

async function fetchHealth(baseUrl: string, timeoutMs: number): Promise<Health | undefined> {
  try {
    const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return undefined;
    const body = (await res.json()) as Health;
    return body?.ok ? body : undefined;
  } catch {
    return undefined;
  }
}

const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));

async function waitHealthy(baseUrl: string): Promise<Health | undefined> {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const health = await fetchHealth(baseUrl, 3_000);
    if (health) return health;
    await sleep(1_000);
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

function down(port: number): void {
  checkDocker();
  say(tr('Stopping the container…'));
  compose(['down'], port);
  say(tr('Done. Character names are still stored in the habblaud-data volume.'));
}

async function up(opts: Options, port: number): Promise<void> {
  const docker = checkDocker();
  warnLegacyEnv();
  const baseUrl = `http://127.0.0.1:${port}`;
  const publicUrl = `http://localhost:${port}`;

  // Port taken by a Habblaud outside Docker (npm run dev / npm start)?
  const existing = await fetchHealth(baseUrl, 1_500);
  if (existing && !existing.docker) {
    fail(
      tr('a Habblaud is already running outside Docker at {0} (npm run dev or npm start?).\n', [publicUrl]) +
        tr(`Stop it first, or use another port: HABBLAUD_PORT=4848 npm run docker:up`),
    );
  }

  const dirs = discoverClaudeDirs(process.env, HOME);
  const accounts = detectAccounts(dirs, { home: HOME, env: process.env });
  const mounts = planMounts(dirs, accounts);
  if (!mounts.length) {
    warn(
      tr('no Claude Code folder (with projects/ or sessions/) was found in ~/.claude*.\n') +
        tr('  The office will open empty (you can turn on demo mode in the interface).\n') +
        tr('  If the accounts are somewhere else: HABBLAUD_CLAUDE_DIRS=/path/account1,/path/account2 npm run docker:up'),
    );
  }
  for (const m of mounts) {
    const subdirs = m.binds.map((b) => posix.basename(b.target)).join(' and ');
    say(tr('Account {0} ({1}): mounts {2} from {3}, read-only.', [m.account.short, m.account.id, subdirs, tildify(m.hostDir)]));
  }
  for (const dir of dirs) {
    if (!mounts.some((m) => m.hostDir === dir)) warn(tr('{0} has neither projects/ nor sessions/; account skipped.', [tildify(dir)]));
  }
  // Codex folder (CODEX_HOME) listed or found as if it were Claude Code's: it is not mounted as a Claude account.
  // It goes in (only the conversations and the locks) as a Codex account, just below.
  const claudeRefused = codexDirsRefused(process.env, HOME);
  // HABBLAUD_CODEX as Compose resolves it for this launch. Unresolved: Codex stays out this time (its folders and the
  // hook key, which is neither created, changed nor mounted), rather than guessing.
  const codexSwitch = resolveCodexSwitch({ env: process.env, port, root: ROOT, override: OVERRIDE_FILE, exists: existsSync });
  if ('unresolved' in codexSwitch) {
    warn(
      tr(
        "couldn't tell whether Codex is on for the container: docker compose config failed ({0}). Codex is left out this time (no Codex folders and no hook key, which Codex in Docker needs). Check that docker compose config works in this folder, then run npm run docker:up again.",
        [codexSwitch.unresolved],
      ),
    );
  }
  const codexDirs = 'unresolved' in codexSwitch || codexSwitch.disabled ? [] : discoverCodexDirs(process.env, HOME);
  for (const dir of claudeRefused) if (!codexDirs.includes(dir)) warn(tr('{0} is a Codex folder, not a Claude Code one; account skipped.', [tildify(dir)]));
  const codexAccounts = detectCodexAccounts(codexDirs, {
    home: HOME,
    env: process.env,
    taken: { shorts: accounts.map((a) => a.short), colors: accounts.map((a) => a.color) },
  });
  const codexMounts = planCodexMounts(codexDirs, codexAccounts);
  for (const m of codexMounts) {
    const subdirs = m.binds.map((b) => posix.basename(b.target)).join(', ');
    say(tr('Codex {0} ({1}): mounts {2} from {3}, read-only.', [m.account.short, m.account.id, subdirs, tildify(m.hostDir)]));
    if (!m.binds.some((b) => b.target.endsWith('/thread-writer-locks'))) {
      warn(tr("{0} doesn't have thread-writer-locks/ yet: in the container, open session = conversation modified in the last 30 min (run docker:up again after using Codex).", [tildify(m.hostDir)]));
    }
  }

  const copilotDirs = copilotDisabled(process.env) ? [] : discoverCopilotDirs(process.env, HOME);
  const copilotAccounts = detectCopilotAccounts(copilotDirs, {
    home: HOME,
    env: process.env,
    taken: { shorts: [...accounts, ...codexAccounts].map((a) => a.short), colors: [...accounts, ...codexAccounts].map((a) => a.color) },
  });
  const copilotOutside = new Set<string>();
  const copilotMounts = planCopilotMounts(copilotDirs, copilotAccounts, undefined, undefined, (path, hostDir) => {
    copilotOutside.add(hostDir);
    warn(tr('{0} points outside {1}; not mounted.', [tildify(path), tildify(hostDir)]));
  });
  for (const m of copilotMounts) {
    const parts = m.binds.map((b) => posix.basename(b.target)).join(', ');
    say(tr('Copilot {0} ({1}): mounts {2} from {3}, read-only.', [m.account.short, m.account.id, parts, tildify(m.hostDir)]));
  }
  for (const dir of copilotDirs) {
    if (!copilotMounts.some((m) => m.hostDir === dir) && !copilotOutside.has(dir)) warn(tr("{0} doesn't have session-state/; Copilot account skipped.", [tildify(dir)]));
  }

  const agyDirs = antigravityDisabled(process.env) ? [] : discoverAntigravityDirs(process.env, HOME);
  const agyTaken = [...accounts, ...codexAccounts, ...copilotAccounts];
  const agyAccounts = detectAntigravityAccounts(agyDirs, { home: HOME, env: process.env, taken: { shorts: agyTaken.map((a) => a.short), colors: agyTaken.map((a) => a.color) } });
  const agyOutside = new Set<string>();
  const agyMounts = planAntigravityMounts(agyDirs, agyAccounts, undefined, (path, hostDir) => {
    agyOutside.add(hostDir);
    warn(tr('{0} points outside {1}; not mounted.', [tildify(path), tildify(hostDir)]));
  });
  for (const m of agyMounts) say(tr('Antigravity {0} ({1}): mounts conversations from {2}, read-only.', [m.account.short, m.account.id, tildify(m.hostDir)]));
  for (const dir of agyDirs) {
    if (!agyMounts.some((m) => m.hostDir === dir) && !agyOutside.has(dir)) warn(tr("{0} doesn't have conversations/; Antigravity account skipped.", [tildify(dir)]));
  }

  migrateStateDir();
  const usageDir = ensureUsageDir();
  if (usageDir) say(tr('Live usage (mod or statusline tap): mounts {0} at {1}, read-only.', [tildify(USAGE_DIR), CONTAINER_USAGE_DIR]));
  // Only with a Codex account mounted (HABBLAUD_CODEX=0 mounts nothing from Codex).
  const hookKey = codexMounts.length ? ensureHookKey(docker.desktop) : {};
  if (hookKey.file) say(tr('Codex hook key: mounts {0} at {1}, read-only.', [tildify(join(STATE_DIR, HOOK_KEY_FILE)), CONTAINER_HOOK_KEY]));
  if (hookKey.gid !== undefined) say(tr("Codex hook key with mode 0640: the container's user (uid {0}) is another one and reads it through the group {1}.", [CONTAINER_UID, hookKey.gid]));
  const remoteTlsDir = prepareRemoteTls();
  const remotePorts = remoteTlsDir || remoteInsecure() ? remotePortsToPublish() : [];
  const tmp = `${OVERRIDE_FILE}.tmp`;
  for (const w of copilotCreditWarnings(process.env)) warn(w);
  writeFileSync(tmp, renderOverride(mounts, new Date(), usageDir, hostTimeZone(), codexMounts, remoteTlsDir, remotePorts, copilotMounts, copilotCreditLimit(process.env), agyMounts, hookKey.file, hookKey.gid), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, OVERRIDE_FILE);
  say(tr('docker-compose.override.yml generated.'));

  const plan = planUp(inspectDocker(), opts.build);
  const { copyFailed } = runPlan(plan, port, opts.build);

  say(tr('Waiting for Habblaud to respond at {0}…', [publicUrl]));
  const health = await waitHealthy(baseUrl);
  if (!health) fail(tr("Habblaud didn't respond within {0} s. See what happened with: npm run docker:logs", [HEALTH_TIMEOUT_MS / 1000]));

  console.log('');
  say(tr('Habblaud{0} is up: {1}', [health.version ? ` ${health.version}` : '', publicUrl]));
  for (const acc of accounts) {
    const src = health.sources?.find((s) => s.label === acc.id);
    if (!src) continue;
    const usage = health.accounts?.find((a) => a.id === acc.id)?.usageStatus;
    const state = src.ok ? plural(src.sessions, tr('open session'), tr('open sessions')) : tr('read error ({0})', [src.error ?? tr('unknown')]);
    say(tr('  Account {0} ({1}): {2}{3}', [acc.short, acc.id, state, usage ? ` · ${USAGE_STATUS[usage]}` : '']));
  }
  for (const m of codexMounts) {
    const src = health.sources?.find((s) => s.label === m.account.id && s.provider === 'codex');
    if (!src) continue;
    const usage = health.accounts?.find((a) => a.id === m.account.id)?.usageStatus;
    const state = src.ok ? plural(src.sessions, tr('open session'), tr('open sessions')) : tr('read error ({0})', [src.error ?? tr('unknown')]);
    say(`  Codex ${m.account.short} (${m.account.id}): ${state}${usage ? ` · ${USAGE_STATUS[usage]}` : ''}`);
  }
  for (const m of copilotMounts) {
    const src = health.sources?.find((s) => s.label === m.account.id && s.provider === 'copilot');
    if (!src) continue;
    const state = src.ok ? plural(src.sessions, tr('open session'), tr('open sessions')) : tr('read error ({0})', [src.error ?? tr('unknown')]);
    say(`  Copilot ${m.account.short} (${m.account.id}): ${state}`);
  }
  for (const m of agyMounts) {
    const src = health.sources?.find((s) => s.label === m.account.id && s.provider === 'antigravity');
    if (!src) continue;
    const state = src.ok ? plural(src.sessions, tr('open session'), tr('open sessions')) : tr('read error ({0})', [src.error ?? tr('unknown')]);
    // The usage comes from the helper on the host (antigravity-usage.json in the mounted usage folder).
    const usage = health.accounts?.find((a) => a.id === m.account.id)?.usageStatus;
    say(`  Antigravity ${m.account.short} (${m.account.id}): ${state}${usageNote(usage)}`);
  }
  for (const line of modHint(updateMods(dirs, accounts))) say(line);
  // With the copy failed, the data only exists in the old volume: no suggesting to delete it.
  if (plan.cleanup.length && !copyFailed) say(tr('  Left over from CodeTown; after checking the office, delete with: {0}', [plan.cleanup.join(' · ')]));
  say(`  ${worldLine(process.env, readEnvFile())}`);
  say(tr('  Logs: npm run docker:logs · Stop: npm run docker:down'));
}

/**
 * Remote access turned on in the .env (npm run remote:setup): checks the server certificate and remakes it when the
 * Wi-Fi IP changed or it is close to expiring (the CA stays the same, so the phone keeps trusting it). Returns the
 * folder to mount.
 */
function prepareRemoteTls(): string | undefined {
  let env = '';
  try {
    env = readFileSync(ENV_FILE, 'utf8');
  } catch {
    return undefined;
  }
  if (!readEnvValue(env, 'HABBLAUD_REMOTE_USER')) return undefined;
  const paths = tlsPaths(remoteTlsBase(HOME));
  if (!statOk(paths.caCert)) {
    warn(tr('remote access configured, but no local CA: run npm run remote:setup.'));
    return undefined;
  }
  try {
    const targets = remoteTargets({ name: readEnvValue(env, 'HABBLAUD_REMOTE_NAME'), domain: readEnvValue(env, 'HABBLAUD_REMOTE_DOMAIN') });
    const r = ensureServerCert(paths, targets);
    if (r.issued) say(tr('Remote access: server certificate renewed ({0}).', [r.reason]));
    say(tr('Remote access: mounts {0} at {1}, read-only.', [tildify(paths.serverDir), CONTAINER_REMOTE_TLS_DIR]));
    return paths.serverDir;
  } catch (err) {
    warn(tr("remote access: couldn't check the certificate ({0}).", [(err as Error).message]));
    return statOk(paths.serverCert) ? paths.serverDir : undefined;
  }
}

/**
 * Ports for access from the phone, only with it configured (HABBLAUD_REMOTE_USER in the .env): the remote one
 * (HABBLAUD_REMOTE_PORT, default 4748) and, if there is one, HABBLAUD_REMOTE_HTTP_PORT (the setup writes 80 when the
 * remote one is 443), which lands on the same container port and answers HTTP with 308 to https:// — whoever types
 * just "meuclaude.local" lands on HTTPS. Without the setup, nothing is published besides 4747.
 */
export function remotePortsFrom(env: string): string[] {
  if (!readEnvValue(env, 'HABBLAUD_REMOTE_USER')) return [];
  const bind = readEnvValue(env, 'HABBLAUD_REMOTE_BIND') || '127.0.0.1';
  const valid = (n: number) => Number.isInteger(n) && n > 0 && n < 65536;
  const raw = readEnvValue(env, 'HABBLAUD_REMOTE_PORT');
  const port = raw ? Number(raw) : 4748;
  const out = valid(port) ? [`${bind}:${port}:4748`] : [];
  const http = Number(readEnvValue(env, 'HABBLAUD_REMOTE_HTTP_PORT'));
  if (valid(http) && http !== port) out.push(`${bind}:${http}:4748`);
  return out;
}

function remoteInsecure(): boolean {
  try {
    const env = readFileSync(ENV_FILE, 'utf8');
    return !!readEnvValue(env, 'HABBLAUD_REMOTE_USER') && /^(1|true|yes|sim|on)$/i.test(readEnvValue(env, 'HABBLAUD_REMOTE_INSECURE_HTTP') ?? '');
  } catch {
    return false;
  }
}

function remotePortsToPublish(): string[] {
  try {
    const ports = remotePortsFrom(readFileSync(ENV_FILE, 'utf8'));
    for (const p of ports) say(tr('Remote access: publishes {0} (container port {1}).', [p.split(':').slice(0, 2).join(':'), 4748]));
    return ports;
  } catch {
    return [];
  }
}

function statOk(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Updates the mod for whoever already installed it (see mod-install.ts). Nothing here brings docker:up down. */
function updateMods(dirs: string[], accounts: DetectedAccount[]): Pick<ModUpdateResult, 'installed' | 'unavailable'> {
  try {
    const labels = dirs.map((dir, i) => ({ dir, label: tr('Account {0}', [accounts[i]?.short ?? tildify(dir)]) }));
    const mod = updateInstalledMods(labels, { env: process.env, home: HOME, root: ROOT, version: readPackageVersion(ROOT), claude: makeClaudeRunner() });
    for (const l of mod.lines) {
      if (l.level === 'warn') warn(l.text);
      else say(`  ${l.text}`);
    }
    return mod;
  } catch (err) {
    warn(tr("couldn't check the Habblaud mod ({0}).", [(err as Error).message]));
    return { installed: false, unavailable: true };
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  const port = hostPort(process.env);
  if (opts.down) down(port);
  else await up(opts, port);
}

// Runs only when called directly (importing the module, e.g. in tests, starts nothing).
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err: unknown) => {
    if (err instanceof FatalError) console.error(tr('[docker-up] Error: {0}', [err.message]));
    else console.error(tr('[docker-up] Unexpected error:'), err);
    process.exitCode = 1;
  });
}
