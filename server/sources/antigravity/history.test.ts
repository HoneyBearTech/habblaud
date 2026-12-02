import { afterEach, describe, expect, it } from 'vitest';
import { antigravityHome, conversationId, HAS_SQLITE, sqlite, T } from '../../test/antigravity-fixtures';
import { tempDir } from '../../test/fixtures';
import { CopyReader } from './files';
import { AntigravityHistory } from './history';

const C1 = conversationId(1);
const C2 = conversationId(2);
const C3 = conversationId(3);
const DAY = 24 * 3600_000;

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

function setup(open: Record<string, string> = {}) {
  const h = antigravityHome();
  cleanups.push(h.cleanup);
  const tmp = tempDir('habblaud-agy-hist-');
  cleanups.push(tmp.cleanup);
  const reader = new CopyReader(sqlite, tmp.dir);
  cleanups.unshift(() => reader.close());
  const now = Date.now();
  const history = new AntigravityHistory({
    accounts: () => [{ id: 'antigravity-cli', dir: h.dir }],
    reader,
    openAgentOf: (_acc, sid) => open[sid],
    now: () => now,
  });
  return { h, history, now, reader };
}

describe.skipIf(!HAS_SQLITE)('Antigravity history', () => {
  it('lists the conversations of the last 7 days with title, folder and times, newest first', async () => {
    const ctx = setup({ [C2]: `antigravity-cli:${C2}` });
    const t = ctx.now;
    ctx.h.conversation(C1, { cwd: '/p/app', createdAt: t - 3 * DAY, steps: [{ idx: 0, type: T.prompt, at: t - 3 * DAY, prompt: 'Old review' }, { idx: 1, type: T.reply, at: t - 3 * DAY + 5_000 }] }, { mtime: t - 3 * DAY + 5_000 });
    ctx.h.conversation(C2, { cwd: '/p/site', createdAt: t - 60_000, steps: [{ idx: 0, type: T.prompt, at: t - 60_000, prompt: 'Still going' }] }, { mtime: t - 60_000 });
    ctx.h.conversation(C3, { cwd: '/p/x', createdAt: t - 9 * DAY, steps: [] }, { mtime: t - 9 * DAY });
    const list = await ctx.history.list();
    expect(list.map((s) => s.sessionId)).toEqual([C2, C1]);
    expect(list[1]).toMatchObject({ account: 'antigravity-cli', provider: 'antigravity', project: '/p/app', title: 'Old review', firstAt: t - 3 * DAY, lastAt: t - 3 * DAY + 5_100, open: false });
    expect(list[0]).toMatchObject({ open: true, agentId: `antigravity-cli:${C2}`, title: 'Still going' });
    expect(list[0].size).toBeGreaterThan(0);
    // Cached: a second listing does not copy again.
    let reads = 0;
    const read = ctx.reader.read.bind(ctx.reader);
    ctx.reader.read = (...args) => {
      reads++;
      return read(...args);
    };
    await ctx.history.list();
    expect(reads).toBe(0);
  });

  it('a conversation with no steps and no folder is still listed by its file time', async () => {
    const ctx = setup();
    ctx.h.conversation(C1, { createdAt: ctx.now, steps: [] }, { mtime: ctx.now - 1_000 });
    const [s] = await ctx.history.list();
    expect(s).toMatchObject({ sessionId: C1, projectDir: 'conversations', lastAt: ctx.now - 1_000 });
    expect(s.title).toBeUndefined();
  });

  it('opening one: no playback (404 with the reason); bad id 400; unknown account 404', () => {
    const ctx = setup();
    expect(ctx.history.hasAccount('antigravity-cli')).toBe(true);
    expect(ctx.history.resolve('antigravity-cli', C1)).toEqual({ status: 404, error: 'the conversation view is not available for Antigravity' });
    expect(ctx.history.resolve('antigravity-cli', '../x')).toMatchObject({ status: 400 });
    expect(ctx.history.resolve('other', C1)).toMatchObject({ status: 404, error: 'unknown account' });
  });
});
