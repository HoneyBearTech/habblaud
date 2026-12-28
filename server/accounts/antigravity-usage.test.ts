// Antigravity usage on the server: the helper's file (antigravity-usage.json) → AccountUsage with model groups, the
// rollover and outdated rules, and which Antigravity account gets the numbers (AntigravitySource with a usage folder).
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setQuiet } from '../log';
import { NameStore } from '../model/names';
import { Office } from '../model/office';
import { AntigravitySource, USAGE_READ_MS } from '../sources/antigravity/source';
import { tempDir } from '../test/fixtures';
import { ANTIGRAVITY_USAGE_FILE, AntigravityUsageReader, parseAntigravityUsage } from './antigravity-usage';
import { AccountsService } from './service';
import { StatuslineUsageReader } from './statusline';
import { rollover, STALE_AFTER_MS, UsageStore } from './usage';

setQuiet(true);

const NOW = Date.UTC(2026, 11, 2, 21, 0, 0);
const IN_1H = new Date(NOW + 3_600_000).toISOString();
const IN_5D = new Date(NOW + 5 * 86_400_000).toISOString();
const UNUSED = '1970-01-01T00:00:00.000Z';

function file(over: { fetchedAt?: unknown; groups?: unknown } = {}): string {
  return JSON.stringify({
    fetchedAt: 'fetchedAt' in over ? over.fetchedAt : NOW - 60_000,
    groups: over.groups ?? [
      {
        name: 'Main Models',
        limits: [
          { id: 'main-weekly', window: 'weekly', remaining_fraction: 0.96, reset_time: IN_5D },
          { id: 'main-5h', window: '5h', remaining_fraction: 0.885, reset_time: IN_1H },
        ],
      },
      {
        name: 'Other Models',
        limits: [
          { id: 'other-weekly', window: 'weekly', remaining_fraction: 1, reset_time: UNUSED },
          { id: 'other-5h', window: '5h', remaining_fraction: 1, reset_time: UNUSED },
        ],
      },
    ],
  });
}

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

describe('antigravity-usage.json', () => {
  it('used = 100% minus the fraction left, per group; an unused limit (1970) is 0% with no reset time', () => {
    const u = parseAntigravityUsage(file(), NOW)!;
    expect(u.source).toBe('antigravity');
    expect(u.fetchedAt).toBe(NOW - 60_000);
    expect(u.fiveHour).toBeUndefined();
    expect(u.groups).toHaveLength(2);
    expect(u.groups![0].name).toBe('Main Models');
    expect(u.groups![0].fiveHour!.utilization).toBeCloseTo(11.5, 5);
    expect(u.groups![0].fiveHour!.resetsAt).toBe(NOW + 3_600_000);
    expect(u.groups![0].sevenDay!.utilization).toBeCloseTo(4, 5);
    expect(u.groups![1]).toEqual({ name: 'Other Models', fiveHour: { utilization: 0 }, sevenDay: { utilization: 0 } });
  });

  it('no usable reset time but some use: the percent comes from the fraction left, with no reset time', () => {
    const u = parseAntigravityUsage(
      file({
        groups: [
          {
            name: 'Main Models',
            limits: [
              { id: 'main-5h', window: '5h', remaining_fraction: 0.75, reset_time: UNUSED },
              { id: 'main-weekly', window: 'weekly', remaining_fraction: 0.4, reset_time: 'soon' },
            ],
          },
        ],
      }),
      NOW,
    )!;
    expect(u.groups![0].fiveHour).toEqual({ utilization: 25 });
    expect(u.groups![0].sevenDay!.utilization).toBeCloseTo(60, 5);
    expect(u.groups![0].sevenDay!.resetsAt).toBeUndefined();
  });

  it('a limit with no reset_time at all keeps its percent, with no resetsAt; the other groups are not affected', () => {
    const u = parseAntigravityUsage(
      file({
        groups: [
          { name: 'Main Models', limits: [{ id: 'main-5h', window: '5h', remaining_fraction: 0.5, reset_time: IN_1H }] },
          {
            name: 'Other Models',
            limits: [
              { id: 'other-weekly', window: 'weekly', remaining_fraction: 1 },
              { id: 'other-5h', window: '5h', remaining_fraction: 0.75 },
            ],
          },
        ],
      }),
      NOW,
    )!;
    expect(u.groups).toStrictEqual([
      { name: 'Main Models', fiveHour: { utilization: 50, resetsAt: NOW + 3_600_000 } },
      { name: 'Other Models', sevenDay: { utilization: 0 }, fiveHour: { utilization: 25 } },
    ]);
  });

  it('fetchedAt in the future is capped at now; no fetchedAt falls back to the file date', () => {
    expect(parseAntigravityUsage(file({ fetchedAt: NOW + 3_600_000 }), NOW)!.fetchedAt).toBe(NOW);
    expect(parseAntigravityUsage(file({ fetchedAt: undefined }), NOW, NOW - 5_000)!.fetchedAt).toBe(NOW - 5_000);
  });

  it('broken files and files with no usable limit give nothing; odd entries are skipped', () => {
    expect(parseAntigravityUsage('{nope', NOW)).toBeUndefined();
    expect(parseAntigravityUsage('[]', NOW)).toBeUndefined();
    expect(parseAntigravityUsage(file({ groups: [] }), NOW)).toBeUndefined();
    expect(parseAntigravityUsage(file({ groups: [{ name: 'Main Models', limits: [{ window: 'monthly', remaining_fraction: 0.5, reset_time: IN_1H }] }] }), NOW)).toBeUndefined();
    const u = parseAntigravityUsage(
      file({
        groups: [
          null,
          { name: '', limits: [] },
          { name: 'Main Models', limits: [{ window: '5h', remaining_fraction: 'x', reset_time: IN_1H }, { window: '5h', remaining_fraction: 0.5, reset_time: IN_1H }, 7] },
        ],
      }),
      NOW,
    )!;
    expect(u.groups).toEqual([{ name: 'Main Models', fiveHour: { utilization: 50, resetsAt: NOW + 3_600_000 } }]);
  });

  it('reader: re-reads only on change, ignores files too big or broken, says when the file is gone', () => {
    const t = tempDir('habblaud-agy-usage-');
    cleanups.push(t.cleanup);
    const reader = new AntigravityUsageReader(t.dir);
    const path = join(t.dir, ANTIGRAVITY_USAGE_FILE);
    expect(reader.read(NOW)).toEqual({ state: 'missing' });
    writeFileSync(path, file());
    const first = reader.read(NOW);
    expect(first.state).toBe('ok');
    const again = reader.read(NOW);
    expect(again.state === 'ok' && first.state === 'ok' && again.usage === first.usage).toBe(true); // from the cache
    writeFileSync(path, '{broken');
    expect(reader.read(NOW)).toEqual({ state: 'bad' });
    writeFileSync(path, `${file()}${' '.repeat(70 * 1024)}`);
    expect(reader.read(NOW)).toEqual({ state: 'bad' });
    rmSync(path);
    expect(reader.read(NOW)).toEqual({ state: 'missing' });
  });

  it('the statusline reader skips the file (it is not one of its accounts)', () => {
    const t = tempDir('habblaud-agy-usage-');
    cleanups.push(t.cleanup);
    writeFileSync(join(t.dir, ANTIGRAVITY_USAGE_FILE), file());
    expect(new StatuslineUsageReader(t.dir).read(NOW)).toEqual([]);
  });

  it('a limit whose reset has passed is dropped until the next reading (shows "—"); the group stays', () => {
    const u = parseAntigravityUsage(file(), NOW)!;
    const later = rollover(u, NOW + 2 * 3_600_000);
    expect(later.groups![0].fiveHour).toBeUndefined();
    expect(later.groups![0].sevenDay).toBeDefined();
    // Unused limits have no reset time: they stay at 0%.
    expect(later.groups![1]).toEqual({ name: 'Other Models', fiveHour: { utilization: 0 }, sevenDay: { utilization: 0 } });
    expect(u.groups![0].fiveHour).toBeDefined(); // the stored numbers are not changed
  });

  it('numbers older than 30 minutes are outdated, like the other bars', () => {
    const store = new UsageStore();
    store.set('antigravity-cli', parseAntigravityUsage(file({ fetchedAt: NOW }), NOW)!);
    expect(store.view('antigravity-cli', NOW + 60_000).status).toBe('ok');
    expect(store.view('antigravity-cli', NOW + STALE_AFTER_MS + 1).status).toBe('stale');
  });
});

describe('Antigravity source: which account gets the usage', () => {
  function setup(names: string[], opts: { usageDir?: boolean } = {}) {
    const t = tempDir('habblaud-agy-usage-src-');
    cleanups.push(t.cleanup);
    const home = join(t.dir, 'home');
    const dirs = names.map((n) => {
      const d = n === 'standard' ? join(home, '.gemini', 'antigravity-cli') : join(t.dir, n);
      mkdirSync(join(d, 'conversations'), { recursive: true });
      return d;
    });
    const usageDir = join(t.dir, 'usage');
    mkdirSync(usageDir);
    let clock = NOW;
    const now = () => clock;
    const late: { office?: Office } = {};
    const accounts = new AccountsService({ dirs: [], home, env: {}, now, onChange: () => late.office?.markDirty() });
    const office = new Office({ names: new NameStore(null), version: 'test', startedAt: clock, accounts: (s) => accounts.list(s), sources: () => [], accountName: () => undefined, now });
    late.office = office;
    // No node:sqlite needed for the usage part.
    const source = new AntigravitySource({ accounts, office, dirs, env: {}, home, now, watch: false, sqlite: null, ...(opts.usageDir === false ? {} : { usageDir }) });
    cleanups.unshift(() => source.stop());
    return {
      accounts,
      source,
      usageFile: join(usageDir, ANTIGRAVITY_USAGE_FILE),
      ids: () => accounts.entriesOf('antigravity').map((e) => e.id),
      advance(ms: number) {
        clock += ms;
      },
    };
  }

  it('the only account gets the numbers; they are cleared when the file disappears', () => {
    const ctx = setup(['elsewhere']);
    writeFileSync(ctx.usageFile, file({ fetchedAt: NOW }));
    ctx.source.boot();
    const id = ctx.ids()[0];
    expect(ctx.source.usageAccountId()).toBe(id);
    const info = ctx.accounts.list(new Map()).find((a) => a.id === id)!;
    expect(info.usageStatus).toBe('ok');
    expect(info.usage?.groups?.map((g) => g.name)).toEqual(['Main Models', 'Other Models']);
    rmSync(ctx.usageFile);
    ctx.advance(USAGE_READ_MS - 1);
    ctx.source.poll();
    expect(ctx.accounts.usageView(id).status).toBe('ok'); // not re-read yet
    ctx.advance(1);
    ctx.source.poll();
    expect(ctx.accounts.usageView(id).status).toBe('disabled');
  });

  it('several accounts: the one in the standard folder; none there = no account gets them', () => {
    const two = setup(['other', 'standard']);
    writeFileSync(two.usageFile, file({ fetchedAt: NOW }));
    two.source.boot();
    expect(two.source.usageAccountId()).toBe('antigravity-cli');
    expect(two.accounts.usageView('antigravity-cli').status).toBe('ok');
    expect(two.accounts.usageView('other').status).toBe('disabled');

    const none = setup(['one', 'two']);
    writeFileSync(none.usageFile, file({ fetchedAt: NOW }));
    none.source.boot();
    expect(none.source.usageAccountId()).toBeUndefined();
    expect(none.ids().map((id) => none.accounts.usageView(id).status)).toEqual(['disabled', 'disabled']);
  });

  it('no usage folder given: no usage; no Antigravity account: nothing to give it to', () => {
    const off = setup(['standard'], { usageDir: false });
    writeFileSync(off.usageFile, file({ fetchedAt: NOW }));
    off.source.boot();
    expect(off.source.usageAccountId()).toBeUndefined();
    const empty = setup([]);
    writeFileSync(empty.usageFile, file({ fetchedAt: NOW }));
    empty.source.boot();
    expect(empty.source.usageAccountId()).toBeUndefined();
    expect(empty.accounts.list(new Map())).toEqual([]);
  });

  it('a broken file keeps the last numbers, which then turn outdated', () => {
    const ctx = setup(['standard']);
    writeFileSync(ctx.usageFile, file({ fetchedAt: NOW }));
    ctx.source.boot();
    writeFileSync(ctx.usageFile, '{half');
    ctx.advance(STALE_AFTER_MS + USAGE_READ_MS);
    ctx.source.poll();
    expect(ctx.accounts.usageView('antigravity-cli').status).toBe('stale');
  });
});
