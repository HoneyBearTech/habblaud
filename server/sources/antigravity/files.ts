// Files of an Antigravity CLI folder (~/.gemini/antigravity-cli) that the source reads, and nothing else:
// - conversations/<id>.db (one SQLite database per conversation, in WAL mode);
// - conversations/<id>.db-wal (its write-ahead log, when there is one).
// Sign-in, settings, logs and every other file of the folder are never opened. Conversation file names are validated
// (UUID); conversations/, with links resolved, has to be a folder strictly inside the Antigravity folder (never the
// folder itself), and every file, with links resolved, has to be a regular file inside that conversations/ with the
// same name (`<uuid>.db` / `<uuid>.db-wal`).
//
// The originals are never opened with SQLite: opening a WAL database in place, even read-only, can create side files
// (-wal, -shm) next to it. A conversation is read from a COPY in a private temporary folder (mkdtemp, 0700): the .db
// and its -wal are copied, the copy is opened, read and deleted right away; the folder goes when the source stops.
// Bounded: a conversation over MAX_CONVERSATION_BYTES is not copied, and only the first prompt and the latest
// MAX_STEP_ROWS steps are read from a copy. A failed read is not tried again until the files move. Folders left by a
// Habblaud that was killed are removed when the source starts (removeStaleCopies).
// node:sqlite is loaded at runtime (loadSqlite): where it is missing (Node 22.12 without a flag) the source turns
// itself off with one log line instead of crashing the server.
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { log } from '../../log';
import { tr } from '../../../shared/i18n';
import { STEP_PROMPT, STEP_TOOL, type StepRow } from './steps';

export const CONVERSATIONS_DIR = 'conversations';
const DB_EXT = '.db';
const WAL_EXT = '.db-wal';

/** Conversation id: a UUID (the file name without `.db`). */
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isConversationId(v: unknown): v is string {
  return typeof v === 'string' && CONVERSATION_ID.test(v);
}

/** Is the folder an Antigravity one? It has `conversations/` (checked by existence only). */
export function isAntigravityHome(p: string): boolean {
  try {
    return statSync(join(p, CONVERSATIONS_DIR)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Real path of conversations/ when it is a folder strictly inside the (real) Antigravity folder; undefined = missing,
 * or a link that leads out of the folder or back to the folder itself (`conversations -> .` would reach the sign-in).
 */
export function conversationsDir(home: string): string | undefined {
  try {
    const root = realpathSync(home);
    const real = realpathSync(join(home, CONVERSATIONS_DIR));
    if (!real.startsWith(root + sep)) return undefined;
    return statSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

/** Conversation ids (`<uuid>.db`, as written) in conversations/. Missing (or refused) folder = []. */
export function listConversationIds(home: string): string[] {
  const dir = conversationsDir(home);
  if (!dir) return [];
  try {
    return readdirSync(dir)
      .filter((n) => n.endsWith(DB_EXT))
      .map((n) => n.slice(0, -DB_EXT.length))
      .filter(isConversationId);
  } catch {
    return [];
  }
}

/**
 * The file `name` of conversations/ (with links resolved) if it is a regular file directly in the real
 * conversations/ folder (`dir`) and keeps the same name. A link to another file, even one in the same folder, is
 * refused.
 */
export function insideConversations(dir: string, home: string, name: string): string | undefined {
  try {
    const real = realpathSync(join(home, CONVERSATIONS_DIR, name));
    if (real !== join(dir, name)) return undefined;
    return statSync(real).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

/** Checked paths of a conversation: the .db (required) and its -wal (when there is one). */
export interface ConversationFiles {
  db: string;
  wal?: string;
}

/** Real paths of the conversation's files, checked (valid id, regular files in conversations/); undefined = missing. */
export function conversationFiles(home: string, id: string): ConversationFiles | undefined {
  if (!isConversationId(id)) return undefined;
  const dir = conversationsDir(home);
  if (!dir) return undefined;
  const db = insideConversations(dir, home, id + DB_EXT);
  if (!db) return undefined;
  const wal = insideConversations(dir, home, id + WAL_EXT);
  return wal ? { db, wal } : { db };
}

/** Size and change time of the .db and the -wal: a conversation is re-read only when this moves. */
export interface FileSig {
  size: number;
  mtimeMs: number;
  walSize: number;
  walMtimeMs: number;
}

/** Signature of the conversation's files; undefined = the .db is missing or refused. */
export function conversationSig(home: string, id: string): FileSig | undefined {
  const files = conversationFiles(home, id);
  if (!files) return undefined;
  try {
    const st = statSync(files.db);
    const sig: FileSig = { size: st.size, mtimeMs: st.mtimeMs, walSize: 0, walMtimeMs: 0 };
    if (files.wal) {
      const w = statSync(files.wal);
      sig.walSize = w.size;
      sig.walMtimeMs = w.mtimeMs;
    }
    return sig;
  } catch {
    return undefined;
  }
}

export function sameSig(a: FileSig | undefined, b: FileSig | undefined): boolean {
  return !!a && !!b && a.size === b.size && a.mtimeMs === b.mtimeMs && a.walSize === b.walSize && a.walMtimeMs === b.walMtimeMs;
}

/** Last write to the conversation (the .db or its -wal). */
export function lastWriteOf(sig: FileSig): number {
  return Math.max(sig.mtimeMs, sig.walMtimeMs);
}

// ------------------------------------------------------------------ node:sqlite

export type SqliteModule = typeof import('node:sqlite');

/**
 * node:sqlite, loaded at runtime (no static import: on Node 22.12 it needs a flag and a static import would stop the
 * whole server). Undefined = not available here.
 */
export function loadSqlite(): SqliteModule | undefined {
  try {
    const mod = process.getBuiltinModule?.('node:sqlite') as SqliteModule | undefined;
    return typeof mod?.DatabaseSync === 'function' ? mod : undefined;
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------------ reading a copy

/** Name of the private temporary folders: `habblaud-antigravity-<pid>-XXXXXX`. */
export const TMP_PREFIX = 'habblaud-antigravity-';
/** The exact name mkdtemp gives a private temporary folder (`<pid>-` and six letters or digits after the prefix). */
const TMP_NAME = new RegExp(`^${TMP_PREFIX}(\\d+)-[A-Za-z0-9]{6}$`);
/** A conversation whose .db and -wal together are larger than this is not copied (Docker's /tmp is a 64 MB tmpfs). */
export const MAX_CONVERSATION_BYTES = 48 * 1024 * 1024;
/** Step rows read from a copy: the first prompt (the title) and the latest ones (activity line and status). */
export const MAX_STEP_ROWS = 400;
/** Failed reads remembered by signature (not copied again until the files move). */
const MAX_FAILED = 2_000;

/** What one read of a conversation gives. */
export interface ConversationData {
  /** The first prompt and the latest MAX_STEP_ROWS steps, by idx. */
  rows: StepRow[];
  /** Tool steps before the latest ones (counted in SQL, not read). */
  earlierToolSteps: number;
  /** trajectory_metadata_blob.data of the 'main' row (undefined = none). */
  trajectory?: Uint8Array;
  /** Signature of the files that were copied. */
  sig: FileSig;
}

/** Attempts to take a copy whose files did not move while being copied. */
const COPY_TRIES = 3;

export interface CopyReaderLimits {
  /** Default MAX_CONVERSATION_BYTES. */
  maxBytes?: number;
  /** Default MAX_STEP_ROWS. */
  maxRows?: number;
}

/**
 * Reads conversations from copies in a private temporary folder (created on first use, 0700). Each read copies the
 * .db (and its -wal), opens the copy, reads the first prompt, the latest steps and the trajectory metadata, closes and
 * deletes the copy. The originals are only ever copied (read as plain files). close() removes the folder.
 *
 * A conversation larger than `maxBytes` is not copied (one warning per conversation). A read that fails (not a
 * database, another schema, files that keep moving, too large) is remembered with the files' signature: the same
 * files are not copied again until they move.
 */
export class CopyReader {
  private dir?: string;
  private seq = 0;
  /** `<home>\n<id>` → signature of the files when their read failed. */
  private failed = new Map<string, FileSig>();
  private readonly maxBytes: number;
  private readonly maxRows: number;

  constructor(
    private readonly sqlite: SqliteModule,
    private readonly tmpRoot: string = tmpdir(),
    /** Plain file copy (tests swap it to change a file mid-copy). */
    private readonly copy: (from: string, to: string) => void = copyFileSync,
    limits: CopyReaderLimits = {},
  ) {
    this.maxBytes = limits.maxBytes ?? MAX_CONVERSATION_BYTES;
    this.maxRows = limits.maxRows ?? MAX_STEP_ROWS;
  }

  /** The private folder (tests). */
  folder(): string | undefined {
    return this.dir;
  }

  private ensureDir(): string {
    // Made again if it went away (e.g. removed by hand while the server runs).
    if (!this.dir || !existsSync(this.dir)) {
      this.dir = mkdtempSync(join(this.tmpRoot, `${TMP_PREFIX}${process.pid}-`));
      chmodSync(this.dir, 0o700);
    }
    return this.dir;
  }

  /**
   * Reads the conversation `id` of `home`. Undefined = missing, too large, still moving after a few copies, not a
   * database Habblaud can read (the error goes to the caller only as "nothing"), or failed before with the same files.
   */
  read(home: string, id: string): ConversationData | undefined {
    const key = `${home}\n${id}`;
    const sig = conversationSig(home, id);
    if (!sig) return undefined;
    const bad = this.failed.get(key);
    if (bad && sameSig(bad, sig)) return undefined;
    if (sig.size + sig.walSize > this.maxBytes) {
      log.warnOnce(`antigravity-too-big:${key}`, tr('Antigravity: conversation {0} is larger than {1} MB; not read.', [id, Math.round(this.maxBytes / (1024 * 1024))]));
      this.fail(key, sig);
      return undefined;
    }
    const data = this.tryRead(home, id);
    if (data) {
      this.failed.delete(key);
      return data;
    }
    const after = conversationSig(home, id);
    if (after) this.fail(key, after);
    return undefined;
  }

  private fail(key: string, sig: FileSig): void {
    this.failed.delete(key);
    this.failed.set(key, sig);
    if (this.failed.size > MAX_FAILED) {
      const oldest = this.failed.keys().next().value;
      if (oldest !== undefined) this.failed.delete(oldest);
    }
  }

  private tryRead(home: string, id: string): ConversationData | undefined {
    for (let i = 0; i < COPY_TRIES; i++) {
      const before = conversationSig(home, id);
      const files = conversationFiles(home, id);
      if (!before || !files) return undefined;
      if (before.size + before.walSize > this.maxBytes) return undefined;
      const dir = this.ensureDir();
      const base = join(dir, `${++this.seq}${DB_EXT}`);
      const copies = [base, `${base}-wal`, `${base}-shm`, `${base}-journal`];
      try {
        this.copy(files.db, base);
        if (files.wal) this.copy(files.wal, `${base}-wal`);
        chmodSync(base, 0o600);
        // A copy taken while the conversation was being written may be torn: copied again.
        if (!sameSig(before, conversationSig(home, id))) continue;
        return { ...this.readCopy(base), sig: before };
      } catch {
        if (i === COPY_TRIES - 1) return undefined;
      } finally {
        for (const p of copies) rmSync(p, { force: true });
      }
    }
    return undefined;
  }

  private readCopy(path: string): Omit<ConversationData, 'sig'> {
    let db: DatabaseSync | undefined;
    try {
      // The copy (not the original) is opened read-write so that SQLite can apply its -wal.
      db = new this.sqlite.DatabaseSync(path);
      // Bounded: the first prompt (the title) and the latest steps, never every step of a long conversation.
      const rows = db
        .prepare(
          `SELECT idx, step_type, status, metadata, step_payload FROM steps
           WHERE idx IN (SELECT idx FROM steps ORDER BY idx DESC LIMIT ?)
              OR idx = (SELECT MIN(idx) FROM steps WHERE step_type = ?)
           ORDER BY idx`,
        )
        .all(this.maxRows, STEP_PROMPT) as unknown as StepRow[];
      const earlier = db
        .prepare(
          `SELECT COUNT(*) AS n FROM steps
           WHERE step_type = ? AND idx < (SELECT MIN(idx) FROM (SELECT idx FROM steps ORDER BY idx DESC LIMIT ?))`,
        )
        .get(STEP_TOOL, this.maxRows) as { n?: unknown } | undefined;
      const earlierToolSteps = Math.max(0, Number(earlier?.n ?? 0) || 0);
      let trajectory: Uint8Array | undefined;
      try {
        const t = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get() as { data?: unknown } | undefined;
        if (t?.data instanceof Uint8Array) trajectory = t.data;
      } catch {
        // no such table (another version): the folder comes from nowhere else
      }
      return trajectory ? { rows, earlierToolSteps, trajectory } : { rows, earlierToolSteps };
    } finally {
      db?.close();
    }
  }

  /** Removes the private folder and anything left in it. */
  close(): void {
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
    delete this.dir;
  }
}

// ------------------------------------------------------------------ leftovers of an earlier run

/** Is the process `pid` still running (also when it belongs to another user)? */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Removes the private temporary folders (`habblaud-antigravity-<pid>-XXXXXX` in `tmpRoot`) that an earlier Habblaud
 * left behind when it was killed before stop(): only names of exactly that shape (any other name is left alone), only
 * real folders (not links) owned by this user, and not the folder of a Habblaud that is still running (the pid in the
 * name). Returns the removed paths.
 */
export function removeStaleCopies(tmpRoot: string = tmpdir(), alive: (pid: number) => boolean = pidAlive): string[] {
  const uid = process.getuid?.();
  const out: string[] = [];
  let names: string[];
  try {
    names = readdirSync(tmpRoot);
  } catch {
    return out;
  }
  for (const name of names) {
    const pid = TMP_NAME.exec(name)?.[1];
    if (pid === undefined || alive(Number(pid))) continue;
    const path = join(tmpRoot, name);
    try {
      const st = lstatSync(path);
      if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
      rmSync(path, { recursive: true, force: true });
      out.push(path);
    } catch {
      // gone already, or not ours to remove
    }
  }
  return out;
}
