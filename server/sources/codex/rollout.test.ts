// Interpretation of the Codex rollouts (synthetic lines in the paginated and legacy formats).
import { describe, expect, it } from 'vitest';
import { R, SOURCES, threadId } from '../../test/codex-fixtures';
import {
  commandText,
  createCodexState,
  describeCodexTool,
  fileChanges,
  parseRolloutLine,
  parseSessionMeta,
  patchFiles,
  pathFromUri,
  usageFromRateLimits,
  type CodexLineResult,
  type CodexState,
} from './rollout';

const T = threadId(1);
const ctx = { idPrefix: 'acc:t', now: 0 };

function feed(lines: string[], state: CodexState = createCodexState()): { state: CodexState; results: CodexLineResult[] } {
  const results = lines.map((l) => parseRolloutLine(state, l, ctx));
  return { state, results };
}

const texts = (results: CodexLineResult[]) => results.flatMap((r) => r.activities.map((a) => a.activity.text));
const ids = (results: CodexLineResult[]) => results.flatMap((r) => r.activities.map((a) => a.activity.id));

describe('Codex rollout: paginated', () => {
  it('conversation comes from the item_completed; injected context (response_item message) is left out', () => {
    const at = Date.parse('2026-10-09T12:00:00Z');
    const { state, results } = feed([
      R.meta(T, { at }),
      R.message('developer', '<permissions instructions> system secret'),
      R.message('user', '<environment_context>cwd</environment_context>'),
      R.taskStarted('turn1', at + 1),
      R.user(T, 'turn1', 'u1', 'Fix the broken store test', at + 2),
      R.reasoning(T, 'turn1', 'r1', ['Reading the tests'], at + 3),
      R.reasoning(T, 'turn1', 'r2', ['Still thinking'], at + 4),
      R.agent(T, 'turn1', 'a1', 'I fixed the test.', at + 5),
      R.taskComplete('turn1', at + 6, 6_000),
    ]);
    expect(texts(results)).toEqual(['Received “Fix the broken store test”', 'Thinking…', 'Writing the reply', 'Done in 6s']);
    expect(ids(results)).toEqual(['acc:t#u1', 'acc:t#r1', 'acc:t#a1', 'acc:t#turn1:done']);
    expect(results.find((r) => r.activities[0]?.activity.kind === 'prompt')?.activities[0].activity.kind).toBe('prompt');
    expect(state.title).toBe('Fix the broken store test');
    expect(state.mode).toBe('paginated');
    expect(state.gitBranch).toBe('main');
    expect(state.turnOpen).toBe(false);
    const signals = results.flatMap((r) => r.signals.map((s) => s.type));
    expect(signals).toContain('turnStart');
    expect(signals).toContain('turnEnd');
  });

  it('command: the same activities as Bash, command as a list or text, error and denial', () => {
    const { results, state } = feed([
      R.command(T, 't', 'call_1', 'npm test', { output: 'ok' }),
      R.command(T, 't', 'call_2', 'git push origin main', { exit: 1, output: 'rejected\n' }),
      R.command(T, 't', 'call_3', 'rm -rf build', { status: 'declined' }),
    ]);
    const acts = results.flatMap((r) => r.activities.map((a) => a.activity));
    expect(acts.map((a) => [a.id, a.text, a.tool])).toEqual([
      ['acc:t#call_1', 'Running tests', 'Bash'],
      ['acc:t#call_2', 'Pushing commits (git push)', 'Bash'],
      ['acc:t#call_2:e', 'Error in Bash', 'Bash'],
      ['acc:t#call_3', 'Organizing files', 'Bash'],
      ['acc:t#call_3:r', 'You denied: Bash', undefined],
    ]);
    expect(acts[0].detail).toBe('npm test');
    expect(state.stats.toolCalls).toBe(3);
    expect(commandText(['/bin/bash', '-c', 'ls -la'])).toBe('ls -la');
    expect(commandText(['git', 'commit', '-m', 'a message'])).toBe("git commit -m 'a message'");
    expect(commandText('  echo hi ')).toBe('echo hi');
  });

  it('activity in progress (function_call with no output) and the completed item do not duplicate (same call_id)', () => {
    const { results: all, state } = feed([
      R.meta(T),
      R.functionCall('call_9', 'exec_command', { cmd: 'npm run build', yield_time_ms: 10_000 }),
      R.customToolCall('call_x', 'exec', 'await tools.exec_command({cmd: "ls"})'),
    ]);
    const results = all.slice(1);
    expect(results[0].activities[0].activity).toMatchObject({ id: 'acc:t#call_9', text: 'Building the project', tool: 'Bash' });
    expect(results[1].activities[0].activity).toMatchObject({ id: 'acc:t#call_x', text: 'Running code' });
    expect([...state.pending.keys()]).toEqual(['call_9', 'call_x']);
    const done = parseRolloutLine(state, R.command(T, 't', 'call_9', 'npm run build'), ctx);
    expect(done.activities[0].activity.id).toBe('acc:t#call_9');
    expect(state.pending.has('call_9')).toBe(false);
    // In paginated, only the completed item counts as a tool.
    expect(state.stats.toolCalls).toBe(1);
  });

  it('file changes (rollout map or list), apply_patch, MCP and plan', () => {
    const { results, state } = feed([
      R.fileChange(T, 't', 'call_p', {
        '/projects/store/src/app.ts': { type: 'update', unified_diff: '@@ -1 +1 @@\n-a\n+b\n', move_path: null },
        '/projects/store/src/new.ts': { type: 'add', content: 'export {}\n' },
      }),
      R.mcp(T, 't', 'call_m', 'github', 'create_pull_request', { owner: 'o', repo: 'r', title: 'x' }, { result: '{"number": 7, "html_url": "https://github.com/o/r/pull/7"}' }),
      R.functionCall('call_plan', 'update_plan', { plan: [{ step: 'Read the code', status: 'completed' }, { step: 'Fix', status: 'in_progress' }] }),
    ]);
    const acts = results.flatMap((r) => r.activities.map((a) => a.activity));
    expect(acts.map((a) => [a.id, a.text])).toEqual([
      ['acc:t#call_p', 'Editing app.ts'],
      ['acc:t#call_p:1', 'Writing new.ts'],
      ['acc:t#call_m', 'GitHub: create pull request'],
      ['acc:t#call_plan', 'Updating the plan'],
    ]);
    expect(acts[2].tool).toBe('mcp__github__create_pull_request');
    expect(state.tasks).toEqual([
      { id: '1', title: 'Read the code', status: 'completed' },
      { id: '2', title: 'Fix', status: 'in_progress' },
    ]);
    expect(results[1].signals.find((s) => s.type === 'github')).toMatchObject({ event: { kind: 'pr_opened', number: 7, repo: 'o/r' }, key: 'call_m' });
    expect(fileChanges([{ path: '/x/a.ts', kind: 'add', diff: 'hi' }])).toEqual([{ path: '/x/a.ts', kind: 'add', text: 'hi' }]);
    expect(patchFiles('*** Begin Patch\n*** Update File: src/a.ts\n@@\n*** Add File: src/b.ts\n+x\n*** End Patch')).toEqual([
      { path: 'src/a.ts', kind: 'update' },
      { path: 'src/b.ts', kind: 'add' },
    ]);
    expect(describeCodexTool('apply_patch', { command: '*** Begin Patch\n*** Add File: docs/x.md\n+hi\n*** End Patch' })).toMatchObject({ tool: 'Write', desc: { text: 'Writing x.md' } });
    expect(describeCodexTool('Bash', { command: 'pytest -q' }).desc.text).toBe('Running tests');
    expect(describeCodexTool('create_issue', {}, 'mcp__github__').tool).toBe('mcp__github__create_issue');
  });

  it('app code mode: the message sent to you (user_messaging) is the response, without duplicating with the recorded delivery', () => {
    const { results } = feed([
      R.meta(T),
      R.customToolCall('call_js', 'exec', 'await tools.user_messaging.send_message({text: "Found the bug"})'),
      R.delivered('call_msg', 'Found the bug in the checkout'),
      R.mcp(T, 't', 'call_msg', 'codex_apps', 'user_messaging_send_message', { text: 'Found the bug in the checkout' }, { result: 'ok' }),
      R.delivered('call_cut', 'Text cut off', Date.now(), false),
    ]);
    const acts = results.flatMap((r) => r.activities.map((a) => a.activity));
    expect(acts.map((a) => [a.id, a.text, a.detail])).toEqual([
      ['acc:t#call_js', 'Running code', undefined],
      ['acc:t#call_msg', 'Writing the reply', 'Found the bug in the checkout'],
      // The completed item has the same id: the office doesn't duplicate.
      ['acc:t#call_msg', 'Writing the reply', 'Found the bug in the checkout'],
      ['acc:t#call_cut', 'Writing the reply', 'Text cut off'],
    ]);
  });

  it('plan usage: only the default quota (another limit_id is left out)', () => {
    const rl = { ...R.rateLimits({}), limit_id: 'codex_other_model' };
    expect(usageFromRateLimits(rl, 1)).toBeUndefined();
    expect(usageFromRateLimits({ ...rl, limit_id: null }, 1)).toMatchObject({ fiveHour: { utilization: 12.5 } });
  });

  it('GitHub: the push that worked becomes an event; the one that failed does not', () => {
    const ok = 'To github.com:o/r.git\n   abc1234..def5678  main -> main\n';
    const rejected = 'To github.com:o/r.git\n ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs\n';
    const { results } = feed([R.command(T, 't', 'c1', 'git push', { output: ok }), R.command(T, 't', 'c2', 'git push', { exit: 1, output: rejected })]);
    expect(results[0].signals).toContainEqual({ type: 'github', event: { kind: 'push', branch: 'main' }, key: 'c1' });
    expect(results[1].signals.some((s) => s.type === 'github')).toBe(false);
  });

  it('tokens: cumulative total, without adding the cache again', () => {
    const { state } = feed([R.tokens({ input: 1_000, cached: 800, output: 50 }), R.tokens({ input: 3_000, cached: 2_500, output: 120, reasoning: 60 })]);
    expect(state.stats.tokensIn).toBe(3_000);
    expect(state.stats.tokensOut).toBe(120);
  });

  it('plan usage: window by duration, age of the line and no quota', () => {
    const at = Date.parse('2026-10-09T12:00:00Z');
    // Swapped positions: the duration is what counts (10080 = week).
    const swapped = usageFromRateLimits(R.rateLimits({ primary: { used: 70, minutes: 10080, resetsAt: 1_900_000_000 }, secondary: { used: 5.5, minutes: 300 } }), at);
    expect(swapped).toEqual({ source: 'codex', fetchedAt: at, sevenDay: { utilization: 70, resetsAt: 1_900_000_000_000 }, fiveHour: { utilization: 5.5, resetsAt: 2_000_000_000_000 } });
    const none = usageFromRateLimits(R.rateLimits({ primary: null, secondary: null, reached: 'workspace_owner_credits_depleted' }), at);
    expect(none).toEqual({ source: 'codex', fetchedAt: at, noQuota: true });
    expect(usageFromRateLimits(R.rateLimits({ primary: null, secondary: null }), at)).toBeUndefined();
    const { state, results } = feed([R.tokens({ input: 1, output: 1, at, rateLimits: { plan: 'pro' } })]);
    expect(state.planType).toBe('pro');
    expect(results[0].signals).toContainEqual({ type: 'usage', usage: expect.objectContaining({ fetchedAt: at, fiveHour: { utilization: 12.5, resetsAt: 2_000_000_000_000 } }), plan: 'pro' });
  });

  it('interrupted turn and stable ids on a reread (including without an id of its own)', () => {
    // Without session_meta in the window, the format isn't known yet: the legacy response counts.
    const lines = [R.taskStarted('t9'), R.turnAborted('t9'), R.legacyAgent('x')];
    const a = feed(lines);
    const b = feed(lines);
    expect(texts(a.results)).toEqual(['Interrupted by you', 'Writing the reply']);
    expect(ids(a.results)).toEqual(ids(b.results));
    expect(a.state.turnOpen).toBe(false);
  });
});

describe('Codex rollout: legacy', () => {
  it('the basics: prompt, reasoning, response and completed command (function_call + output)', () => {
    const { results, state } = feed([
      R.meta(T, { history: null }),
      R.legacyUser('List the files'),
      R.legacyReasoning('thinking'),
      R.functionCall('c1', 'shell', { command: ['bash', '-lc', 'ls -la'] }),
      R.functionOutput('c1', JSON.stringify({ output: 'error', metadata: { exit_code: 2 } })),
      R.legacyAgent('Done, I listed them.'),
      // In a legacy, item_completed of UserMessage doesn't exist; if it shows up, it doesn't duplicate the conversation.
    ]);
    expect(state.mode).toBe('legacy');
    expect(texts(results)).toEqual(['Received “List the files”', 'Thinking…', 'Exploring folders', 'Error in Bash', 'Writing the reply']);
    expect(state.stats.toolCalls).toBe(1);
    expect(state.title).toBe('List the files');
  });

  it('legacy events are ignored in a paginated rollout', () => {
    const { results } = feed([R.meta(T), R.legacyUser('duplicate'), R.legacyAgent('duplicate')]);
    expect(texts(results)).toEqual([]);
  });
});

describe('session_meta', () => {
  const meta = (source: unknown, extra: Record<string, unknown> = {}) =>
    parseSessionMeta({ id: T, session_id: T, cwd: '/p', source, history_mode: 'paginated', ...extra });

  it('subagent (thread_spawn), internal ones and common sources', () => {
    const parent = threadId(2);
    expect(meta(SOURCES.sub(parent))).toMatchObject({ parentThreadId: parent, agentRole: 'explorer', agentNickname: 'Kepler', internal: false });
    // The key has already appeared as subAgent (camelCase) in the documentation: both count.
    expect(meta({ subAgent: { threadSpawn: { parent_thread_id: parent } } }).parentThreadId).toBe(parent);
    expect(meta(SOURCES.guardian()).internal).toBe(true);
    expect(meta(SOURCES.internal()).internal).toBe(true);
    expect(meta(SOURCES.review()).internal).toBe(true);
    expect(meta('cli', { thread_source: 'guardian_review' }).internal).toBe(true);
    expect(meta('vscode')).toMatchObject({ internal: false, cwd: '/p', historyMode: 'paginated' });
    expect(meta('vscode').parentThreadId).toBeUndefined();
    // No thread_spawn, but with the root different from its own id: the parent is the root.
    expect(meta('exec', { session_id: parent }).parentThreadId).toBe(parent);
    expect(parseSessionMeta({ id: T }).historyMode).toBe('legacy');
  });
});

describe('pathFromUri', () => {
  it('POSIX path, with percent-encoding', () => {
    expect(pathFromUri('file:///repo/a.png')).toBe('/repo/a.png');
    expect(pathFromUri('file:///home/user/my%20file.png')).toBe('/home/user/my file.png');
    expect(pathFromUri('file:///tmp/caf%C3%A9.png')).toBe('/tmp/café.png');
  });

  it('Windows drive (the letter of the URI decides, not the system), with percent-encoding', () => {
    expect(pathFromUri('file:///C:/repo/a.png')).toBe('C:\\repo\\a.png');
    expect(pathFromUri('file:///C:/repo/my%20file.png')).toBe('C:\\repo\\my file.png');
  });

  it('UNC preserves the server, with percent-encoding', () => {
    expect(pathFromUri('file://server/share/a.png')).toBe('\\\\server\\share\\a.png');
    expect(pathFromUri('file://server/share/my%20file.png')).toBe('\\\\server\\share\\my file.png');
  });

  it('what is not file:// and an invalid URI stay as before', () => {
    expect(pathFromUri('/repo/a.png')).toBe('/repo/a.png');
    expect(pathFromUri('C:\\repo\\a.png')).toBe('C:\\repo\\a.png');
    expect(pathFromUri('FILE:///C:/repo/a.png')).toBe('FILE:///C:/repo/a.png');
    expect(pathFromUri(undefined)).toBeUndefined();
    expect(pathFromUri('')).toBeUndefined();
    expect(pathFromUri('   ')).toBeUndefined();
    // Invalid %: the decode fails and the rest after "file://" is what is left. %2F the decode accepts and it becomes a slash.
    expect(pathFromUri('file:///tmp/%ZZ')).toBe('/tmp/%ZZ');
    expect(pathFromUri('file://%')).toBe('%');
    expect(pathFromUri('file:///home/user/a%2Fb.png')).toBe('/home/user/a/b.png');
  });
});

describe('secrets masked before any cut', () => {
  const tok = `ghp_${'A'.repeat(36)}`;
  const LEAK = 'ghp_A';
  const shownOf = (results: CodexLineResult[]) => results.flatMap((r) => r.activities.map((a) => a.activity));

  it('prompt (text, detail) and session title: a token across the old 1000-character cut', () => {
    const text = `Key:${' '.repeat(986)}${tok} rest`;
    const { results, state } = feed([R.meta(T), R.taskStarted('t1'), R.user(T, 't1', 'u1', text)]);
    const prompt = shownOf(results).find((a) => a.kind === 'prompt')!;
    expect(prompt.text).toBe('Received “Key: gh*_*** rest”');
    expect(prompt.detail).toBe('Key: gh*_*** rest');
    expect(state.title).toBe('Key: gh*_*** rest');
    expect(JSON.stringify({ results, title: state.title })).not.toContain(LEAK);
  });

  it('plan steps: a token across the old 480-character cut', () => {
    const { state } = feed([R.meta(T), R.functionCall('p1', 'update_plan', { plan: [{ step: `${' '.repeat(470)}${tok}`, status: 'pending' }] })]);
    expect(state.tasks.map((t) => t.title)).toEqual(['gh*_***']);
  });

  it('subagent prompt: a long token across the old 60-character cut', () => {
    // Built in parts: a three-part token cut after its second part no longer looks like one.
    const jwt = `${'ey'}J${'a'.repeat(20)}.${'b'.repeat(245)}.${'c'.repeat(30)}`;
    const prompt = `Use ${jwt} now`;
    const direct = describeCodexTool('spawn_agent', { message: prompt }).desc;
    expect(direct.text).toBe('Delegating: Use eyJ*** now');
    const { results } = feed([R.meta(T), R.functionCall('s1', 'spawn_agent', { message: prompt })]);
    expect(shownOf(results).map((a) => a.text)).toEqual(['Delegating: Use eyJ*** now']);
    expect(JSON.stringify([direct, results])).not.toContain('eyJa');
  });

  it('error line: a token across the old 140-character cut', () => {
    const { results } = feed([R.command(T, 't', 'c1', 'npm run deploy', { exit: 1, output: `Error: ${'x'.repeat(120)} ${tok}\nline 2` })]);
    const error = shownOf(results).find((a) => a.kind === 'error')!;
    expect(error.detail).toBe(`Error: ${'x'.repeat(120)} gh*_***`);
  });

  it('apply_patch with several files: the list of files in the detail is masked', () => {
    const patch = ['*** Begin Patch', '*** Update File: /p/src/app.ts', '@@', '-a', '+b', `*** Add File: /p/src/${tok}.ts`, '+x', '*** End Patch'].join('\n');
    const { desc } = describeCodexTool('apply_patch', { input: patch });
    expect(desc.detail).toBe('/p/src/app.ts, /p/src/gh*_***.ts');
  });

  it('subagent nickname and role, which were not masked', () => {
    const m = parseSessionMeta({ id: T, source: { subagent: { thread_spawn: { parent_thread_id: threadId(2), agent_nickname: `Kepler ${tok}`, agent_role: `explorer ${tok}` } } } });
    expect(m).toMatchObject({ agentNickname: 'Kepler gh*_***', agentRole: 'explorer gh*_***' });
  });
});

describe('patchFiles: the scan limit', () => {
  it('a file line cut through by the 200,000-character limit is dropped, not passed on as a fragment', () => {
    const head = ['*** Begin Patch', '*** Update File: /p/src/app.ts', '@@', `+${'x'.repeat(199_900)}`].join('\n');
    const cut = `${head}\n*** Add File: /p/src/${'n'.repeat(200)}.ts\n+y\n*** End Patch`;
    expect(head.length).toBeLessThan(200_000);
    expect(cut.length).toBeGreaterThan(200_100);
    expect(patchFiles(cut)).toEqual([{ path: '/p/src/app.ts', kind: 'update' }]);
    // A file line that ends before the limit stays.
    const whole = `${head}\n*** Add File: /p/b.ts\n+${'y'.repeat(1_000)}`;
    expect(patchFiles(whole).map((f) => f.path)).toEqual(['/p/src/app.ts', '/p/b.ts']);
  });
});
