// Builders of SYNTHETIC Antigravity CLI conversations, for tests: a tiny protobuf encoder, step rows shaped like the
// ones agy writes (types, statuses, metadata fields) and a temporary Antigravity folder with conversations/<id>.db
// built with node:sqlite. Every value here is made up.
import { mkdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { SqliteModule } from '../sources/antigravity/files';
import { tempDir } from './fixtures';

const loaded = process.getBuiltinModule?.('node:sqlite') as SqliteModule | undefined;
/** node:sqlite is here (Node 22.13 or newer): tests that build databases are skipped without it (Node 22.12). */
export const HAS_SQLITE = typeof loaded?.DatabaseSync === 'function';
/** node:sqlite; only use it in tests skipped when !HAS_SQLITE. */
export const sqlite = loaded as SqliteModule;

/** Synthetic conversation id (UUID shape). */
export function conversationId(n: number): string {
  return `a9a00000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

type PbValue = number | string | Uint8Array;

function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v >= 128) {
    out.push((v % 128) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}

/** One protobuf message from [field, value] pairs: numbers as varints, strings and bytes length-delimited. */
export function pb(...fields: Array<[number, PbValue]>): Uint8Array {
  const out: number[] = [];
  for (const [no, v] of fields) {
    if (typeof v === 'number') {
      out.push(...varint(no * 8), ...varint(v));
    } else {
      const bytes = typeof v === 'string' ? new TextEncoder().encode(v) : v;
      out.push(...varint(no * 8 + 2), ...varint(bytes.length), ...bytes);
    }
  }
  return Uint8Array.from(out);
}

/** {1: seconds, 2: nanos}. */
export function pbTime(ms: number): Uint8Array {
  return pb([1, Math.floor(ms / 1000)], [2, (ms % 1000) * 1e6]);
}

export interface StepSpec {
  idx: number;
  type: number;
  status?: number;
  at: number;
  tool?: { name: string; args: Record<string, unknown> | string };
  prompt?: string;
  /** Raw metadata (e.g. broken bytes), in place of the built one. */
  metadata?: Uint8Array;
}

export const T = { prompt: 14, reply: 15, tool: 132 } as const;

export function stepRow(s: StepSpec): { idx: number; step_type: number; status: number; metadata: Uint8Array; step_payload: Uint8Array } {
  const status = s.status ?? 3;
  const meta: Array<[number, PbValue]> = [[1, pbTime(s.at)], [3, 2]];
  if (s.tool) meta.push([4, pb([1, `call_${s.idx}`], [2, s.tool.name], [3, typeof s.tool.args === 'string' ? s.tool.args : JSON.stringify(s.tool.args)])]);
  meta.push([26, pb([1, pb([1, status], [2, pbTime(s.at + 100)])])]);
  const metadata = s.metadata ?? pb(...meta);
  const payload: Array<[number, PbValue]> = [[1, s.type], [4, status], [5, metadata]];
  if (s.prompt !== undefined) payload.push([19, pb([2, s.prompt], [3, `\n${s.prompt}`])]);
  return { idx: s.idx, step_type: s.type, status, metadata, step_payload: pb(...payload) };
}

/** trajectory_metadata_blob.data with the folder as a file:// URI. */
export function trajectoryBlob(cwd: string, createdAt: number): Uint8Array {
  const uri = `file://${cwd.split('/').map(encodeURIComponent).join('/')}`;
  return pb([1, pb([1, uri], [3, ''])], [2, pbTime(createdAt)], [3, 'synthetic-trajectory'], [7, uri], [25, 2]);
}

const SCHEMA = [
  'CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text, trajectory_type integer, source integer, PRIMARY KEY (trajectory_id))',
  'CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob, task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0, PRIMARY KEY (idx))',
  'CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main", data blob, PRIMARY KEY (id))',
  'CREATE TABLE executor_metadata (idx integer, data blob, PRIMARY KEY (idx))',
];

export interface ConversationSpec {
  cwd?: string;
  createdAt: number;
  steps: StepSpec[];
}

/** A temporary Antigravity folder (<home>/.gemini/antigravity-cli/conversations). */
export function antigravityHome() {
  const t = tempDir('habblaud-agy-');
  const home = t.dir;
  const dir = join(home, '.gemini', 'antigravity-cli');
  const conversations = join(dir, 'conversations');
  mkdirSync(conversations, { recursive: true });
  const open = new Set<DatabaseSync>();
  const pathOf = (id: string) => join(conversations, `${id}.db`);
  return {
    home,
    dir,
    conversations,
    pathOf,
    /**
     * Writes a conversation database. `keepWal`: the connection stays open (WAL mode, no checkpoint), so the last
     * writes live only in <id>.db-wal, as while agy runs; close() ends it.
     */
    conversation(id: string, spec: ConversationSpec, opts: { keepWal?: boolean; mtime?: number } = {}): DatabaseSync | undefined {
      const db = new sqlite.DatabaseSync(pathOf(id));
      db.exec('PRAGMA journal_mode=WAL');
      db.exec('PRAGMA wal_autocheckpoint=0');
      for (const sql of SCHEMA) db.exec(sql);
      if (spec.cwd !== undefined) db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(trajectoryBlob(spec.cwd, spec.createdAt));
      const ins = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)');
      for (const s of spec.steps) {
        const r = stepRow(s);
        ins.run(r.idx, r.step_type, r.status, r.metadata, r.step_payload);
      }
      if (opts.keepWal) {
        open.add(db);
        return db;
      }
      db.close();
      if (opts.mtime !== undefined) utimesSync(pathOf(id), opts.mtime / 1000, opts.mtime / 1000);
      return undefined;
    },
    /** Adds steps to an open (keepWal) or closed conversation. */
    addSteps(id: string, steps: StepSpec[], db?: DatabaseSync): void {
      const conn = db ?? new sqlite.DatabaseSync(pathOf(id));
      const ins = conn.prepare('INSERT OR REPLACE INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)');
      for (const s of steps) {
        const r = stepRow(s);
        ins.run(r.idx, r.step_type, r.status, r.metadata, r.step_payload);
      }
      if (!db) conn.close();
    },
    touch(id: string, at: number): void {
      utimesSync(pathOf(id), at / 1000, at / 1000);
    },
    cleanup(): void {
      for (const db of open) {
        try {
          db.close();
        } catch {
          // already closed
        }
      }
      t.cleanup();
    },
  };
}
