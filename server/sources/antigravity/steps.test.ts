import { describe, expect, it } from 'vitest';
import { pb, pbTime, stepRow, T, trajectoryBlob } from '../../test/antigravity-fixtures';
import { conversationState, decodeStep, decodeTrajectory, describeAntigravityPrompt, describeAntigravityTool, fileUriPath, maskedPrompt, readMessage } from './steps';

const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);

describe('protobuf walker', () => {
  it('reads varints and length-delimited fields, skipping fixed ones', () => {
    const msg = Uint8Array.from([...pb([1, 300], [2, 'hi']), 0x1d, 1, 2, 3, 4, 0x21, 1, 2, 3, 4, 5, 6, 7, 8, ...pb([5, 7])]);
    const f = readMessage(msg)!;
    expect(f.map((x) => x.no)).toEqual([1, 2, 5]);
    expect(f[0].int).toBe(300);
    expect(new TextDecoder().decode(f[1].bytes)).toBe('hi');
  });

  it('an unknown wire type, a length past the end or a cut varint = not a message', () => {
    expect(readMessage(Uint8Array.from([0x0b]))).toBeUndefined(); // wire type 3 (group)
    expect(readMessage(Uint8Array.from([0x12, 0x05, 0x61]))).toBeUndefined();
    expect(readMessage(Uint8Array.from([0x08, 0x80]))).toBeUndefined();
    expect(readMessage(Uint8Array.from([0x00, 0x01]))).toBeUndefined(); // field 0
    expect(readMessage(new Uint8Array())).toEqual([]);
    expect(readMessage(undefined)).toBeUndefined();
  });
});

describe('steps', () => {
  it('a tool call: name, JSON arguments, created time and the latest status change', () => {
    const s = decodeStep(stepRow({ idx: 3, type: T.tool, at: T0, tool: { name: 'run_command', args: { CommandLine: 'npm test', WaitMsBeforeAsync: 500 } } }))!;
    expect(s).toMatchObject({ idx: 3, type: T.tool, status: 3, finished: true, at: T0, changedAt: T0 + 100 });
    expect(s.tool).toEqual({ name: 'run_command', args: { CommandLine: 'npm test', WaitMsBeforeAsync: 500 } });
  });

  it('the tool call also comes from the copy of the metadata in the payload', () => {
    const row = stepRow({ idx: 1, type: T.tool, at: T0, tool: { name: 'read_file', args: { Path: '/p/a.ts' } } });
    const s = decodeStep({ ...row, metadata: null })!;
    expect(s.tool?.name).toBe('read_file');
    expect(s.at).toBe(T0);
  });

  it('a prompt: its text from the payload; statuses 6 and 7 count as finished, others as in progress', () => {
    expect(decodeStep(stepRow({ idx: 0, type: T.prompt, at: T0, prompt: 'Review the plan' }))?.prompt).toBe('Review the plan');
    expect(decodeStep(stepRow({ idx: 1, type: T.reply, at: T0, status: 7 }))?.finished).toBe(true);
    expect(decodeStep(stepRow({ idx: 1, type: T.reply, at: T0, status: 6 }))?.finished).toBe(true);
    expect(decodeStep(stepRow({ idx: 1, type: T.reply, at: T0, status: 8 }))?.finished).toBe(false);
  });

  it('broken metadata or arguments that are not JSON never throw', () => {
    expect(decodeStep({ ...stepRow({ idx: 2, type: T.tool, at: T0 }), metadata: Uint8Array.from([0x12, 0x50]) })).toBeUndefined();
    expect(decodeStep(stepRow({ idx: 2, type: T.tool, at: T0, tool: { name: 'run_command', args: 'not json' } }))?.tool).toEqual({ name: 'run_command', args: {} });
    expect(decodeStep({ idx: Number.NaN, step_type: 14, status: 3 })).toBeUndefined();
  });
});

describe('trajectory metadata', () => {
  it('the working folder from the file:// URI (spaces and accents decoded) and the created time', () => {
    expect(decodeTrajectory(trajectoryBlob('/home/ana/my proj/ção', T0))).toEqual({ cwd: '/home/ana/my proj/ção', createdAt: T0 });
    expect(decodeTrajectory(pb([3, 'no uri here']))).toEqual({});
    expect(decodeTrajectory(Uint8Array.from([0xff]))).toEqual({});
    expect(fileUriPath('https://x/y')).toBeUndefined();
    expect(fileUriPath('file:///tmp')).toBe('/tmp');
  });
});

describe('conversation state', () => {
  const rows = [
    stepRow({ idx: 0, type: T.prompt, at: T0, prompt: 'Review the plan in docs/plan.md' }),
    stepRow({ idx: 1, type: T.reply, at: T0 + 1_000 }),
    stepRow({ idx: 2, type: T.tool, at: T0 + 2_000, tool: { name: 'read_file', args: { Path: '/p/docs/plan.md' } } }),
    stepRow({ idx: 3, type: 101, at: T0 + 2_500 }),
    stepRow({ idx: 4, type: T.tool, at: T0 + 3_000, tool: { name: 'run_command', args: { CommandLine: 'git diff --stat' } } }),
    stepRow({ idx: 5, type: T.reply, at: T0 + 4_000 }),
  ];

  it('title = first prompt; room from the trajectory; one activity per known step; unknown types skipped', () => {
    const st = conversationState(rows, { cwd: '/p', createdAt: T0 - 500 }, 'acc:c1');
    expect(st.title).toBe('Review the plan in docs/plan.md');
    expect(st.cwd).toBe('/p');
    expect(st.startedAt).toBe(T0 - 500);
    expect(st.lastAt).toBe(T0 + 4_100);
    expect(st.lastIdx).toBe(5);
    expect(st.stats).toEqual({ toolCalls: 2, tokensIn: 0, tokensOut: 0, subagents: 0 });
    expect(st.activities.map((a) => [a.idx, a.activity.kind, a.activity.tool])).toEqual([
      [0, 'prompt', undefined],
      [1, 'respond', undefined],
      [2, 'read', 'Read'],
      [4, 'git', 'Bash'],
      [5, 'respond', undefined],
    ]);
    expect(st.activities[0].activity).toMatchObject({ id: 'acc:c1#step:0', text: 'Received “Review the plan in docs/plan.md”' });
    expect(st.activities[2].activity.text).toBe('Reading plan.md');
    expect(st.turnOver).toBe(true);
    expect(st.busy).toBe(false);
  });

  it('a tool call (or an unfinished step) last = the turn is not over', () => {
    const st = conversationState(rows.slice(0, 5), {}, 'k');
    expect(st.turnOver).toBe(false);
    const busy = conversationState([...rows.slice(0, 5), stepRow({ idx: 5, type: T.reply, at: T0 + 4_000, status: 8 })], {}, 'k');
    expect(busy.busy).toBe(true);
    expect(busy.turnOver).toBe(false);
  });

  it('broken rows are skipped; no steps = no title, no activity', () => {
    const st = conversationState([{ ...rows[0], metadata: Uint8Array.from([0x0b]) }, rows[2]], {}, 'k');
    expect(st.title).toBeUndefined();
    expect(st.activities).toHaveLength(1);
    expect(conversationState([], {}, 'k')).toMatchObject({ lastIdx: -1, turnOver: false, activities: [] });
  });

  it('secrets in a prompt are masked in the title', () => {
    // Built by concatenation so that secret scanners don't flag a made-up token.
    const token = 'gh' + 'p_' + 'abcdefghijklmnopqrstuvwxyz0123456789';
    const st = conversationState([stepRow({ idx: 0, type: T.prompt, at: T0, prompt: `use token ${token} now` })], {}, 'k');
    expect(st.title).not.toContain(token);
  });

  it('a secret across the 1000-character cut leaks no prefix (masked before cutting)', () => {
    const token = 'gh' + 'p_' + 'abcdefghijklmnopqrstuvwxyz0123456789';
    // Whitespace collapses before the cut, so the token is what reaches the title.
    for (const pad of [980, 990, 995]) {
      const prompt = `${' '.repeat(pad)}${token} tail`;
      const st = conversationState([stepRow({ idx: 0, type: T.prompt, at: T0, prompt })], {}, 'k');
      expect(st.title).not.toMatch(/gh[p]_[a-z]/);
      const act = st.activities[0].activity;
      expect(`${act.text} ${act.detail ?? ''}`).not.toMatch(/gh[p]_[a-z]/);
    }
    const desc = describeAntigravityPrompt(`${' '.repeat(990)}${token}`);
    expect(`${desc.text} ${desc.detail ?? ''}`).not.toMatch(/gh[p]_[a-z]/);
  });

  it('the prompt is masked with its lines kept, then read as one line', () => {
    const token = 'gh' + 'p_' + 'abcdefghijklmnopqrstuvwxyz0123456789';
    // A header value ends at its line: the next line is not swallowed by the mask.
    expect(maskedPrompt('Authorization: Bearer abcdef123456\nthen run the tests')).toBe('Authorization: *** then run the tests');
    expect(maskedPrompt(`  first line\n\n  key ${token}\n`)).toBe('first line key gh*_***');
    const st = conversationState([stepRow({ idx: 0, type: T.prompt, at: T0, prompt: 'Authorization: Bearer abcdef123456\nthen run the tests' })], {}, 'k');
    expect(st.title).toBe('Authorization: *** then run the tests');
    expect(JSON.stringify(st.activities)).not.toContain('abcdef');
  });
});

describe('tools', () => {
  it('known Antigravity tools map to the office activities; others keep their name', () => {
    expect(describeAntigravityTool('run_command', { CommandLine: 'npm test' })).toMatchObject({ tool: 'Bash', desc: { kind: 'test' } });
    expect(describeAntigravityTool('write_file', { Path: '/p/a.md', Content: 'x' })).toMatchObject({ tool: 'Write', desc: { text: 'Writing a.md' } });
    expect(describeAntigravityTool('replace_file_content', { TargetFile: '/p/b.ts' })).toMatchObject({ tool: 'Edit', desc: { text: 'Editing b.ts' } });
    expect(describeAntigravityTool('search_web', { query: 'sqlite wal' })).toMatchObject({ tool: 'WebSearch', desc: { kind: 'web' } });
    expect(describeAntigravityTool('list_dir', { DirectoryPath: '/p/src' })).toMatchObject({ tool: 'LS', desc: { kind: 'read' } });
    expect(describeAntigravityTool('mystery_tool', { a: 1 })).toMatchObject({ tool: 'mystery_tool', desc: { text: 'Using mystery_tool' } });
  });
});

describe('fixtures', () => {
  it('pbTime round-trips through the walker', () => {
    const f = readMessage(pbTime(T0 + 250))!;
    expect(f[0].int! * 1000 + Math.floor(f[1].int! / 1e6)).toBe(T0 + 250);
  });
});
