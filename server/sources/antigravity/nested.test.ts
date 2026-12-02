import { describe, expect, it } from 'vitest';
import type { AgentInfo, ShellJob } from '../../../shared/types';
import { commandHomes, expandedCommands, folderInCommand, matchParent, parentJobs, programOf, runsAgy, START_SLACK_MS, type ParentJob } from './nested';

const T0 = Date.UTC(2026, 11, 1, 9, 0, 0);

function job(id: string, startedAt: number, command?: string): ShellJob {
  const j: ShellJob = { id, label: 'cmd', startedAt, background: false, kind: 'shell' };
  if (command) j.command = command;
  return j;
}

function agent(o: Partial<AgentInfo> & { id: string; roomId: string }): AgentInfo {
  return { kind: 'main', name: 'Ana', look: 'f', role: 'Main agent', sessionId: `s-${o.id}`, account: 'acc', status: 'working', recent: [], tasks: [], startedAt: T0, lastEventAt: T0, statusSince: T0, stats: { toolCalls: 0, tokensIn: 0, tokensOut: 0, subagents: 0 }, seed: 1, ...o };
}

function pj(parentId: string, cwd: string | undefined, j: ShellJob): ParentJob {
  const p: ParentJob = { key: `${parentId}|${j.id}`, parentId, sessionId: `s-${parentId}`, job: j };
  if (cwd) p.cwd = cwd;
  return p;
}

describe('runsAgy', () => {
  it('the command itself, after cd &&, env, NAME=value, a path or a pipe', () => {
    for (const c of [
      'agy -p "review"',
      'cd /p/app && agy -p review',
      'env FOO=1 agy -p x',
      'env -i HOME=/h agy -p x',
      'GEMINI_X=1 /usr/local/bin/agy -p x',
      'echo hi; agy',
      'cat plan.md | agy -p "check"',
      'nohup agy -p x',
      'set -e\nagy -p "multi"',
    ])
      expect(runsAgy(c), c).toBe(true);
    for (const c of ['echo agy', 'git commit -m "agy run"', 'npm test', './scripts/review.sh', 'agyx -p', '', undefined]) expect(runsAgy(c), String(c)).toBe(false);
  });
});

describe('env options before agy', () => {
  it('options with a value (-u NAME, -C dir, --unset NAME), repeated or combined, are skipped', () => {
    for (const c of [
      'env -u X agy -p x',
      'env -i -u X agy -p x',
      'env -iu X agy -p x',
      'env -uX -u Y FOO=1 agy',
      'env --unset=X agy',
      'env --unset X --chdir /p agy -p x',
      'env -C /p/app agy -p x',
      'env -- agy -p x',
      'env - agy',
      'env -v -0 agy',
      "env -S 'FOO=1 agy -p x'",
      "env --split-string='agy -p x'",
      'nohup env -i agy',
    ])
      expect(runsAgy(c), c).toBe(true);
    // The value of an option is not the program.
    for (const c of ['env -u agy npm test', 'env -C agy ls', 'env --unset agy make', 'env -iu agy true', "env -S 'echo agy'", 'env']) expect(runsAgy(c), c).toBe(false);
  });

  it('programOf: the word after the prefixes', () => {
    expect(programOf(['env', '-i', '-u', 'X', 'A=1', 'agy'])).toBe('agy');
    expect(programOf(['FOO=1', 'exec', 'node', 'x.js'])).toBe('node');
    expect(programOf(['env', '-u'])).toBeUndefined();
    expect(programOf([])).toBeUndefined();
  });
});

describe('folder in the command text', () => {
  const homes = ['/Users/ana'];

  it('the whole path, also with ~, $HOME or ${HOME}', () => {
    expect(folderInCommand('/Users/ana/work/app', 'cd /Users/ana/work/app && agy -p x', homes)).toBe(true);
    expect(folderInCommand('/Users/ana/work/app', 'cd ~/work/app && agy -p x', homes)).toBe(true);
    expect(folderInCommand('/Users/ana/work/app', 'agy --cwd "$HOME/work/app"', homes)).toBe(true);
    expect(folderInCommand('/Users/ana/work/app', 'agy --cwd=${HOME}/work/app/', homes)).toBe(true);
    expect(folderInCommand('/Users/ana/work/app/', 'git -C /Users/ana/work/app status', homes)).toBe(true);
  });

  it('not as the start of a longer name, and not for the root', () => {
    expect(folderInCommand('/Users/ana/work/app', 'cd /Users/ana/work/app2 && agy', homes)).toBe(false);
    expect(folderInCommand('/Users/ana/work/app', 'cd /x/Users/ana/work/app && agy', homes)).toBe(false);
    expect(folderInCommand('/', 'cd / && agy', homes)).toBe(false);
    expect(folderInCommand('/Users/ana/work/app', undefined, homes)).toBe(false);
    expect(expandedCommands('cd ~user/x', homes)).toEqual(['cd ~user/x', 'cd ~user/x']);
  });

  it('home folders: the server one and the owner of each Antigravity folder', () => {
    expect(commandHomes('/root', ['/Users/ana/.gemini/antigravity-cli', '/antigravity/x'])).toEqual(['/root', '/Users/ana']);
  });
});

describe('parent jobs', () => {
  it('only present agents of the default tool, shell commands only, with the room folder', () => {
    const agents = [
      agent({ id: 'm1', roomId: '/p/app', shells: [job('j1', T0, 'agy -p x'), { ...job('mon', T0), kind: 'monitor' }] }),
      agent({ id: 'cx', roomId: '/p/app', provider: 'codex', shells: [job('j2', T0)] }),
      agent({ id: 'gone', roomId: '/p/app', status: 'offline', shells: [job('j3', T0)] }),
      agent({ id: 'sub', kind: 'sub', parentId: 'm1', roomId: '/p/app', sessionId: 's-m1', shells: [job('j4', T0)] }),
    ];
    const list = parentJobs(agents, (r) => (r === '/p/app' ? '/p/app' : undefined));
    expect(list.map((p) => p.key)).toEqual(['acc|s-m1|j1', 'acc|s-m1|j4']);
    expect(list[0]).toMatchObject({ parentId: 'm1', sessionId: 's-m1', cwd: '/p/app' });
    expect(list[1]).toMatchObject({ parentId: 'sub', sessionId: 's-m1' });
  });

  it('the key is the session and the tool_use id: the same whichever agent of the session publishes the command', () => {
    const bg: ShellJob = { ...job('btask', T0, 'agy -p x'), toolUseId: 'toolu_1', background: true };
    const bySub = parentJobs([agent({ id: 'sub', kind: 'sub', parentId: 'm1', roomId: '/p/app', sessionId: 's-m1', shells: [bg] })], () => '/p/app');
    const byMain = parentJobs([agent({ id: 'm1', roomId: '/p/app', shells: [bg] })], () => '/p/app');
    expect(bySub[0].key).toBe('acc|s-m1|toolu_1');
    expect(byMain[0].key).toBe(bySub[0].key);
    expect(byMain[0].parentId).toBe('m1');
  });
});

describe('matching a conversation to a running command', () => {
  const homes = ['/Users/ana'];

  it('by the parent folder, starting no earlier than the slack before the command', () => {
    const jobs = [pj('m1', '/p/app', job('j1', T0))];
    expect(matchParent({ cwd: '/p/app', startedAt: T0 + 1_000 }, jobs, homes)?.key).toBe('m1|j1');
    expect(matchParent({ cwd: '/p/app', startedAt: T0 - START_SLACK_MS + 1 }, jobs, homes)?.key).toBe('m1|j1');
    expect(matchParent({ cwd: '/p/app', startedAt: T0 - START_SLACK_MS - 1 }, jobs, homes)).toBeUndefined();
    expect(matchParent({ cwd: '/p/other', startedAt: T0 + 1_000 }, jobs, homes)).toBeUndefined();
  });

  it('by command text, which wins over a folder-only match', () => {
    const jobs = [pj('m1', '/p/review', job('j1', T0 + 500)), pj('m2', '/p/main', job('j2', T0, 'cd ~/review && agy -p "look"'))];
    expect(matchParent({ cwd: '/Users/ana/review', startedAt: T0 + 1_000 }, jobs, homes)?.key).toBe('m2|j2');
    expect(matchParent({ cwd: '/p/review', startedAt: T0 + 1_000 }, jobs, homes)?.key).toBe('m1|j1');
  });

  it('two runs in one folder: each conversation goes to the command that started before it, a free one first', () => {
    const jobs = [pj('m1', '/p/app', job('j1', T0)), pj('m2', '/p/app', job('j2', T0 + 2_000))];
    expect(matchParent({ cwd: '/p/app', startedAt: T0 + 1_000 }, jobs, homes)?.key).toBe('m1|j1');
    expect(matchParent({ cwd: '/p/app', startedAt: T0 + 3_000 }, jobs, homes)?.key).toBe('m2|j2');
    // The most recent one already has its conversation: a free one that also fits wins.
    expect(matchParent({ cwd: '/p/app', startedAt: T0 + 3_000 }, jobs, homes, new Set(['m2|j2']))?.key).toBe('m1|j1');
  });
});
