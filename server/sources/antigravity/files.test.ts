import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { antigravityHome, conversationId, HAS_SQLITE, sqlite, T } from '../../test/antigravity-fixtures';
import { tempDir } from '../../test/fixtures';
import { log } from '../../log';
import { conversationFiles, conversationsDir, conversationSig, CopyReader, isAntigravityHome, listConversationIds, loadSqlite, removeStaleCopies } from './files';
import { conversationState, decodeTrajectory } from './steps';

const C1 = conversationId(1);
const T0 = Date.now() - 60_000;
let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

function home() {
  const h = antigravityHome();
  cleanups.push(h.cleanup);
  return h;
}

function tmp(): string {
  const t = tempDir('habblaud-agy-tmp-');
  cleanups.push(t.cleanup);
  return t.dir;
}

/** Every file of a folder with its size, mode, mtime and a hash of its bytes. */
function fingerprint(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) {
    const st = statSync(join(dir, name));
    out[name] = `${st.size}:${st.mode}:${st.mtimeMs}:${createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')}`;
  }
  return out;
}

const SPEC = { cwd: '/home/user/project', createdAt: T0, steps: [{ idx: 0, type: T.prompt, at: T0, prompt: 'Hello' }] };

describe.skipIf(!HAS_SQLITE)('Antigravity folder', () => {
  it('is one only with conversations/; ids are <uuid>.db files', () => {
    const h = home();
    expect(isAntigravityHome(h.dir)).toBe(true);
    expect(isAntigravityHome(h.home)).toBe(false);
    h.conversation(C1, SPEC);
    writeFileSync(join(h.conversations, 'notes.db'), 'x');
    writeFileSync(join(h.conversations, `${conversationId(2)}.txt`), 'x');
    expect(listConversationIds(h.dir)).toEqual([C1]);
    expect(listConversationIds(join(h.home, 'missing'))).toEqual([]);
  });

  it('a link out of the folder is refused; an invalid id is refused', () => {
    const h = home();
    const outside = tmp();
    writeFileSync(join(outside, 'x.db'), 'x');
    symlinkSync(join(outside, 'x.db'), join(h.conversations, `${C1}.db`));
    expect(conversationFiles(h.dir, C1)).toBeUndefined();
    expect(conversationFiles(h.dir, '../x')).toBeUndefined();
    expect(conversationSig(h.dir, C1)).toBeUndefined();
  });

  it('a file linked to somewhere else in the Antigravity folder (sign-in, another name) is refused', () => {
    const h = home();
    writeFileSync(join(h.dir, 'settings.json'), '{}');
    mkdirSync(join(h.dir, 'other'));
    h.conversation(conversationId(9), SPEC);
    copyFileSync(h.pathOf(conversationId(9)), join(h.dir, 'other', `${C1}.db`));
    // Out of conversations/ but inside the Antigravity folder.
    symlinkSync(join(h.dir, 'settings.json'), join(h.conversations, `${C1}.db`));
    expect(conversationFiles(h.dir, C1)).toBeUndefined();
    rmSync(join(h.conversations, `${C1}.db`));
    symlinkSync(join(h.dir, 'other', `${C1}.db`), join(h.conversations, `${C1}.db`));
    expect(conversationFiles(h.dir, C1)).toBeUndefined();
    // Inside conversations/, but under another name.
    rmSync(join(h.conversations, `${C1}.db`));
    symlinkSync(h.pathOf(conversationId(9)), join(h.conversations, `${C1}.db`));
    expect(conversationFiles(h.dir, C1)).toBeUndefined();
    // The -wal goes through the same check: a link to the sign-in is dropped, the .db is still read.
    rmSync(join(h.conversations, `${C1}.db`));
    h.conversation(C1, SPEC);
    symlinkSync(join(h.dir, 'settings.json'), `${h.pathOf(C1)}-wal`);
    expect(conversationFiles(h.dir, C1)).toEqual({ db: realpathSync(h.pathOf(C1)) });
  });

  it('conversations/ that leads back to the Antigravity folder itself (or out of it) is refused', () => {
    const h = home();
    h.conversation(C1, SPEC);
    const real = join(h.dir, 'real-conversations');
    renameSync(h.conversations, real);
    // Inside the folder, but not conversations/ itself: allowed (a link that stays in the folder).
    symlinkSync(real, h.conversations);
    expect(conversationsDir(h.dir)).toBe(realpathSync(real));
    expect(listConversationIds(h.dir)).toEqual([C1]);
    expect(conversationFiles(h.dir, C1)).toBeDefined();
    // conversations -> . : the Antigravity folder itself.
    rmSync(h.conversations);
    renameSync(join(real, `${C1}.db`), join(h.dir, `${C1}.db`));
    symlinkSync('.', h.conversations);
    expect(conversationsDir(h.dir)).toBeUndefined();
    expect(listConversationIds(h.dir)).toEqual([]);
    expect(conversationFiles(h.dir, C1)).toBeUndefined();
    expect(conversationSig(h.dir, C1)).toBeUndefined();
    // conversations -> the parent folder.
    rmSync(h.conversations);
    symlinkSync('..', h.conversations);
    expect(conversationsDir(h.dir)).toBeUndefined();
    // conversations -> a folder outside.
    rmSync(h.conversations);
    const outside = tmp();
    renameSync(join(h.dir, `${C1}.db`), join(outside, `${C1}.db`));
    symlinkSync(outside, h.conversations);
    expect(conversationsDir(h.dir)).toBeUndefined();
    expect(listConversationIds(h.dir)).toEqual([]);
    expect(conversationFiles(h.dir, C1)).toBeUndefined();
    // A file named conversations: no folder.
    rmSync(h.conversations);
    writeFileSync(h.conversations, 'x');
    expect(conversationsDir(h.dir)).toBeUndefined();
  });

  it('node:sqlite is loaded at runtime', () => {
    expect(typeof loadSqlite()?.DatabaseSync).toBe('function');
  });
});

describe.skipIf(!HAS_SQLITE)('reading copies', () => {
  it('reads a conversation, including what is still only in its -wal, from a private copy', () => {
    const h = home();
    const db = h.conversation(C1, SPEC, { keepWal: true })!;
    h.addSteps(C1, [{ idx: 1, type: T.reply, at: T0 + 1_000 }], db);
    expect(existsSync(`${h.pathOf(C1)}-wal`)).toBe(true);
    const reader = new CopyReader(sqlite, tmp());
    const data = reader.read(h.dir, C1)!;
    expect(data.rows.map((r) => r.idx)).toEqual([0, 1]);
    expect(data.trajectory).toBeInstanceOf(Uint8Array);
    expect(data.sig.walSize).toBeGreaterThan(0);
    reader.close();
  });

  it('leaves the original folder exactly as it was (no -wal or -shm created, nothing changed)', () => {
    const h = home();
    h.conversation(C1, SPEC);
    const before = fingerprint(h.conversations);
    expect(Object.keys(before)).toEqual([`${C1}.db`]);
    const reader = new CopyReader(sqlite, tmp());
    expect(reader.read(h.dir, C1)?.rows).toHaveLength(1);
    expect(fingerprint(h.conversations)).toEqual(before);
    reader.close();
  });

  it('the copy is deleted right after reading; the private folder is 0700 and goes on close()', () => {
    const h = home();
    h.conversation(C1, SPEC);
    const reader = new CopyReader(sqlite, tmp());
    reader.read(h.dir, C1);
    const folder = reader.folder()!;
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(readdirSync(folder)).toEqual([]);
    reader.close();
    expect(existsSync(folder)).toBe(false);
  });

  it('a database that changes mid-copy is copied again; one that never settles gives nothing', () => {
    const h = home();
    h.conversation(C1, SPEC);
    let copies = 0;
    const once = new CopyReader(sqlite, tmp(), (from, to) => {
      copyFileSync(from, to);
      if (++copies === 1) h.addSteps(C1, [{ idx: 1, type: T.reply, at: T0 + 1_000 }]);
    });
    expect(once.read(h.dir, C1)?.rows.map((r) => r.idx)).toEqual([0, 1]);
    expect(copies).toBe(2);
    once.close();
    let n = 2;
    const never = new CopyReader(sqlite, tmp(), (from, to) => {
      copyFileSync(from, to);
      h.addSteps(C1, [{ idx: n, type: T.reply, at: T0 + n++ * 1_000 }]);
    });
    expect(never.read(h.dir, C1)).toBeUndefined();
    expect(readdirSync(never.folder()!)).toEqual([]);
    never.close();
  });

  it('a file that is not a database (or has no steps table) gives nothing, never an error', () => {
    const h = home();
    writeFileSync(h.pathOf(C1), 'not a database at all');
    const reader = new CopyReader(sqlite, tmp());
    expect(reader.read(h.dir, C1)).toBeUndefined();
    const C2 = conversationId(2);
    const db = new sqlite.DatabaseSync(h.pathOf(C2));
    db.exec('CREATE TABLE other (x)');
    db.close();
    expect(reader.read(h.dir, C2)).toBeUndefined();
    appendFileSync(h.pathOf(C1), 'more');
    expect(reader.read(h.dir, conversationId(3))).toBeUndefined();
    reader.close();
  });

  it('a conversation larger than the cap is not copied, with one warning; it is read again once it is small enough', () => {
    const h = home();
    h.conversation(C1, SPEC);
    let copies = 0;
    const warn = vi.spyOn(log, 'warnOnce').mockImplementation(() => undefined);
    try {
      const size = statSync(h.pathOf(C1)).size;
      const reader = new CopyReader(sqlite, tmp(), (from, to) => {
        copies++;
        copyFileSync(from, to);
      }, { maxBytes: size - 1 });
      expect(reader.read(h.dir, C1)).toBeUndefined();
      expect(reader.read(h.dir, C1)).toBeUndefined();
      expect(copies).toBe(0);
      // One warning per conversation (the second read stops at the remembered signature).
      expect(warn.mock.calls.filter(([key]) => key.startsWith('antigravity-too-big:'))).toHaveLength(1);
      expect(warn.mock.calls[0][1]).toContain(C1);
      reader.close();
      const bigger = new CopyReader(sqlite, tmp(), undefined, { maxBytes: size });
      expect(bigger.read(h.dir, C1)?.rows).toHaveLength(1);
      bigger.close();
    } finally {
      warn.mockRestore();
    }
  });

  it('reads only the first prompt and the latest steps; the tool steps before them are counted, not read', () => {
    const h = home();
    const steps = [{ idx: 0, type: T.prompt, at: T0, prompt: 'Hello' }];
    for (let i = 1; i <= 9; i++) steps.push({ idx: i, type: T.tool, at: T0 + i, tool: { name: 'run_command', args: { CommandLine: `echo ${i}` } } } as never);
    steps.push({ idx: 10, type: T.prompt, at: T0 + 10, prompt: 'Again' });
    h.conversation(C1, { ...SPEC, steps });
    const reader = new CopyReader(sqlite, tmp(), undefined, { maxRows: 3 });
    const data = reader.read(h.dir, C1)!;
    expect(data.rows.map((r) => r.idx)).toEqual([0, 8, 9, 10]);
    expect(data.earlierToolSteps).toBe(7);
    const st = conversationState(data.rows, decodeTrajectory(data.trajectory), 'k', data.earlierToolSteps);
    expect(st).toMatchObject({ title: 'Hello', lastIdx: 10, stats: { toolCalls: 9 } });
    reader.close();
    // Fewer steps than the window: everything, nothing earlier.
    const all = new CopyReader(sqlite, tmp());
    expect(all.read(h.dir, C1)).toMatchObject({ earlierToolSteps: 0 });
    expect(all.read(h.dir, C1)?.rows).toHaveLength(11);
    all.close();
  });

  it('a failed read is not copied again until the files move', () => {
    const h = home();
    writeFileSync(h.pathOf(C1), 'not a database at all');
    let copies = 0;
    const reader = new CopyReader(sqlite, tmp(), (from, to) => {
      copies++;
      copyFileSync(from, to);
    });
    expect(reader.read(h.dir, C1)).toBeUndefined();
    const first = copies;
    expect(first).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) expect(reader.read(h.dir, C1)).toBeUndefined();
    expect(copies).toBe(first);
    // The file changes (here: becomes a real conversation): read again.
    rmSync(h.pathOf(C1));
    h.conversation(C1, SPEC);
    expect(reader.read(h.dir, C1)?.rows).toHaveLength(1);
    expect(copies).toBe(first + 1);
    reader.close();
  });

  it('the private folder carries the pid and is made again if it went away', () => {
    const h = home();
    h.conversation(C1, SPEC);
    const reader = new CopyReader(sqlite, tmp());
    reader.read(h.dir, C1);
    const folder = reader.folder()!;
    // Exactly the shape removeStaleCopies looks for.
    expect(basename(folder)).toMatch(new RegExp(`^habblaud-antigravity-${process.pid}-[A-Za-z0-9]{6}$`));
    rmSync(folder, { recursive: true });
    h.addSteps(C1, [{ idx: 1, type: T.reply, at: T0 + 1_000 }]);
    expect(reader.read(h.dir, C1)?.rows).toHaveLength(2);
    expect(existsSync(reader.folder()!)).toBe(true);
    reader.close();
  });

  it('close() without any read does nothing', () => {
    const root = tmp();
    mkdirSync(join(root, 'x'));
    const reader = new CopyReader(sqlite, root);
    reader.close();
    expect(readdirSync(root)).toEqual(['x']);
  });
});

describe('leftovers of an earlier run', () => {
  it('removes only the temporary folders of a Habblaud that is gone, by their exact name; leaves every other name', () => {
    const root = tmp();
    const target = tmp();
    const mk = (name: string) => {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, '1.db'), 'x');
    };
    mk('habblaud-antigravity-999999-AbC123');
    mk(`habblaud-antigravity-${process.pid}-live01`);
    // Not the shape this version creates: left alone, whatever is inside.
    const others = [
      'habblaud-antigravity-Xy9z00',
      'habblaud-antigravity-notes',
      'habblaud-antigravity-999999-notes-backup',
      'habblaud-antigravity-999999-AbC12',
      'habblaud-antigravity-999999-AbC1234',
      'habblaud-antigravity-999999-AbC_12',
      'habblaud-antigravity--AbC123',
      'habblaud-antigravity-12x-AbC123',
      'habblaud-other',
    ];
    for (const name of others) mk(name);
    symlinkSync(target, join(root, 'habblaud-antigravity-777-link01'));
    writeFileSync(join(root, 'habblaud-antigravity-888-file01'), 'x');
    writeFileSync(join(target, 'keep'), 'x');
    const removed = removeStaleCopies(root, (pid) => pid === process.pid);
    expect(removed.map((p) => basename(p))).toEqual(['habblaud-antigravity-999999-AbC123']);
    expect(readdirSync(root).sort()).toEqual(
      [`habblaud-antigravity-${process.pid}-live01`, 'habblaud-antigravity-777-link01', 'habblaud-antigravity-888-file01', ...others].sort(),
    );
    for (const name of others) expect(readdirSync(join(root, name))).toEqual(['1.db']);
    expect(readdirSync(target)).toEqual(['keep']);
    expect(removeStaleCopies(join(root, 'missing'))).toEqual([]);
  });
});
