// Antigravity CLI conversation steps → office activity. Pure code (no files, no SQLite): the source (source.ts) hands
// in the rows of the `steps` table and the `trajectory_metadata_blob` of a conversation database read from a copy.
//
// The blobs are protocol buffers with no published schema. A tiny walker (varint and length-delimited records only,
// plus fixed 32/64-bit ones skipped) pulls out the few fields Habblaud uses; a record with an unknown wire type or a
// length past the end is dropped, never an error. What is known (agy 1.5.x):
// - steps.step_type: 14 = user prompt, 15 = model reply, 132 = tool call; anything else is skipped.
// - steps.status: 3 = done; 6 and 7 = finished some other way (error or cancelled); anything else = in progress.
// - steps.metadata: field 1 = {1: unix seconds, 2: nanos} (step created); field 4 = tool call {1: call id, 2: tool
//   name, 3: JSON arguments}; field 26 = repeated {1: status, 2: time} (status history).
// - steps.step_payload: field 19 = user prompt {2: text}; field 5 = a copy of the metadata (fallback for the tool call).
// - trajectory_metadata_blob.data: a `file:///...` string with the working folder; field 2 = created time.
// Token counts are not read: the reply metadata carries numbers that look like usage, but what they count could not be
// confirmed, so Antigravity agents show no tokens (and no cost).
import { fileURLToPath } from 'node:url';
import { describeCommand, describePrompt, describeTool, maskSecrets, SPECIAL, truncate, type ActivityDescription } from '../../../shared/activity';
import type { Activity, AgentStats } from '../../../shared/types';
import { tr } from '../../../shared/i18n';

// ------------------------------------------------------------------ protobuf walker

export interface PbField {
  no: number;
  /** Varint value (wire type 0). */
  int?: number;
  /** Length-delimited value (wire type 2). */
  bytes?: Uint8Array;
}

/** Varint at `p` (up to 2^53, enough for times and enums); undefined = cut or too long. */
function varint(b: Uint8Array, p: number): [number, number] | undefined {
  let v = 0;
  let mul = 1;
  for (let i = 0; i < 10; i++) {
    if (p >= b.length) return undefined;
    const x = b[p++];
    v += (x & 0x7f) * mul;
    mul *= 128;
    if (!(x & 0x80)) return [v, p];
  }
  return undefined;
}

/**
 * Fields of one protobuf message, in order. Undefined = not a valid message (unknown wire type, a length past the end
 * or a cut varint): the caller skips the whole record.
 */
export function readMessage(b: Uint8Array | null | undefined): PbField[] | undefined {
  if (!b) return undefined;
  const out: PbField[] = [];
  let p = 0;
  while (p < b.length) {
    const tag = varint(b, p);
    if (!tag) return undefined;
    p = tag[1];
    const no = Math.floor(tag[0] / 8);
    const wire = tag[0] % 8;
    if (no < 1) return undefined;
    if (wire === 0) {
      const v = varint(b, p);
      if (!v) return undefined;
      out.push({ no, int: v[0] });
      p = v[1];
    } else if (wire === 2) {
      const len = varint(b, p);
      if (!len || len[1] + len[0] > b.length) return undefined;
      out.push({ no, bytes: b.subarray(len[1], len[1] + len[0]) });
      p = len[1] + len[0];
    } else if (wire === 1) {
      if (p + 8 > b.length) return undefined;
      p += 8;
    } else if (wire === 5) {
      if (p + 4 > b.length) return undefined;
      p += 4;
    } else return undefined;
  }
  return out;
}

function field(fields: PbField[] | undefined, no: number): PbField | undefined {
  return fields?.find((f) => f.no === no);
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** A length-delimited field as UTF-8 text; undefined = absent or not valid UTF-8. */
function text(f: PbField | undefined): string | undefined {
  if (!f?.bytes) return undefined;
  try {
    return utf8.decode(f.bytes);
  } catch {
    return undefined;
  }
}

/** A {1: seconds, 2: nanos} message as epoch ms. */
function timeOf(f: PbField | undefined): number | undefined {
  const m = readMessage(f?.bytes);
  const s = field(m, 1)?.int;
  if (s === undefined || s <= 0) return undefined;
  return s * 1000 + Math.floor((field(m, 2)?.int ?? 0) / 1e6);
}

// ------------------------------------------------------------------ steps

export const STEP_PROMPT = 14;
export const STEP_REPLY = 15;
export const STEP_TOOL = 132;
/** Finished statuses: 3 = done; 6 and 7 = ended another way (error or cancelled). */
const FINISHED = new Set([3, 6, 7]);

/** A row of the `steps` table (the columns Habblaud reads). */
export interface StepRow {
  idx: number;
  step_type: number;
  status: number;
  metadata?: Uint8Array | null;
  step_payload?: Uint8Array | null;
}

export interface Step {
  idx: number;
  type: number;
  status: number;
  finished: boolean;
  /** Step created (epoch ms). */
  at?: number;
  /** Latest time in the status history (epoch ms). */
  changedAt?: number;
  /** Tool call (type 132). */
  tool?: { name: string; args: Record<string, unknown> };
  /** Prompt text (type 14), raw. */
  prompt?: string;
}

/** Tool call {1: id, 2: name, 3: JSON arguments}. Arguments that are not a JSON object = {}. */
function toolCall(f: PbField | undefined): Step['tool'] {
  const m = readMessage(f?.bytes);
  const name = text(field(m, 2))?.trim();
  if (!name) return undefined;
  let args: Record<string, unknown> = {};
  try {
    const j = JSON.parse(text(field(m, 3)) ?? '{}') as unknown;
    if (j && typeof j === 'object' && !Array.isArray(j)) args = j as Record<string, unknown>;
  } catch {
    // not JSON: the tool name alone
  }
  return { name: name.slice(0, 80), args };
}

/** One row of `steps`; undefined = a row that can't be used (no number, or broken metadata). */
export function decodeStep(row: StepRow): Step | undefined {
  if (!Number.isInteger(row.idx) || !Number.isInteger(row.step_type) || !Number.isInteger(row.status)) return undefined;
  const step: Step = { idx: row.idx, type: row.step_type, status: row.status, finished: FINISHED.has(row.status) };
  const meta = row.metadata ? readMessage(row.metadata) : undefined;
  const payload = row.step_payload ? readMessage(row.step_payload) : undefined;
  if (row.metadata && !meta) return undefined;
  const md = meta ?? readMessage(field(payload, 5)?.bytes);
  const at = timeOf(field(md, 1));
  if (at !== undefined) step.at = at;
  for (const h of md?.filter((f) => f.no === 26) ?? []) {
    for (const e of readMessage(h.bytes)?.filter((f) => f.no === 1) ?? []) {
      const t = timeOf(field(readMessage(e.bytes), 2));
      if (t !== undefined && (step.changedAt === undefined || t > step.changedAt)) step.changedAt = t;
    }
  }
  if (step.type === STEP_TOOL) {
    const tool = toolCall(field(md, 4)) ?? toolCall(field(readMessage(field(payload, 5)?.bytes), 4));
    if (tool) step.tool = tool;
  }
  if (step.type === STEP_PROMPT) {
    const prompt = text(field(readMessage(field(payload, 19)?.bytes), 2));
    if (prompt?.trim()) step.prompt = prompt;
  }
  return step;
}

// ------------------------------------------------------------------ trajectory metadata

export interface TrajectoryInfo {
  cwd?: string;
  createdAt?: number;
}

/** A `file://` URI as a local path; undefined = not one (or not absolute). */
export function fileUriPath(uri: string): string | undefined {
  if (!/^file:\/\//i.test(uri)) return undefined;
  try {
    const p = fileURLToPath(uri);
    return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) ? p : undefined;
  } catch {
    return undefined;
  }
}

/** First `file://` string in the message, depth first (at most 3 levels down). */
function findFileUri(m: PbField[] | undefined, depth: number): string | undefined {
  for (const f of m ?? []) {
    if (!f.bytes) continue;
    const s = text(f);
    if (s && /^file:\/\//i.test(s)) {
      const p = fileUriPath(s);
      if (p) return p;
    }
    if (depth > 0 && f.bytes.length) {
      const inner = findFileUri(readMessage(f.bytes), depth - 1);
      if (inner) return inner;
    }
  }
  return undefined;
}

/** Working folder and created time from `trajectory_metadata_blob.data` ({} = nothing usable). */
export function decodeTrajectory(data: Uint8Array | null | undefined): TrajectoryInfo {
  const m = readMessage(data);
  if (!m) return {};
  const info: TrajectoryInfo = {};
  const cwd = findFileUri(m, 3);
  if (cwd) info.cwd = cwd;
  const created = timeOf(field(m, 2));
  if (created !== undefined) info.createdAt = created;
  return info;
}

// ------------------------------------------------------------------ activities

const TITLE_MAX = 90;
/** Activities kept from one read (the long history of the office keeps its own limit). */
const ACTIVITY_MAX = 200;

function arg(args: Record<string, unknown>, ...names: string[]): string | undefined {
  for (const n of names) {
    const key = Object.keys(args).find((k) => k.toLowerCase() === n.toLowerCase());
    const v = key ? args[key] : undefined;
    if (typeof v === 'string' && v.trim()) return v;
  }
  return undefined;
}

/** Characters of a prompt (whitespace already collapsed) that are masked before titles and lines are cut from it. */
const PROMPT_SCAN = 8_000;

/**
 * The prompt on one line with its secrets masked, BEFORE anything is cut from it: a secret across a cut would leak its
 * start, too short for the patterns to see. Whitespace is collapsed first (as truncate() does), so a long run of blanks
 * can't bring a cut secret into view; the scan is capped (PROMPT_SCAN) to keep huge prompts cheap.
 */
export function maskedPrompt(raw: string): string {
  return maskSecrets(raw.replace(/\s+/g, ' ').trim().slice(0, PROMPT_SCAN));
}

/** Activity of a prompt received by Antigravity: "Received “…”" (kind 'prompt', the basis of "Done in X"). */
export function describeAntigravityPrompt(raw: string): ActivityDescription {
  const clean = maskedPrompt(raw);
  return { ...describePrompt(clean), text: truncate(tr('Received “{0}”', [truncate(clean, 34)]), 46) };
}

/**
 * Activity of an Antigravity tool (run_command, read_file, write_file, search_web...) by its name and arguments.
 * `tool` comes back normalized (Bash, Read, Write...) for Activity.tool; unknown tools keep their own name.
 */
export function describeAntigravityTool(rawName: string, args: Record<string, unknown>): { desc: ActivityDescription; tool: string } {
  const name = rawName.trim();
  const path = arg(args, 'Path', 'AbsolutePath', 'TargetFile', 'FilePath', 'file_path', 'DirectoryPath');
  const n = name.toLowerCase();
  if (n === 'run_command' || n === 'run_terminal_command' || n === 'shell') return { desc: describeCommand(arg(args, 'CommandLine', 'Command') ?? ''), tool: 'Bash' };
  if (/^(read_file|view_file|view_file_outline|read)$/.test(n)) return { desc: describeTool('Read', { file_path: path }), tool: 'Read' };
  if (/^(write_file|write_to_file|create_file)$/.test(n)) return { desc: describeTool('Write', { file_path: path }), tool: 'Write' };
  if (/(^edit|replace_file_content|replace_in_file|multi_replace)/.test(n)) return { desc: describeTool('Edit', { file_path: path }), tool: 'Edit' };
  if (/^(list_dir|list_directory)$/.test(n)) return { desc: describeTool('LS', { path }), tool: 'LS' };
  if (/^(find_by_name|glob)$/.test(n)) return { desc: describeTool('Glob', { pattern: arg(args, 'Pattern', 'SearchPattern', 'Query') }), tool: 'Glob' };
  if (/^(grep_search|grep|codebase_search|search_files)$/.test(n)) return { desc: describeTool('Grep', { pattern: arg(args, 'Query', 'Pattern', 'SearchPattern') }), tool: 'Grep' };
  if (n === 'search_web' || n === 'web_search') return { desc: describeTool('WebSearch', { query: arg(args, 'query', 'Query') }), tool: 'WebSearch' };
  if (/^(read_url_content|fetch_url|web_fetch|read_url)$/.test(n)) return { desc: describeTool('WebFetch', { url: arg(args, 'Url', 'url') }), tool: 'WebFetch' };
  return { desc: describeTool(name || 'tool', {}), tool: name || 'tool' };
}

/** The activity of one step. */
export interface StepActivity {
  idx: number;
  activity: Activity;
}

/** Everything the office needs from one conversation. */
export interface ConversationState {
  cwd?: string;
  title?: string;
  /** Start of the conversation (first step, else the trajectory's created time). */
  startedAt?: number;
  /** Latest step time seen. */
  lastAt?: number;
  /** Highest step idx read. */
  lastIdx: number;
  /** The last step is a finished model reply (the turn is over). */
  turnOver: boolean;
  /** Some step is not finished. */
  busy: boolean;
  stats: AgentStats;
  /** Activities by step, oldest first (at most ACTIVITY_MAX), with ids `${idPrefix}#step:<idx>`. */
  activities: StepActivity[];
}

/**
 * Decodes the rows of a conversation into its state. Unknown step types and broken rows are skipped. `earlierToolSteps`:
 * tool steps that were not read (before the latest rows, files.ts MAX_STEP_ROWS), added to the tool count.
 */
export function conversationState(rows: readonly StepRow[], trajectory: TrajectoryInfo, idPrefix: string, earlierToolSteps = 0): ConversationState {
  const steps = rows
    .map(decodeStep)
    .filter((s): s is Step => !!s)
    .sort((a, b) => a.idx - b.idx);
  const state: ConversationState = { lastIdx: -1, turnOver: false, busy: false, stats: { toolCalls: earlierToolSteps, tokensIn: 0, tokensOut: 0, subagents: 0 }, activities: [] };
  if (trajectory.cwd) state.cwd = trajectory.cwd;
  let known: Step | undefined;
  for (const s of steps) {
    state.lastIdx = Math.max(state.lastIdx, s.idx);
    const at = s.at ?? s.changedAt;
    if (at !== undefined) {
      if (state.startedAt === undefined || at < state.startedAt) state.startedAt = at;
      const last = Math.max(at, s.changedAt ?? at);
      if (state.lastAt === undefined || last > state.lastAt) state.lastAt = last;
    }
    if (s.type !== STEP_PROMPT && s.type !== STEP_REPLY && s.type !== STEP_TOOL) continue;
    known = s;
    if (!s.finished) state.busy = true;
    const when = at ?? trajectory.createdAt ?? 0;
    const id = `${idPrefix}#step:${s.idx}`;
    if (s.type === STEP_PROMPT && s.prompt !== undefined) {
      if (state.title === undefined) state.title = truncate(maskedPrompt(s.prompt), TITLE_MAX);
      state.activities.push({ idx: s.idx, activity: { id, at: when, ...describeAntigravityPrompt(s.prompt) } });
    } else if (s.type === STEP_TOOL && s.tool) {
      state.stats.toolCalls++;
      const { desc, tool } = describeAntigravityTool(s.tool.name, s.tool.args);
      state.activities.push({ idx: s.idx, activity: { id, at: when, ...desc, tool } });
    } else if (s.type === STEP_REPLY) {
      state.activities.push({ idx: s.idx, activity: { id, at: when, ...SPECIAL.respond() } });
    }
  }
  if (state.startedAt === undefined && trajectory.createdAt !== undefined) state.startedAt = trajectory.createdAt;
  else if (state.startedAt !== undefined && trajectory.createdAt !== undefined && trajectory.createdAt < state.startedAt) state.startedAt = trajectory.createdAt;
  state.turnOver = !!known && known.type === STEP_REPLY && known.finished;
  if (state.activities.length > ACTIVITY_MAX) state.activities = state.activities.slice(-ACTIVITY_MAX);
  return state;
}
