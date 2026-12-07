// Codex approval requests in the permission registry: the agent by thread (agent_id ?? session_id) among the Codex
// agents (the account only breaks ties), no suggestions or questions, deny only with a reason (interrupt and "always
// allow" = unsupported), no search for the answer in the transcript, waitingFor "approve a command", and the titles
// by the Codex names (Bash, network access, apply_patch, request_permissions, mcp__…, write_stdin). Synthetic data.
import { describe, expect, it } from 'vitest';
import { setQuiet } from '../log';
import { NameStore } from '../model/names';
import { Office } from '../model/office';
import { codexToolView, patchFiles } from './codex';
import { PermissionRegistry, type WaitResult } from './registry';

setQuiet(true);

const THREAD = '0199b0c0-1234-7abc-8def-0123456789ab';
const CHILD = '0199b0c0-5678-7abc-8def-0123456789ab';
const MAIN = `.codex:${THREAD}`;
const SUB = `.codex:${CHILD}`;
const CLAUDE = 'acc:1';

function setup() {
  let now = 1_000_000;
  const clock = { now: () => now, advance: (ms: number) => (now += ms) };
  let permissions: PermissionRegistry | undefined;
  const office = new Office({
    names: new NameStore(null),
    version: 't',
    startedAt: 0,
    accounts: () => [],
    sources: () => [],
    accountName: () => undefined,
    permissions: () => permissions?.snapshot() ?? new Map(),
    now: clock.now,
  });
  office.addMain({ id: MAIN, provider: 'codex', account: '.codex', sessionId: THREAD, cwd: '/p/store', role: 'Main agent', startedAt: 0, status: 'working' });
  office.addSub({ id: SUB, parentId: MAIN, sessionId: CHILD, role: 'worker', background: false, startedAt: 0 });
  office.addMain({ id: CLAUDE, account: 'acc', sessionId: 'sess-1', cwd: '/p/store', role: 'Main agent', startedAt: 0, status: 'working' });
  const scans: string[] = [];
  permissions = new PermissionRegistry({
    office,
    viewers: () => 1,
    transcriptPathOf: (id) => {
      scans.push(id);
      return undefined;
    },
    codexAccount: (account, codexHome) => (codexHome === '/u/.codex-two' ? '.codex~2' : account),
    now: clock.now,
  });
  return { office, registry: permissions, clock, scans };
}

function codexInput(over: Record<string, unknown> = {}) {
  return {
    provider: 'codex',
    account: '.codex',
    codexHome: '/u/.codex',
    session_id: THREAD,
    cwd: '/p/store',
    tool_name: 'Bash',
    tool_input: { command: 'npm test', description: 'Run the tests' },
    timeout_ms: 25_000,
    ...over,
  };
}

function registered(r: ReturnType<PermissionRegistry['register']>): string {
  if ('skip' in r) throw new Error(`skipped: ${r.skip}`);
  return r.id;
}

const snapAgent = (office: Office, id: string) => office.commit().snapshot.agents.find((a) => a.id === id);

describe('PermissionRegistry: Codex requests', () => {
  it('publishes on the Codex agent: provider codex, "approve a command", no suggestions', () => {
    const { office, registry } = setup();
    const permission_suggestions = [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'localSettings' }];
    const id = registered(registry.register(codexInput({ permission_suggestions })));
    const a = snapAgent(office, MAIN)!;
    expect(a).toMatchObject({ status: 'waiting', waitingFor: 'approve a command' });
    expect(a.permission).toMatchObject({ id, provider: 'codex', tool: 'Bash', title: 'Bash(npm test)', expiresAt: 1_025_000 });
    expect(a.permission!.suggestions).toBeUndefined();
    expect(registry.detail(id)).toMatchObject({ input: 'npm test', inputKind: 'command' });
    // The Claude Code agent is not touched.
    expect(snapAgent(office, CLAUDE)!.permission).toBeUndefined();
  });

  it('matches by the thread: agent_id of a known subagent goes to it; unknown goes to the main agent with the type', () => {
    const { office, registry } = setup();
    registered(registry.register(codexInput({ agent_id: CHILD, agent_type: 'worker' })));
    expect(snapAgent(office, SUB)!.permission).toMatchObject({ provider: 'codex' });
    expect(snapAgent(office, SUB)!.permission!.subagent).toBeUndefined();
    registered(registry.register(codexInput({ agent_id: '0199b0c0-9999-7abc-8def-0123456789ab', agent_type: 'explorer' })));
    expect(snapAgent(office, MAIN)!.permission).toMatchObject({ subagent: 'explorer' });
  });

  it('the account only breaks the tie (by the CODEX_HOME folder); unknown thread or Claude Code agent: unknown-session', () => {
    const { office, registry } = setup();
    office.addMain({ id: `.codex~2:${THREAD}`, provider: 'codex', account: '.codex~2', sessionId: THREAD, cwd: '/p/api', role: 'Main agent', startedAt: 0, status: 'working' });
    registered(registry.register(codexInput({ account: '.codex-two', codexHome: '/u/.codex-two' })));
    expect(snapAgent(office, `.codex~2:${THREAD}`)!.permission).toBeDefined();
    expect(snapAgent(office, MAIN)!.permission).toBeUndefined();
    // Account that nobody has: the thread is what counts.
    registered(registry.register(codexInput({ account: '.codex-x', codexHome: '/other' })));
    expect(snapAgent(office, MAIN)!.permission).toBeDefined();
    expect(registry.register(codexInput({ session_id: 'sess-1' }))).toEqual({ skip: 'unknown-session' });
    // Claude Code request (no provider) with the Codex thread: does not find the Codex agent.
    expect(registry.register({ session_id: THREAD, tool_name: 'Bash', tool_input: { command: 'ls' } })).toEqual({ skip: 'unknown-session' });
  });

  it('decisions: allow and deny with a reason count; interrupting and "always allow" = unsupported; answer = invalid-answer; terminal releases', async () => {
    const { registry } = setup();
    const id = registered(registry.register(codexInput()));
    expect(registry.decide(id, { behavior: 'deny', message: 'no', interrupt: true })).toBe('unsupported');
    expect(registry.decide(id, { behavior: 'allow', suggestion: 0 })).toBe('unsupported');
    expect(registry.decide(id, { behavior: 'answer', answers: [{ question: 0, options: [0] }] })).toBe('invalid-answer');
    const w = registry.wait(id, 10_000)!;
    expect(registry.decide(id, { behavior: 'deny', message: 'use pnpm' })).toBe('ok');
    expect(await w.result).toEqual({ status: 'decided', behavior: 'deny', message: 'use pnpm' } satisfies WaitResult);

    const id2 = registered(registry.register(codexInput()));
    const w2 = registry.wait(id2, 10_000)!;
    expect(registry.decide(id2, { behavior: 'terminal' })).toBe('ok');
    expect(await w2.result).toEqual({ status: 'released', reason: 'terminal' });
  });

  it('AskUserQuestion coming from Codex is not a question: it is approved like the other requests', () => {
    const { registry } = setup();
    const id = registered(registry.register(codexInput({ tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which?', options: [{ label: 'A' }] }] } })));
    expect(registry.detail(id)!.questions).toBeUndefined();
    expect(registry.decide(id, { behavior: 'allow' })).toBe('ok');
  });

  it('without the lookup of the answer in the terminal: the transcript is never read and the main agent that stops waiting does not release the request', () => {
    const { office, registry, clock, scans } = setup();
    const id = registered(registry.register(codexInput()));
    const w = registry.wait(id, 25_000)!;
    office.setStatus(MAIN, 'waiting', 'approve a command');
    for (let i = 0; i < 20; i++) {
      clock.advance(500);
      if (i === 5) office.setStatus(MAIN, 'working');
      registry.tick();
    }
    expect(scans).toEqual([]);
    expect(registry.size).toBe(1);
    w.cancel();
  });
});

describe('codexToolView: Codex tool names', () => {
  it('Bash: title and summary; network access with its own title', () => {
    expect(codexToolView('Bash', { command: 'npm test' }, '/p')).toMatchObject({ title: 'Bash(npm test)', input: 'npm test', inputKind: 'command' });
    const net = codexToolView('Bash', { command: 'curl https://api.example.dev', description: 'network-access api.example.dev:443' });
    expect(net).toMatchObject({ title: 'Network(api.example.dev:443)', text: 'Access the network: api.example.dev:443', icon: '🌐', input: 'curl https://api.example.dev' });
  });

  it('apply_patch: files of the patch in the title and the patch as a diff', () => {
    const patch = ['*** Begin Patch', '*** Update File: /p/src/app.ts', '@@', '-before', '+after', '*** Add File: /p/src/new.ts', '+export {};', '*** End Patch'].join('\n');
    expect(patchFiles(patch)).toEqual([
      { op: 'Update', path: '/p/src/app.ts' },
      { op: 'Add', path: '/p/src/new.ts' },
    ]);
    const v = codexToolView('apply_patch', { command: patch }, '/p');
    expect(v).toMatchObject({ title: 'apply_patch(src/app.ts +1)', text: 'Editing 2 files', inputKind: 'diff' });
    expect(v.input).toContain('-before\n+after');
    expect(codexToolView('apply_patch', { command: '*** Begin Patch\n*** Add File: new.md\n+hi\n*** End Patch' })).toMatchObject({ title: 'apply_patch(new.md)', text: 'Creating new.md', icon: '📝' });
    expect(codexToolView('apply_patch', { command: '*** Begin Patch\n*** Delete File: old.md\n*** End Patch' })).toMatchObject({ text: 'Deleting old.md', icon: '🗑️' });
  });

  it('request_permissions, mcp__ and write_stdin (session_id there is for a process; the text only in the detail, masked)', () => {
    expect(codexToolView('request_permissions', { reason: 'I need to write outside the project', permissions: { fileSystem: { write: ['/tmp/x'] } } })).toMatchObject({
      title: 'request_permissions(I need to write outside the project)',
      text: 'Asking for more permissions',
      icon: '🔐',
      inputKind: 'json',
    });
    expect(codexToolView('mcp__github__create_issue', { title: 'Bug' }).title).toBe('github - create_issue (MCP)');
    const stdin = codexToolView('write_stdin', { session_id: 42, chars: 'y\n', parent_call_id: 'c1' });
    expect(stdin).toMatchObject({ title: 'write_stdin(2 characters)', text: 'Typing into a terminal process', input: 'y\\n', inputKind: 'text' });
    expect(JSON.stringify(stdin)).not.toContain('42');
    const secret = codexToolView('write_stdin', { session_id: 7, chars: 'Authorization: Bearer abcdef1234567890abcdef\n' });
    expect(secret.title).not.toContain('abcdef');
    expect(secret.input).not.toContain('abcdef1234567890abcdef');
  });

  it('masks before cutting: a token across the old cut does not show up split in a network or patch card', () => {
    const tok = `ghp_${'A'.repeat(36)}`;
    const net = codexToolView('Bash', { command: 'curl https://api.example.dev', description: `network-access x${' '.repeat(340)}${tok}` });
    expect(net.text).toBe('Access the network: x gh*_***');
    expect(JSON.stringify(net)).not.toContain('ghp_A');
    const patch = ['*** Begin Patch', `*** Update File: /p/src/${' '.repeat(355)}${tok}.ts`, '@@', '-a', '+b', '*** End Patch'].join('\n');
    const v = codexToolView('apply_patch', { command: patch }, '/p');
    expect(v.text).toBe('Editing gh*_***.ts');
    expect(JSON.stringify(v)).not.toContain('ghp_A');
    // The command heuristic reads only the first 8000 characters.
    expect(JSON.stringify(codexToolView('Bash', { command: `${' '.repeat(7980)}grep ${tok}` }))).not.toContain('ghp_A');
  });

  it('write_stdin: the keys are masked before their quotes and line breaks are made visible', () => {
    const tok = `ghp_${'A'.repeat(36)}`;
    const quoted = codexToolView('write_stdin', { session_id: 7, chars: 'password: "hunter2hunter2"\n' });
    expect(quoted.input).toContain('***');
    expect(quoted.input).toMatch(/\\n$/);
    const lines = codexToolView('write_stdin', { session_id: 7, chars: `export A=1\n${tok}\n` });
    expect(lines.input).toBe('export A=1\\ngh*_***\\n');
    // A token across the old 2000-character cut.
    const long = codexToolView('write_stdin', { session_id: 7, chars: `${'y '.repeat(990)}${tok}` });
    expect(long.input).not.toContain('ghp_A');
    for (const v of [quoted, lines, long]) expect(JSON.stringify(v)).not.toMatch(/hunter2|ghp_A/);
  });
});

describe('patchFiles (approval card): the scan limit', () => {
  it('a file line cut through by the 200,000-character limit is dropped', () => {
    const head = ['*** Begin Patch', '*** Update File: /p/src/app.ts', '@@', `+${'x'.repeat(199_900)}`].join('\n');
    const cut = `${head}\n*** Add File: /p/src/${'n'.repeat(200)}.ts\n+y\n*** End Patch`;
    expect(patchFiles(cut)).toEqual([{ op: 'Update', path: '/p/src/app.ts' }]);
  });
});
