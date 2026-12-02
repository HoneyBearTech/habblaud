// Antigravity source integration: a temporary Antigravity folder (synthetic SQLite conversations), the AccountsService
// and the Office, with parents that track their shell commands (Office.setShells).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentInfo, ShellJob } from '../../../shared/types';
import { AccountsService } from '../../accounts/service';
import { setQuiet } from '../../log';
import { NameStore } from '../../model/names';
import { Office } from '../../model/office';
import { antigravityHome, conversationId, HAS_SQLITE, sqlite, T, type StepSpec } from '../../test/antigravity-fixtures';
import { tempDir } from '../../test/fixtures';
import { AntigravitySource, HOLD_MS, PLACEHOLDER_DELAY_MS, QUIET_WINDOW_MS, RECENT_WRITE_MS } from './source';

setQuiet(true);

const C1 = conversationId(1);
const C2 = conversationId(2);
const ACC = 'antigravity-cli';
const KEY = `${ACC}:${C1}`;

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

function setup(opts: { sqlite?: null | 'auto'; dirs?: 'none'; maxCoworkers?: number } = {}) {
  const h = antigravityHome();
  cleanups.push(h.cleanup);
  const tmp = tempDir('habblaud-agy-src-');
  cleanups.push(tmp.cleanup);
  let clock = Math.floor(Date.now() / 1000) * 1000;
  const now = () => clock;
  const late: { office?: Office } = {};
  const accounts = new AccountsService({ dirs: [], home: h.home, env: {}, now, onChange: () => late.office?.markDirty() });
  const office = new Office({
    names: new NameStore(null),
    version: 'test',
    startedAt: clock,
    accounts: (s) => accounts.list(s),
    sources: () => [],
    accountName: (id) => accounts.find(id)?.detected.name,
    now,
  });
  late.office = office;
  const source = new AntigravitySource({
    accounts,
    office,
    dirs: opts.dirs === 'none' ? [] : [h.dir],
    env: {},
    home: h.home,
    now,
    watch: false,
    ...(opts.sqlite === 'auto' ? {} : { sqlite: opts.sqlite === null ? null : sqlite }),
    tmpRoot: tmp.dir,
    ...(opts.maxCoworkers === undefined ? {} : { maxCoworkers: opts.maxCoworkers }),
  });
  cleanups.unshift(() => source.stop());
  return {
    h,
    tmp: tmp.dir,
    accounts,
    office,
    source,
    now,
    advance(ms: number) {
      clock += ms;
    },
    poll() {
      source.poll();
      office.tick();
      office.commit();
    },
    agent(id = KEY): AgentInfo | undefined {
      return office.commit().snapshot.agents.find((a) => a.id === id);
    },
    /** Writes a conversation whose file was last written at `writtenAt` (default: now). */
    write(id: string, cwd: string, steps: StepSpec[], writtenAt = clock) {
      h.conversation(id, { cwd, createdAt: steps[0]?.at ?? clock, steps }, { mtime: writtenAt });
    },
    /** A session of the default tool in `cwd` (it tracks its shell commands). */
    parent(id: string, cwd: string, account = 'acc-main') {
      office.addMain({ id, account, sessionId: `s-${id}`, cwd, role: 'Main agent', startedAt: clock - 600_000, status: 'working' });
    },
  };
}

function job(id: string, startedAt: number, command?: string): ShellJob {
  const j: ShellJob = { id, label: 'Running agy', startedAt, background: false, kind: 'shell' };
  if (command) j.command = command;
  return j;
}

/** A command as sources/shells.ts publishes it: the id is the tool_use id until a background task id replaces it. */
function tracked(toolUseId: string, startedAt: number, command: string, background = false, taskId?: string): ShellJob {
  return { ...job(taskId ?? toolUseId, startedAt, command), toolUseId, background };
}

function fingerprint(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) {
    const st = statSync(join(dir, name));
    out[name] = `${st.size}:${st.mtimeMs}:${createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')}`;
  }
  return out;
}

describe.skipIf(!HAS_SQLITE)('Antigravity source: main agents', () => {
  it('a conversation: main agent in its folder, with the first prompt as title, the tool activity and the account', () => {
    const ctx = setup();
    const t0 = ctx.now();
    ctx.write(C1, '/home/user/project', [
      { idx: 0, type: T.prompt, at: t0 - 20_000, prompt: 'Review the plan' },
      { idx: 1, type: T.reply, at: t0 - 19_000 },
      { idx: 2, type: T.tool, at: t0 - 18_000, tool: { name: 'run_command', args: { CommandLine: 'git diff --stat' } } },
    ]);
    ctx.source.boot();
    const a = ctx.agent()!;
    expect(a).toMatchObject({ kind: 'main', provider: 'antigravity', account: ACC, roomId: '/home/user/project', title: 'Review the plan', status: 'working', sessionId: C1 });
    expect(a.activity).toMatchObject({ tool: 'Bash', kind: 'git' });
    expect(a.stats).toEqual({ toolCalls: 1, tokensIn: 0, tokensOut: 0, subagents: 0 });
    expect(a.startedAt).toBe(t0 - 20_000);
    expect(ctx.accounts.entriesOf('antigravity').map((e) => e.id)).toEqual([ACC]);
    expect(ctx.source.sources()).toEqual([{ label: ACC, provider: 'antigravity', path: ctx.h.dir, sessions: 1, ok: true }]);
    expect(ctx.source.transcriptPathOf()).toBeUndefined();
  });

  it('a finished reply last = idle once the file is quiet; a new step makes it work again; 30 min quiet = leaves', () => {
    const ctx = setup();
    const t0 = ctx.now();
    ctx.write(C1, '/p', [
      { idx: 0, type: T.prompt, at: t0 - 2_000, prompt: 'Count' },
      { idx: 1, type: T.reply, at: t0 - 1_000 },
    ]);
    ctx.source.boot();
    expect(ctx.agent()?.status).toBe('working'); // written within RECENT_WRITE_MS
    ctx.advance(RECENT_WRITE_MS + 1_000);
    ctx.poll();
    expect(ctx.agent()?.status).toBe('idle');
    ctx.h.addSteps(C1, [{ idx: 2, type: T.prompt, at: ctx.now(), prompt: 'Again' }]);
    ctx.h.touch(C1, ctx.now());
    ctx.poll();
    expect(ctx.agent()).toMatchObject({ status: 'working', activity: { kind: 'prompt' } });
    ctx.h.addSteps(C1, [{ idx: 3, type: T.reply, at: ctx.now() }]);
    ctx.h.touch(C1, ctx.now());
    ctx.advance(QUIET_WINDOW_MS + 1_000);
    ctx.poll();
    expect(ctx.agent()?.status).toBe('offline');
  });

  it('a tool call last with no write keeps it working (the model is busy) until the quiet window', () => {
    const ctx = setup();
    const t0 = ctx.now();
    ctx.write(C1, '/p', [
      { idx: 0, type: T.prompt, at: t0 - 60_000, prompt: 'Long one' },
      { idx: 1, type: T.tool, at: t0 - 59_000, tool: { name: 'read_file', args: { Path: '/p/a.ts' } } },
    ], t0 - 59_000);
    ctx.source.boot();
    expect(ctx.agent()?.status).toBe('working');
  });

  it('an old conversation (quiet for more than the window) is not shown', () => {
    const ctx = setup();
    const t0 = ctx.now();
    ctx.write(C1, '/p', [{ idx: 0, type: T.prompt, at: t0 - QUIET_WINDOW_MS - 60_000, prompt: 'Old' }], t0 - QUIET_WINDOW_MS - 60_000);
    ctx.source.boot();
    expect(ctx.agent()).toBeUndefined();
  });

  it('a new conversation with no parent is held back for a moment, then shown on its own', () => {
    const ctx = setup();
    ctx.source.boot();
    ctx.write(C1, '/p', [{ idx: 0, type: T.prompt, at: ctx.now(), prompt: 'Hi' }]);
    ctx.poll();
    expect(ctx.agent()).toBeUndefined();
    ctx.advance(HOLD_MS);
    ctx.poll();
    expect(ctx.agent()?.kind).toBe('main');
  });

  it('reads copies only: the conversations folder is unchanged, and the private folder goes on stop()', () => {
    const ctx = setup();
    ctx.write(C1, '/p', [{ idx: 0, type: T.prompt, at: ctx.now(), prompt: 'Hi' }]);
    const before = fingerprint(ctx.h.conversations);
    ctx.source.boot();
    ctx.advance(RECENT_WRITE_MS + 1);
    ctx.poll();
    expect(ctx.agent()).toBeDefined();
    expect(fingerprint(ctx.h.conversations)).toEqual(before);
    const folder = ctx.source.copyReader()?.folder();
    expect(folder && readdirSync(folder)).toEqual([]);
    ctx.source.stop();
    expect(existsSync(folder!)).toBe(false);
  });
  it('start() removes the temporary folders a killed Habblaud left behind', () => {
    const ctx = setup();
    const stale = join(ctx.tmp, 'habblaud-antigravity-999999-AbC123');
    mkdirSync(stale);
    writeFileSync(join(stale, '1.db'), 'x');
    ctx.source.start();
    expect(existsSync(stale)).toBe(false);
  });
});

describe.skipIf(!HAS_SQLITE)('Antigravity source: nested runs (coworkers)', () => {
  it('matched by the parent folder: a coworker with the Antigravity tag and account; done when the command ends; never a main', () => {
    const ctx = setup();
    ctx.parent('m1', '/p/app');
    ctx.source.boot();
    const t0 = ctx.now();
    ctx.office.setShells('m1', [job('j1', t0, 'agy -p "review the diff"')]);
    ctx.advance(1_000);
    ctx.write(C1, '/p/app', [{ idx: 0, type: T.prompt, at: ctx.now(), prompt: 'review the diff' }]);
    ctx.poll();
    const sub = ctx.agent()!;
    expect(sub).toMatchObject({ kind: 'sub', parentId: 'm1', provider: 'antigravity', account: ACC, title: 'review the diff', status: 'working', roomId: '/p/app' });
    ctx.h.addSteps(C1, [{ idx: 1, type: T.tool, at: ctx.now(), tool: { name: 'run_command', args: { CommandLine: 'npm test' } } }]);
    ctx.h.touch(C1, ctx.now() + 1);
    ctx.advance(1_000);
    ctx.poll();
    expect(ctx.agent()?.activity).toMatchObject({ tool: 'Bash', kind: 'test' });
    // The command ends: the coworker is done and leaves like other subagents.
    ctx.office.setShells('m1', []);
    ctx.poll();
    expect(ctx.agent()?.status).toBe('done');
    // New writes later never bring it back as a main agent.
    ctx.advance(60_000);
    ctx.h.addSteps(C1, [{ idx: 2, type: T.reply, at: ctx.now() }]);
    ctx.h.touch(C1, ctx.now());
    for (let i = 0; i < 3; i++) {
      ctx.advance(10_000);
      ctx.poll();
    }
    expect(ctx.office.list().filter((a) => a.id === KEY && a.kind === 'main')).toEqual([]);
    expect(ctx.agent()).toBeUndefined();
  });

  it('matched by the command text (folder elsewhere, written with ~)', () => {
    const ctx = setup();
    ctx.parent('m1', '/p/main');
    ctx.source.boot();
    ctx.office.setShells('m1', [job('j1', ctx.now(), `cd ~/reviews/app && agy -p x`)]);
    ctx.advance(500);
    ctx.write(C1, join(ctx.h.home, 'reviews', 'app'), [{ idx: 0, type: T.prompt, at: ctx.now(), prompt: 'x' }]);
    ctx.poll();
    expect(ctx.agent()).toMatchObject({ kind: 'sub', parentId: 'm1' });
  });

  it("a conversation that shows up before the parent's transcript has the command is still claimed (no ghost)", () => {
    const ctx = setup();
    ctx.parent('m1', '/p/app');
    ctx.source.boot();
    const t0 = ctx.now();
    ctx.write(C1, '/p/app', [{ idx: 0, type: T.prompt, at: t0, prompt: 'late parent' }]);
    ctx.poll();
    expect(ctx.agent()).toBeUndefined();
    ctx.advance(HOLD_MS - 1_000);
    ctx.office.setShells('m1', [job('j1', t0 - 500, 'agy -p "late parent"')]);
    ctx.poll();
    expect(ctx.agent()).toMatchObject({ kind: 'sub', parentId: 'm1' });
    expect(ctx.office.commit().snapshot.agents.filter((a) => a.kind === 'main').map((a) => a.id)).toEqual(['m1']);
  });

  it('two sessions running agy in one folder: each conversation joins its own command', () => {
    const ctx = setup();
    ctx.parent('m1', '/p/app');
    ctx.parent('m2', '/p/app');
    ctx.source.boot();
    const t0 = ctx.now();
    ctx.office.setShells('m1', [job('j1', t0, 'agy -p one')]);
    ctx.advance(1_000);
    ctx.write(C1, '/p/app', [{ idx: 0, type: T.prompt, at: ctx.now(), prompt: 'one' }]);
    ctx.poll();
    ctx.advance(1_000);
    ctx.office.setShells('m2', [job('j2', ctx.now(), 'agy -p two')]);
    ctx.advance(1_000);
    ctx.write(C2, '/p/app', [{ idx: 0, type: T.prompt, at: ctx.now(), prompt: 'two' }]);
    ctx.poll();
    expect(ctx.agent(KEY)?.parentId).toBe('m1');
    expect(ctx.agent(`${ACC}:${C2}`)?.parentId).toBe('m2');
  });

  it('two commands in one folder a second apart, one conversation readable: one coworker and one placeholder', () => {
    const ctx = setup();
    ctx.parent('m1', '/p/app');
    ctx.source.boot();
    const t0 = ctx.now();
    ctx.office.setShells('m1', [job('j1', t0, 'agy -p one'), job('j2', t0 + 1_000, 'agy -p two')]);
    ctx.advance(1_500);
    ctx.write(C1, '/p/app', [{ idx: 0, type: T.prompt, at: ctx.now(), prompt: 'two' }]);
    ctx.poll();
    // The newer command gets the conversation.
    expect(ctx.agent()).toMatchObject({ kind: 'sub', parentId: 'm1', status: 'working' });
    for (let i = 0; i < 2; i++) {
      ctx.advance(PLACEHOLDER_DELAY_MS);
      ctx.poll();
    }
    // The older one is still in the office, as a placeholder.
    expect(ctx.agent('m1#agy:j1')).toMatchObject({ kind: 'sub', parentId: 'm1', status: 'working' });
    expect(ctx.agent('m1#agy:j2')).toBeUndefined();
    expect(ctx.office.list().filter((a) => a.kind === 'sub').map((a) => a.id).sort()).toEqual([KEY, 'm1#agy:j1'].sort());
  });

  it('a subagent of the session can be the parent', () => {
    const ctx = setup();
    ctx.parent('m1', '/p/app');
    ctx.office.addSub({ id: 's-m1:a1', parentId: 'm1', sessionId: 's-m1', role: 'Explore', background: false, startedAt: ctx.now() });
    ctx.source.boot();
    ctx.office.setShells('s-m1:a1', [job('j1', ctx.now(), 'agy -p x')]);
    ctx.write(C1, '/p/app', [{ idx: 0, type: T.prompt, at: ctx.now() + 200, prompt: 'x' }]);
    ctx.poll();
    expect(ctx.agent()).toMatchObject({ kind: 'sub', parentId: 's-m1:a1', provider: 'antigravity' });
  });

  it('a foreground command sent to the background mid-run (its id becomes the task id) keeps its coworker working', () => {
    const ctx = setup();
    ctx.parent('m1', '/p/app');
    ctx.source.boot();
    const t0 = ctx.now();
    const cmd = 'agy -p "long review"';
    ctx.office.setShells('m1', [tracked('toolu_fg', t0, cmd)]);
    ctx.advance(1_000);
    ctx.write(C1, '/p/app', [{ idx: 0, type: T.prompt, at: ctx.now(), prompt: 'long review' }]);
    ctx.poll();
    expect(ctx.agent()).toMatchObject({ kind: 'sub', parentId: 'm1', status: 'working' });
    // Sent to the background: the published id turns into the task id; the tool_use id stays.
    ctx.office.setShells('m1', [tracked('toolu_fg', t0, cmd, true, 'btask1')]);
    for (let i = 0; i < 3; i++) {
      ctx.advance(1_000);
      ctx.poll();
      expect(ctx.agent()?.status).toBe('working');
    }
    ctx.h.addSteps(C1, [{ idx: 1, type: T.tool, at: ctx.now(), tool: { name: 'run_command', args: { CommandLine: 'npm test' } } }]);
    ctx.h.touch(C1, ctx.now() + 1);
    ctx.advance(1_000);
    ctx.poll();
    expect(ctx.agent()).toMatchObject({ status: 'working', activity: { tool: 'Bash', kind: 'test' } });
    // No placeholder was added for the same command.
    ctx.advance(PLACEHOLDER_DELAY_MS);
    ctx.poll();
    expect(ctx.office.list().filter((a) => a.kind === 'sub').map((a) => a.id)).toEqual([KEY]);
    // Only the real end of the command finishes it.
    ctx.office.setShells('m1', []);
    ctx.poll();
    expect(ctx.agent()?.status).toBe('done');
  });

  it('run_in_background whose tool_result (task id, later start) arrives after the match keeps its coworker working', () => {
    const ctx = setup();
    ctx.parent('m1', '/p/app');
    ctx.source.boot();
    const t0 = ctx.now();
    const cmd = 'agy -p "check it"';
    ctx.office.setShells('m1', [tracked('toolu_bg', t0, cmd, true)]);
    ctx.advance(500);
    ctx.write(C1, '/p/app', [{ idx: 0, type: T.prompt, at: ctx.now(), prompt: 'check it' }]);
    ctx.poll();
    expect(ctx.agent()).toMatchObject({ kind: 'sub', parentId: 'm1', status: 'working' });
    // The tool_result: the task id replaces the id and the start moves to the launch.
    ctx.advance(2_000);
    ctx.office.setShells('m1', [tracked('toolu_bg', t0 + 2_000, cmd, true, 'btask2')]);
    ctx.poll();
    expect(ctx.agent()?.status).toBe('working');
    ctx.advance(PLACEHOLDER_DELAY_MS);
    ctx.poll();
    expect(ctx.agent()?.status).toBe('working');
    expect(ctx.office.list().filter((a) => a.kind === 'sub').map((a) => a.id)).toEqual([KEY]);
    ctx.office.setShells('m1', []);
    ctx.poll();
    expect(ctx.agent()?.status).toBe('done');
  });

  it('a coworker whose conversation file goes away is still completed when its command ends', () => {
    const ctx = setup();
    ctx.parent('m1', '/p/app');
    ctx.source.boot();
    const t0 = ctx.now();
    ctx.office.setShells('m1', [tracked('toolu_a', t0, 'agy -p "a"')]);
    ctx.advance(1_000);
    ctx.write(C1, '/p/app', [{ idx: 0, type: T.prompt, at: ctx.now(), prompt: 'a' }]);
    ctx.poll();
    expect(ctx.agent()).toMatchObject({ kind: 'sub', status: 'working' });
    rmSync(ctx.h.pathOf(C1));
    for (let i = 0; i < 2; i++) {
      ctx.advance(10_000);
      ctx.poll();
    }
    // The command still runs: the coworker stays.
    expect(ctx.agent()?.status).toBe('working');
    ctx.office.setShells('m1', []);
    ctx.poll();
    expect(ctx.agent()?.status).toBe('done');
  });

  it('a coworker whose conversation file comes back goes on as the same coworker (never a main)', () => {
    const ctx = setup();
    ctx.parent('m1', '/p/app');
    ctx.source.boot();
    const t0 = ctx.now();
    ctx.office.setShells('m1', [tracked('toolu_b', t0, 'agy -p "b"')]);
    ctx.advance(1_000);
    const steps: StepSpec[] = [{ idx: 0, type: T.prompt, at: ctx.now(), prompt: 'b' }];
    ctx.write(C1, '/p/app', steps);
    ctx.poll();
    expect(ctx.agent()).toMatchObject({ kind: 'sub', status: 'working' });
    rmSync(ctx.h.pathOf(C1));
    ctx.advance(10_000);
    ctx.poll();
    // Back, with a new step: same coworker, new activity, no main agent, no placeholder.
    ctx.write(C1, '/p/app', [...steps, { idx: 1, type: T.tool, at: ctx.now(), tool: { name: 'run_command', args: { CommandLine: 'npm test' } } }]);
    for (let i = 0; i < 2; i++) {
      ctx.advance(HOLD_MS);
      ctx.poll();
    }
    expect(ctx.agent()).toMatchObject({ kind: 'sub', parentId: 'm1', status: 'working', activity: { tool: 'Bash', kind: 'test' } });
    expect(ctx.office.list().filter((a) => a.kind === 'main').map((a) => a.id)).toEqual(['m1']);
    expect(ctx.office.list().filter((a) => a.kind === 'sub').map((a) => a.id)).toEqual([KEY]);
    ctx.office.setShells('m1', []);
    ctx.poll();
    expect(ctx.agent()?.status).toBe('done');
  });

  it('a finished coworker whose link was dropped (cap) is never shown on its own while its conversation is recent', () => {
    const ctx = setup({ maxCoworkers: 1 });
    ctx.parent('m1', '/p/app');
    ctx.source.boot();
    ctx.office.setShells('m1', [tracked('toolu_1', ctx.now(), 'agy -p one')]);
    ctx.advance(1_000);
    ctx.write(C1, '/p/app', [{ idx: 0, type: T.prompt, at: ctx.now(), prompt: 'one' }]);
    ctx.poll();
    expect(ctx.agent()).toMatchObject({ kind: 'sub', status: 'working' });
    ctx.office.setShells('m1', []);
    ctx.poll();
    expect(ctx.agent()?.status).toBe('done');
    // A second run finishes the cap: the first, finished link is dropped.
    ctx.advance(60_000);
    ctx.office.setShells('m1', [tracked('toolu_2', ctx.now(), 'agy -p two')]);
    ctx.advance(1_000);
    ctx.write(C2, '/p/app', [{ idx: 0, type: T.prompt, at: ctx.now(), prompt: 'two' }]);
    ctx.poll();
    expect(ctx.agent(`${ACC}:${C2}`)).toMatchObject({ kind: 'sub', status: 'working' });
    // The first conversation is still recent (and written again): never a main agent, never a coworker again.
    ctx.h.addSteps(C1, [{ idx: 1, type: T.reply, at: ctx.now() }]);
    ctx.h.touch(C1, ctx.now());
    for (let i = 0; i < 3; i++) {
      ctx.advance(HOLD_MS);
      ctx.poll();
    }
    expect(ctx.office.list().filter((a) => a.kind === 'main').map((a) => a.id)).toEqual(['m1']);
    expect(ctx.office.list().filter((a) => a.id === KEY && a.status !== 'done')).toEqual([]);
  });

  it("a subagent's background command taken over by the main agent keeps its coworker (moved to the main agent)", () => {
    const ctx = setup();
    ctx.parent('m1', '/p/app');
    ctx.office.addSub({ id: 'sub1', parentId: 'm1', sessionId: 's-m1', role: 'Explore', background: false, startedAt: ctx.now() });
    ctx.source.boot();
    const t0 = ctx.now();
    const bg = tracked('toolu_s', t0, 'agy -p "deep check"', true, 'btask_s');
    ctx.office.setShells('sub1', [bg]);
    ctx.advance(1_000);
    ctx.write(C1, '/p/app', [{ idx: 0, type: T.prompt, at: ctx.now(), prompt: 'deep check' }]);
    ctx.poll();
    expect(ctx.agent()).toMatchObject({ kind: 'sub', parentId: 'sub1', status: 'working' });
    // The subagent finishes; its background shell goes on, now published by the main agent.
    ctx.office.completeSub('sub1');
    ctx.office.setShells('m1', [bg]);
    for (let i = 0; i < 3; i++) {
      ctx.advance(PLACEHOLDER_DELAY_MS);
      ctx.poll();
      expect(ctx.agent()).toMatchObject({ kind: 'sub', parentId: 'm1', status: 'working' });
    }
    expect(ctx.office.list().filter((a) => a.provider === 'antigravity').map((a) => a.id)).toEqual([KEY]);
    ctx.office.setShells('m1', []);
    ctx.poll();
    expect(ctx.agent()?.status).toBe('done');
  });

  it('after a restart, a run shown on its own before its parent is known moves under the parent quietly', () => {
    const ctx = setup();
    ctx.parent('m1', '/p/app');
    const t0 = ctx.now();
    // agy is busy (a tool call in flight) when Habblaud starts; the parent's shells are not read yet.
    ctx.write(C1, '/p/app', [
      { idx: 0, type: T.prompt, at: t0 - 4_000, prompt: 'nested review' },
      { idx: 1, type: T.tool, at: t0 - 2_000, status: 1, tool: { name: 'run_command', args: { CommandLine: 'git diff' } } },
    ], t0 - 2_000);
    ctx.source.boot();
    ctx.office.commit();
    expect(ctx.agent()).toMatchObject({ kind: 'main' });
    // The parent's transcript is read: its command is running.
    ctx.office.setShells('m1', [tracked('toolu_r', t0 - 5_000, 'agy -p "nested review"')]);
    ctx.advance(1_000);
    ctx.source.poll();
    ctx.office.tick();
    const out = ctx.office.commit();
    expect(out.snapshot.agents.find((a) => a.id === KEY)).toMatchObject({ kind: 'sub', parentId: 'm1', provider: 'antigravity', status: 'working' });
    expect(out.notices.filter((n) => n.agentId === KEY)).toEqual([]);
    expect(out.snapshot.agents.filter((a) => a.status === 'offline')).toEqual([]);
    // No placeholder for that command.
    ctx.advance(PLACEHOLDER_DELAY_MS);
    ctx.poll();
    expect(ctx.office.list().filter((a) => a.provider === 'antigravity').map((a) => a.id)).toEqual([KEY]);
    ctx.office.setShells('m1', []);
    ctx.poll();
    expect(ctx.agent()?.status).toBe('done');
  });

  it('a command whose conversation is shown on its own (already finished) gets no placeholder', () => {
    const ctx = setup();
    ctx.parent('m1', '/p/app');
    const t0 = ctx.now();
    ctx.write(C1, '/p/app', [
      { idx: 0, type: T.prompt, at: t0 - 60_000, prompt: 'quick' },
      { idx: 1, type: T.reply, at: t0 - 59_000 },
    ], t0 - 59_000);
    ctx.source.boot();
    expect(ctx.agent()).toMatchObject({ kind: 'main', status: 'idle' });
    ctx.office.setShells('m1', [tracked('toolu_q', t0 - 61_000, 'agy -p quick')]);
    for (let i = 0; i < 2; i++) {
      ctx.advance(PLACEHOLDER_DELAY_MS);
      ctx.poll();
    }
    expect(ctx.office.list().filter((a) => a.kind === 'sub')).toEqual([]);
    expect(ctx.agent()).toMatchObject({ kind: 'main' });
  });

  it('a conversation that started well before the command is not its child', () => {
    const ctx = setup();
    ctx.parent('m1', '/p/app');
    const t0 = ctx.now();
    ctx.write(C1, '/p/app', [{ idx: 0, type: T.prompt, at: t0 - 60_000, prompt: 'mine' }]);
    ctx.source.boot();
    ctx.office.setShells('m1', [job('j1', t0, 'agy -p x')]);
    ctx.poll();
    expect(ctx.agent()?.kind).toBe('main');
  });
});

describe('Antigravity source: placeholder coworker', () => {
  for (const variant of ['no node:sqlite', 'no Antigravity folder'] as const) {
    it(`a command that runs agy gets a placeholder coworker (${variant}), done when it ends`, () => {
      const ctx = setup(variant === 'no node:sqlite' ? { sqlite: null } : { dirs: 'none' });
      ctx.parent('m1', '/p/app', 'acc-main');
      ctx.source.boot();
      const t0 = ctx.now();
      const cmd = 'cd /p/app && env FOO=1 agy -p "check the build"';
      ctx.office.setShells('m1', [job('j1', t0, cmd), job('j2', t0, 'npm test')]);
      ctx.poll();
      expect(ctx.agent('m1#agy:j1')).toBeUndefined();
      ctx.advance(PLACEHOLDER_DELAY_MS);
      ctx.poll();
      expect(ctx.agent('m1#agy:j1')).toMatchObject({ kind: 'sub', parentId: 'm1', provider: 'antigravity', account: 'acc-main', title: cmd, status: 'working' });
      expect(ctx.agent('m1#agy:j2')).toBeUndefined();
      ctx.office.setShells('m1', []);
      ctx.poll();
      expect(ctx.agent('m1#agy:j1')?.status).toBe('done');
    });
  }

  it('a placeholder survives its command going to the background (same coworker, not done, not added again)', () => {
    const ctx = setup({ dirs: 'none' });
    ctx.parent('m1', '/p/app');
    ctx.source.boot();
    const t0 = ctx.now();
    const cmd = 'agy -p "check the build"';
    ctx.office.setShells('m1', [tracked('toolu_ph', t0, cmd)]);
    ctx.advance(PLACEHOLDER_DELAY_MS);
    ctx.poll();
    expect(ctx.agent('m1#agy:toolu_ph')?.status).toBe('working');
    ctx.office.setShells('m1', [tracked('toolu_ph', t0, cmd, true, 'btask3')]);
    for (let i = 0; i < 3; i++) {
      ctx.advance(PLACEHOLDER_DELAY_MS);
      ctx.poll();
    }
    expect(ctx.agent('m1#agy:toolu_ph')?.status).toBe('working');
    expect(ctx.office.list().filter((a) => a.kind === 'sub').map((a) => a.id)).toEqual(['m1#agy:toolu_ph']);
    ctx.office.setShells('m1', []);
    ctx.poll();
    expect(ctx.agent('m1#agy:toolu_ph')?.status).toBe('done');
  });

  it('with no Antigravity folder node:sqlite is never loaded (no warning at startup); placeholders still work', () => {
    const load = vi.spyOn(process, 'getBuiltinModule');
    try {
      const ctx = setup({ sqlite: 'auto', dirs: 'none' });
      ctx.parent('m1', '/p/app');
      ctx.source.start();
      ctx.office.setShells('m1', [job('j1', ctx.now(), 'agy -p "x"')]);
      ctx.advance(PLACEHOLDER_DELAY_MS);
      ctx.poll();
      expect(ctx.agent('m1#agy:j1')?.status).toBe('working');
      expect(load.mock.calls.filter(([id]) => String(id).includes('sqlite'))).toEqual([]);
      expect(ctx.source.copyReader()).toBeUndefined();
    } finally {
      load.mockRestore();
    }
  });

  it("a placeholder under a subagent moves to the main agent when the main takes over the command; no second one", () => {
    const ctx = setup({ dirs: 'none' });
    ctx.parent('m1', '/p/app');
    ctx.office.addSub({ id: 'sub1', parentId: 'm1', sessionId: 's-m1', role: 'Explore', background: false, startedAt: ctx.now() });
    ctx.source.boot();
    const bg = tracked('toolu_p', ctx.now(), 'agy -p "x"', true, 'btask_p');
    ctx.office.setShells('sub1', [bg]);
    ctx.advance(PLACEHOLDER_DELAY_MS);
    ctx.poll();
    expect(ctx.agent('sub1#agy:toolu_p')).toMatchObject({ parentId: 'sub1', status: 'working' });
    ctx.office.completeSub('sub1');
    ctx.office.setShells('m1', [bg]);
    for (let i = 0; i < 2; i++) {
      ctx.advance(PLACEHOLDER_DELAY_MS);
      ctx.poll();
    }
    expect(ctx.agent('sub1#agy:toolu_p')).toMatchObject({ parentId: 'm1', status: 'working' });
    expect(ctx.office.list().filter((a) => a.provider === 'antigravity').map((a) => a.id)).toEqual(['sub1#agy:toolu_p']);
    ctx.office.setShells('m1', []);
    ctx.poll();
    expect(ctx.agent('sub1#agy:toolu_p')?.status).toBe('done');
  });

  it('without node:sqlite the account is listed with the reason', () => {
    const ctx = setup({ sqlite: null });
    expect(ctx.source.reads()).toBe(false);
    expect(ctx.source.sources()).toMatchObject([{ label: ACC, provider: 'antigravity', ok: false, error: expect.stringMatching(/node:sqlite/) }]);
  });

  it.skipIf(!HAS_SQLITE)('a conversation that matches the command replaces its placeholder', () => {
    const ctx = setup();
    ctx.parent('m1', '/p/app');
    ctx.source.boot();
    const t0 = ctx.now();
    ctx.office.setShells('m1', [job('j1', t0, 'agy -p slow')]);
    ctx.advance(PLACEHOLDER_DELAY_MS);
    ctx.poll();
    expect(ctx.agent('m1#agy:j1')?.status).toBe('working');
    ctx.write(C1, '/p/app', [{ idx: 0, type: T.prompt, at: ctx.now(), prompt: 'slow' }]);
    ctx.poll();
    expect(ctx.agent()).toMatchObject({ kind: 'sub', parentId: 'm1' });
    expect(ctx.agent('m1#agy:j1')?.status).toBe('done');
  });
});
