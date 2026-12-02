// Antigravity CLI accounts: one Antigravity folder per account (default ~/.gemini/antigravity-cli). Pure Node and with
// no server dependencies: it is also imported by scripts/docker-up.ts (via tsx) on the host.
//
// Discovery: HABBLAUD_ANTIGRAVITY_DIRS (comma-separated list) replaces everything (one folder per account, e.g.
// another user's on a shared machine); otherwise $HOME/.gemini/antigravity-cli, kept only if it has `conversations/`
// (isAntigravityHome). Account id: the folder name ("antigravity-cli"). Letter: the shell alias `alias x='agy ...'`
// (an alias without a folder is the default folder's); with no alias, a derived letter that doesn't collide with the
// other accounts. Color: from the account palette, without repeating the other accounts' ones. Name: "Antigravity"
// (or "Antigravity X" with more than one account). No plan and no email.
//
// Privacy: only `conversations/` is checked here (by existence); from the shell files, only the `alias X='... agy ...'`
// lines. In Docker the host sends everything ready in HABBLAUD_ACCOUNTS (`provider: 'antigravity'`, with the host's
// `configDir`).
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ACCOUNT_COLORS,
  accountIds,
  expandHome,
  parseAccountOverrides,
  readShellAliases,
  shortcutsByDir,
  type AccountOverride,
  type DetectedAccount,
} from '../../accounts/detect';
import { isAntigravityHome } from './files';

function splitList(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** Default Antigravity folder: $HOME/.gemini/antigravity-cli. */
export function defaultAntigravityHome(home: string): string {
  return join(home, '.gemini', 'antigravity-cli');
}

/**
 * Antigravity folders being watched. HABBLAUD_ANTIGRAVITY_DIRS (comma-separated list) replaces the detection and is
 * used as given (it only needs to exist). Otherwise $HOME/.gemini/antigravity-cli, if it has `conversations/`.
 */
export function discoverAntigravityDirs(env: NodeJS.ProcessEnv = process.env, home: string = env.HOME || homedir()): string[] {
  const override = splitList(env.HABBLAUD_ANTIGRAVITY_DIRS);
  if (override.length) return [...new Set(override.map((p) => expandHome(p, home)))].filter(isDir);
  const main = defaultAntigravityHome(home);
  return isAntigravityHome(main) ? [main] : [];
}

/** Overrides of the Antigravity accounts in HABBLAUD_ACCOUNTS (coming from the host, in Docker). */
export function antigravityOverrides(raw: string | undefined): AccountOverride[] {
  return parseAccountOverrides(raw).filter((o) => o.provider === 'antigravity');
}

function matchOverride(overrides: AccountOverride[], id: string, dir: string, home: string): AccountOverride | undefined {
  const norm = (p: unknown) => (typeof p === 'string' && p.trim() ? expandHome(p, home) : undefined);
  return overrides.find((o) => norm(o.mountDir) === dir) ?? overrides.find((o) => norm(o.configDir) === dir) ?? overrides.find((o) => o.id === id);
}

/** Candidate letters of an account with no alias: A, G, Y, N, V... and the alphabet. */
function letterCandidates(): string[] {
  const out = ['A', 'G', 'Y', 'N', 'V', 'R'];
  for (let i = 0; i < 26; i++) out.push(String.fromCharCode(65 + i));
  return out;
}

export interface AntigravityDetectOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Letters and colors already used by the other accounts (they are not repeated). */
  taken?: { shorts?: Iterable<string>; colors?: Iterable<string> };
}

/**
 * One account per Antigravity folder, IN THE SAME ORDER as `dirs`. `configDir` is the path for display (in Docker,
 * the host's, coming from HABBLAUD_ACCOUNTS).
 */
export function detectAntigravityAccounts(dirs: string[], opts: AntigravityDetectOptions = {}): DetectedAccount[] {
  const env = opts.env ?? process.env;
  const home = opts.home ?? (env.HOME || homedir());
  const overrides = antigravityOverrides(env.HABBLAUD_ACCOUNTS);
  const shortcuts = shortcutsByDir(readShellAliases(home, 'antigravity'), home, defaultAntigravityHome(home));
  const ids = accountIds(dirs);
  const usedShorts = new Set([...(opts.taken?.shorts ?? [])].map((s) => s.toUpperCase()));
  const usedColors = new Set(opts.taken?.colors ?? []);

  const partial = dirs.map((dir, i) => {
    const ov = matchOverride(overrides, ids[i], resolve(dir), home);
    const short = str(ov?.short)?.slice(0, 3) ?? shortcuts.get(resolve(dir));
    return { dir, id: str(ov?.id) ?? ids[i], ov, short: short && !usedShorts.has(short.toUpperCase()) ? short : undefined };
  });
  for (const p of partial) if (p.short) usedShorts.add(p.short.toUpperCase());

  return partial.map((p) => {
    const short = p.short ?? letterCandidates().find((l) => !usedShorts.has(l)) ?? '?';
    usedShorts.add(short.toUpperCase());
    let color = str(p.ov?.color);
    if (!color) {
      color = ACCOUNT_COLORS.find((c) => !usedColors.has(c)) ?? ACCOUNT_COLORS[usedColors.size % ACCOUNT_COLORS.length];
      usedColors.add(color);
    }
    return {
      id: p.id,
      provider: 'antigravity',
      configDir: str(p.ov?.configDir) ?? p.dir,
      short,
      name: str(p.ov?.name) ?? (dirs.length > 1 ? `Antigravity ${short}` : 'Antigravity'),
      color,
    } satisfies DetectedAccount;
  });
}
