// Nested Antigravity runs: which running shell command of another agent started an Antigravity conversation. Pure
// code over the office's agents (AgentInfo.shells), no files.
//
// Only agents that already track their shell commands can be parents: the default tool's sessions and their subagents
// (sources/shells.ts publishes them through Office.setShells). Codex and Copilot sessions have no `shells` list.
//
// A conversation joins a parent's running command when:
// - the conversation started no earlier than START_SLACK_MS before the command did (ShellTracker.holdForeground moves
//   a foreground command's start to the end of an approval wait, so the slack also covers a late approval), and the
//   command is still running (it is in the list right now);
// - the conversation's folder is the parent's own folder (its room), or appears in the command text (`~` and $HOME
//   understood).
// The best match wins: a match by command text before one by folder only, then a command that started before the
// conversation, then a command with no conversation yet, then the most recent one. Commands are stored shortened to
// 300 characters (shared/activity.ts MAX_DETAIL): a folder written after that point can only match as the parent's
// own folder.
import { basename, shellWords, splitShell } from '../../../shared/activity';
import type { AgentInfo, ShellJob } from '../../../shared/types';
import { normalizeCwd } from '../../model/rooms';

/** How much earlier than the command a conversation may start and still be its child. */
export const START_SLACK_MS = 5_000;

/**
 * Id of a shell command that stays the same while it runs: the tool_use id. `ShellJob.id` turns from the tool_use id
 * into the background task id when the command goes to the background (run_in_background, or sent there mid-run), so
 * a link keyed on it would see the command "end" while it still runs.
 */
export function stableJobId(job: ShellJob): string {
  return job.toolUseId ?? job.id;
}

/** A running shell command of an agent that tracks its shells. */
export interface ParentJob {
  /**
   * `<account>|<session>|<tool_use id>` (stableJobId): stable while the command runs, also when it goes to the
   * background and when it is published by another agent of the same session (the main agent takes over the
   * background shells of a subagent that left).
   */
  key: string;
  /** The agent that publishes the command now. */
  parentId: string;
  /** The agent's session (for a placeholder coworker). */
  sessionId: string;
  /** The agent's folder (its room), when known. */
  cwd?: string;
  job: ShellJob;
}

/**
 * Running shell commands of the agents that can be parents: no `provider` (the default tool), present (not offline
 * or done), commands of kind 'shell' (monitors don't start runs).
 */
export function parentJobs(agents: readonly AgentInfo[], roomPath: (roomId: string) => string | undefined): ParentJob[] {
  const out: ParentJob[] = [];
  for (const a of agents) {
    if (a.provider !== undefined || a.status === 'offline' || a.status === 'done' || !a.shells?.length) continue;
    const cwd = roomPath(a.roomId);
    for (const job of a.shells) {
      if (job.kind !== 'shell') continue;
      const p: ParentJob = { key: `${a.account}|${a.sessionId}|${stableJobId(job)}`, parentId: a.id, sessionId: a.sessionId, job };
      if (cwd) p.cwd = cwd;
      out.push(p);
    }
  }
  return out;
}

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Prefixes skipped before the real command (`env` is handled apart, with its options). */
const PREFIXES = new Set(['exec', 'command', 'nohup', 'time', 'builtin']);
/** `env` short options that take a value (glued, `-uNAME`, or as the next word): unset, chdir, split string, path. */
const ENV_VALUE_SHORT = 'uCSP';
/** `env` long options that take a value (`--unset=NAME` or `--unset NAME`). */
const ENV_VALUE_LONG = new Set(['--unset', '--chdir', '--split-string']);
/** How deep `env -S '...'` is followed. */
const MAX_SPLIT_DEPTH = 3;

/**
 * The program a shell segment's words run: past `NAME=value`, `env` with its options (`-i`, `-u NAME`, `-C dir`,
 * `--unset=NAME`, repeated and combined like `-iu NAME`; `-S '...'` / `--split-string` is read as the command itself)
 * and the other prefixes. Undefined = none.
 */
export function programOf(words: readonly string[], depth = 0): string | undefined {
  let i = 0;
  while (i < words.length) {
    const w = words[i++];
    if (ASSIGN.test(w) || PREFIXES.has(w)) continue;
    if (w !== 'env') return w;
    while (i < words.length) {
      const o = words[i];
      if (o === '--') {
        i++;
        break;
      }
      if (o === '-') {
        i++;
        continue;
      }
      if (!o.startsWith('-')) break;
      i++;
      let split: string | undefined;
      if (o.startsWith('--')) {
        const eq = o.indexOf('=');
        const name = eq < 0 ? o : o.slice(0, eq);
        if (!ENV_VALUE_LONG.has(name)) continue;
        const value = eq < 0 ? words[i++] : o.slice(eq + 1);
        if (name === '--split-string') split = value ?? '';
      } else {
        for (let k = 1; k < o.length; k++) {
          if (!ENV_VALUE_SHORT.includes(o[k])) continue;
          const value = k + 1 < o.length ? o.slice(k + 1) : words[i++];
          if (o[k] === 'S') split = value ?? '';
          break;
        }
      }
      if (split !== undefined) return depth < MAX_SPLIT_DEPTH ? programOf([...shellWords(split), ...words.slice(i)], depth + 1) : undefined;
    }
  }
  return undefined;
}

/**
 * Does the command run `agy` itself (in any of its parts, also after `cd ... &&`, `env` and its options,
 * `NAME=value` or a path like `/usr/local/bin/agy`)? A script that calls `agy` inside it is not seen here (only its
 * folder can match).
 */
export function runsAgy(command: string | undefined): boolean {
  if (!command) return false;
  for (const line of command.split(/\r?\n/)) {
    for (const seg of splitShell(line)) {
      const prog = programOf(shellWords(seg.replace(/^[({\s]+/, '')));
      if (prog && basename(prog) === 'agy') return true;
    }
  }
  return false;
}

/** The command text with `~`, `$HOME` and `${HOME}` written out for each home folder (the original first). */
export function expandedCommands(command: string, homes: readonly string[]): string[] {
  const out = [command];
  for (const h of homes) {
    const home = h.replace(/\/+$/, '');
    if (!home) continue;
    out.push(
      command
        .replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, home)
        .replace(/(^|[\s'"=:(])~(?=\/|$|[\s'";&|)])/g, `$1${home}`),
    );
  }
  return out;
}

const BEFORE = /[\s'"=:(`]/;
const AFTER = /[\s'"/;&|)`]/;

/** Does `folder` appear in the command text as a whole path (not as the start of a longer name)? */
export function folderInCommand(folder: string, command: string | undefined, homes: readonly string[]): boolean {
  if (!command) return false;
  const f = normalizeCwd(folder);
  if (f.length < 2) return false;
  for (const text of expandedCommands(command, homes)) {
    let from = 0;
    for (;;) {
      const i = text.indexOf(f, from);
      if (i < 0) break;
      const before = i === 0 ? '' : text[i - 1];
      const after = text[i + f.length] ?? '';
      if ((before === '' || BEFORE.test(before)) && (after === '' || AFTER.test(after))) return true;
      from = i + 1;
    }
  }
  return false;
}

/** What is known about a conversation for matching. */
export interface ConversationRef {
  cwd: string;
  startedAt: number;
}

/**
 * The parent command a conversation belongs to (undefined = none). `claimed` = keys of the commands that already have
 * a conversation (a command with none is preferred).
 */
export function matchParent(conv: ConversationRef, jobs: readonly ParentJob[], homes: readonly string[], claimed: ReadonlySet<string> = new Set()): ParentJob | undefined {
  const cwd = normalizeCwd(conv.cwd);
  let best: { pj: ParentJob; score: number[] } | undefined;
  for (const pj of jobs) {
    if (conv.startedAt < pj.job.startedAt - START_SLACK_MS) continue;
    const byText = folderInCommand(cwd, pj.job.command, homes);
    const byFolder = !!pj.cwd && normalizeCwd(pj.cwd) === cwd;
    if (!byText && !byFolder) continue;
    const score = [byText ? 1 : 0, pj.job.startedAt <= conv.startedAt ? 1 : 0, claimed.has(pj.key) ? 0 : 1, pj.job.startedAt];
    if (!best || compare(score, best.score) > 0) best = { pj, score };
  }
  return best?.pj;
}

function compare(a: number[], b: number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** Home folders for `~` in commands: the server's and, from each Antigravity folder in the usual place, its owner's. */
export function commandHomes(home: string, antigravityDirs: readonly string[]): string[] {
  const out = new Set<string>([home]);
  for (const d of antigravityDirs) {
    const m = /^(.*)\/\.gemini\/antigravity-cli\/?$/.exec(d);
    if (m?.[1]) out.add(m[1]);
  }
  return [...out];
}

/** Title of a placeholder coworker: the command, on one line. */
export function placeholderTitle(command: string | undefined): string {
  return (command ?? 'agy').replace(/\s+/g, ' ').trim().slice(0, 120) || 'agy';
}
