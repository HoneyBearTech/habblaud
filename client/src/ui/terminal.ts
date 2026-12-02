// Terminal: floating window over the office with a session's conversation (prompts, responses, tools and
// results) in the format Claude Code shows it, live through the SSE stream GET /api/agents/:id/terminal (`init`
// replaces everything; `append` adds). The footer has the message box (ui/composer.ts): with the plugin
// habblaud-mensagens, what you type there enters the main agent's session as if it were typed in the terminal.
// It also shows the history sessions (ui/history.ts), by the same protocol at
// GET /api/sessions/:conta/:sessionId/terminal: the header has project, title and date, and the footer,
// "Session ended at …".
// Search (Ctrl/⌘+F or the magnifier), filter and each entry's copy button come from ui/termtools.ts.
// The model (deduplication, tool -> result joining, entry limit, collapsed previews and footer) is pure and tested
// in ui/terminal.test.ts; the rendering uses only textContent (the responses' markdown comes from ui/markdown.ts).
// Codex session: "Codex" badge in the header and a neutral spinner in the footer (the ✻ is Claude Code's).
import type { AgentInfo, Provider, RecentSession, TerminalEntry, TerminalInit } from '../../../shared/types';
import { MessageComposer } from './composer';
import type { UiComponent, UiContext } from './context';
import { copyText, h, iconButton, prefersReducedMotion, setAttr, setHidden, setText, setTitle, setVariant } from './dom';
import { calendarDayDiff, formatClock, formatDateTime, formatDuration, formatElapsed, relativeTime } from './format';
import { ICONS } from './icons';
import { maximizeButton, Movable } from './movable';
import type { PtyControl } from './pty';
import { TermActions } from './termactions';
import { TermTabs } from './termtabs';
import { renderMarkdown } from './markdown';
import { roleLabel, shellWaitIn } from './model';
import { isDefaultProvider, providerOf } from './provider';
import {
  clearHits,
  copyTextOf,
  finalAnswerKeys,
  foldQuery,
  globalIndex,
  highlightHits,
  itemVisible,
  refAt,
  searchCounter,
  stepMatch,
  TERMINAL_FILTERS,
  type TerminalFilter,
} from './termtools';
import { createAccountChip, createProviderTag, updateAccountChip, updateProviderTag } from './widgets';
import { intlLocale, tr } from '../../../shared/i18n';

/** Maximum number of items in the DOM: the oldest leave first. */
export const TERMINAL_DOM_LIMIT = 1500;
/** Result lines visible before the "… +N lines". */
export const RESULT_PREVIEW_LINES = 6;
/** Long tool input (command, diff, JSON): collapsed to the first lines. */
export const INPUT_PREVIEW_LINES = 10;
/** Very long user prompt (pasted text): collapsed. */
export const PROMPT_PREVIEW_LINES = 24;

export const TERMINAL_UNAVAILABLE_HINT = tr('The terminal is only available when Habblaud runs with local access (bind 127.0.0.1)');
/** Antigravity keeps no text transcript: no terminal view, no history playback (the head still shows the summary). */
export const ANTIGRAVITY_NO_TERMINAL = tr('The terminal view is not available for Antigravity: it keeps no text transcript to show.');
const OPEN_ERROR = tr("Couldn't open the terminal. This only works with local access, while the agent is still open.");
const SESSION_OPEN_ERROR = tr("Couldn't open the session. History only works with local access, while the transcript is still on disk.");
/** Wait after the last key before searching (the search goes through the whole conversation on screen). */
const SEARCH_DEBOUNCE_MS = 120;
/** "Copied" stays visible for this long. */
const COPIED_MS = 1_500;
const dayFmt = new Intl.DateTimeFormat(intlLocale(), { day: '2-digit', month: 'short' });

/** Distance from the end (px) that still counts as "at the end" to follow new messages. */
const STICK_PX = 32;
/** EventSource.CLOSED (literal constant, as in the store). */
const ES_CLOSED = 2;
/** Frames of the Claude Code spinner (back and forth). */
const SPINNER = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];
/** Codex: a neutral spinner (spinning dots), with the same number of frames. */
const CODEX_SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const SPINNER_MS = 120;
/** "⏺" with a text variation selector: never becomes a color emoji (the color comes from the CSS). */
const DOT = '⏺︎';

// ---------------------------------------------------------------- model (pure)

export type ToolEntry = Extract<TerminalEntry, { kind: 'tool' }>;
export type ResultEntry = Extract<TerminalEntry, { kind: 'result' }>;
export type PlainEntry = Exclude<TerminalEntry, ToolEntry | ResultEntry>;

/** What becomes a terminal row: a simple entry, a tool (with the result, when it arrives) or an orphan result. */
export type TerminalItem =
  | { type: 'entry'; key: string; entry: PlainEntry }
  | { type: 'tool'; key: string; tool: ToolEntry; result?: ResultEntry }
  | { type: 'orphan'; key: string; result: ResultEntry };

export interface TerminalBatch {
  /** New items, in order (tools already carry the result that arrived in the same batch). */
  added: TerminalItem[];
  /** Results of tools that were already on screen. */
  attached: { toolKey: string; result: ResultEntry }[];
}

/** Stable key of an entry (the type goes into the key: a result's id can repeat the tool's). */
export function entryKey(e: Pick<TerminalEntry, 'kind' | 'id'>): string {
  return `${e.kind}:${e.id}`;
}

export function toolKey(toolUseId: string): string {
  return `tool:${toolUseId}`;
}

export function terminalUrl(agentId: string): string {
  return `/api/agents/${encodeURIComponent(agentId)}/terminal`;
}

/** Conversation stream of a history session (same protocol as the agent's terminal). */
export function sessionTerminalUrl(account: string, sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(account)}/${encodeURIComponent(sessionId)}/terminal`;
}

/** Key of a history session open in the panel (never matches an agent's id). */
export function sessionKey(account: string, sessionId: string): string {
  return `session:${account}:${sessionId}`;
}

/** Short project name of a session: the last folder of the cwd (or the encoded name of the folder in projects/). */
export function sessionProjectName(s: Pick<RecentSession, 'project' | 'projectDir'>): string {
  const path = s.project?.replace(/[\\/]+$/, '');
  if (path) return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1) || path;
  return s.projectDir;
}

/** Footer of an ended session: "Session ended at 14:30" (today), "… yesterday at 14:30" or "… on Oct 06 at 14:30". */
export function sessionEndedText(at: number, now: number): string {
  if (!Number.isFinite(at) || at <= 0) return tr('Session ended');
  const clock = formatClock(at, false);
  const diff = calendarDayDiff(at, now);
  if (diff === 0) return tr('Session ended at {0}', [clock]);
  if (diff === -1) return tr('Session ended yesterday at {0}', [clock]);
  return tr('Session ended on {0} at {1}', [dayFmt.format(at), clock]);
}

/**
 * The conversation in memory: deduplicates by id, joins each result to its tool by `toolUseId` and limits the total
 * number of items (the oldest leave). It doesn't know the DOM: it returns what changed for the screen to apply.
 */
export class TerminalLog {
  /** Items in arrival order (the Map preserves insertion order: the first is the oldest). */
  private items = new Map<string, TerminalItem>();
  /** Keys of entries already seen (includes the results joined to the tools). */
  private seen = new Set<string>();

  get size(): number {
    return this.items.size;
  }

  /** Items in screen order (from oldest to most recent). */
  values(): IterableIterator<TerminalItem> {
    return this.items.values();
  }

  get(key: string): TerminalItem | undefined {
    return this.items.get(key);
  }

  reset(): void {
    this.items.clear();
    this.seen.clear();
  }

  push(entries: readonly TerminalEntry[]): TerminalBatch {
    const added: TerminalItem[] = [];
    const attached: TerminalBatch['attached'] = [];
    const fresh = new Set<string>();
    for (const e of entries) {
      const key = entryKey(e);
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      if (e.kind === 'tool') {
        const item: TerminalItem = { type: 'tool', key, tool: e };
        this.items.set(key, item);
        added.push(item);
        fresh.add(key);
      } else if (e.kind === 'result') {
        const tk = toolKey(e.toolUseId);
        const tool = this.items.get(tk);
        if (tool?.type === 'tool' && !tool.result) {
          tool.result = e;
          // Tool from this same batch: the result goes out with it already; if not, it becomes an update of the existing row.
          if (!fresh.has(tk)) attached.push({ toolKey: tk, result: e });
        } else {
          // Tool outside the window (or repeated result): shows up on its own.
          const item: TerminalItem = { type: 'orphan', key, result: e };
          this.items.set(key, item);
          added.push(item);
        }
      } else {
        const item: TerminalItem = { type: 'entry', key, entry: e };
        this.items.set(key, item);
        added.push(item);
      }
    }
    return { added, attached };
  }

  /** Discards the oldest items until `limit` remain; returns the removed keys. */
  trim(limit: number): string[] {
    const removed: string[] = [];
    for (const [key, item] of this.items) {
      if (this.items.size <= limit) break;
      this.items.delete(key);
      this.seen.delete(key);
      if (item.type === 'tool' && item.result) this.seen.delete(entryKey(item.result));
      removed.push(key);
    }
    return removed;
  }
}

const KINDS = new Set<TerminalEntry['kind']>(['user', 'assistant', 'thinking', 'tool', 'result', 'system']);

function validEntry(raw: unknown): raw is TerminalEntry {
  if (!raw || typeof raw !== 'object') return false;
  const e = raw as Record<string, unknown>;
  if (typeof e.id !== 'string' || !KINDS.has(e.kind as TerminalEntry['kind'])) return false;
  switch (e.kind) {
    case 'thinking':
      return e.text === undefined || typeof e.text === 'string';
    case 'tool':
      return typeof e.title === 'string';
    case 'result':
      return typeof e.toolUseId === 'string' && typeof e.text === 'string';
    default:
      return typeof e.text === 'string';
  }
}

/** Valid entries of an `append` (or of the `init` list); the rest is ignored. */
export function sanitizeEntries(raw: unknown): TerminalEntry[] {
  return Array.isArray(raw) ? raw.filter(validEntry) : [];
}

function parseJson(data: unknown): unknown {
  if (typeof data !== 'string') return undefined;
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
}

/** Data of the `init` event; null if not recognizable. */
export function parseInit(data: unknown): TerminalInit | null {
  const obj = parseJson(data);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const o = obj as Record<string, unknown>;
  return { agentId: typeof o.agentId === 'string' ? o.agentId : '', entries: sanitizeEntries(o.entries), truncated: o.truncated === true };
}

/** Data of the `append` event. */
export function parseAppend(data: unknown): TerminalEntry[] {
  return sanitizeEntries(parseJson(data));
}

export interface TextPreview {
  /** Full text (without trailing spaces/blank lines). */
  text: string;
  /** What shows collapsed. */
  head: string;
  /** There is more than the preview shows. */
  collapsed: boolean;
  /** Lines hidden in the preview (0 when the cut was in the middle of a long line). */
  hiddenLines: number;
  total: number;
}

/** Where to cut the preview: the collapsed text is `text.slice(0, headEnd)` (plus "…" when `ellipsis`). */
export interface PreviewSplit {
  text: string;
  headEnd: number;
  /** The cut was in the middle of a long line (and not at a line break). */
  ellipsis: boolean;
  collapsed: boolean;
  hiddenLines: number;
  total: number;
}

/**
 * Collapsed preview of a long text: the first `maxLines` lines (and at most `maxChars` characters).
 * Only collapses if at least 3 lines are left over (hiding 1 or 2 lines behind a click isn't worth it).
 */
export function splitPreview(raw: string, maxLines: number, maxChars = maxLines * 200): PreviewSplit {
  const text = raw.replace(/\s+$/, '');
  const lines = text === '' ? [] : text.split('\n');
  const total = lines.length;
  if (total <= maxLines + 2 && text.length <= maxChars) return { text, headEnd: text.length, ellipsis: false, collapsed: false, hiddenLines: 0, total };
  let shown = Math.min(total, maxLines);
  let headEnd = lines.slice(0, shown).join('\n').length;
  let ellipsis = false;
  if (headEnd > maxChars) {
    headEnd = text.slice(0, maxChars).replace(/\s+$/, '').length;
    ellipsis = true;
    shown = text.slice(0, headEnd).split('\n').length;
  }
  return { text, headEnd, ellipsis, collapsed: true, hiddenLines: Math.max(0, total - shown), total };
}

/** The same preview as text (what shows collapsed in `head`). */
export function previewText(raw: string, maxLines: number, maxChars = maxLines * 200): TextPreview {
  const p = splitPreview(raw, maxLines, maxChars);
  const head = p.collapsed ? `${p.text.slice(0, p.headEnd)}${p.ellipsis ? '…' : ''}` : p.text;
  return { text: p.text, head, collapsed: p.collapsed, hiddenLines: p.hiddenLines, total: p.total };
}

/** Label of the button that expands: "… +12 lines" (or "… show all" when the cut was in a long line). */
export function moreLabel(hiddenLines: number): string {
  if (hiddenLines <= 0) return tr('… show all');
  return `… +${hiddenLines} ${hiddenLines === 1 ? tr('line') : tr('lines')}`;
}

/** "Bash(npm test)" -> highlighted name + arguments, as Claude Code shows it. */
export function splitToolTitle(title: string): { name: string; args: string } {
  const i = title.indexOf('(');
  if (i > 0 && title.endsWith(')') && !/\s/.test(title.slice(0, i))) return { name: title.slice(0, i), args: title.slice(i) };
  return { name: title, args: '' };
}

/** Show the tool's `input`? A command that already fits whole in the title isn't repeated below. */
export function showToolInput(tool: Pick<ToolEntry, 'title' | 'input' | 'inputKind'>): boolean {
  const input = tool.input?.trim();
  if (!input) return false;
  if ((tool.inputKind ?? 'text') === 'command' && !input.includes('\n') && tool.title.includes(input)) return false;
  return true;
}

export type DiffLineKind = 'add' | 'del' | 'hunk' | 'ctx';

export function diffLineKind(line: string): DiffLineKind {
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'del';
  if (line.startsWith('@@')) return 'hunk';
  return 'ctx';
}

/** Time of the entry for the tooltip: "14:30:05" today, "Oct 06, 14:30" on another day. */
export function entryTimeTitle(at: number, now: number): string {
  if (!Number.isFinite(at) || at <= 0) return '';
  return calendarDayDiff(at, now) === 0 ? formatClock(at) : formatDateTime(at);
}

/** Footer spinner frames of each tool. */
export function spinnerFrames(provider: Provider): readonly string[] {
  return isDefaultProvider({ provider }) ? SPINNER : CODEX_SPINNER;
}

/** Still symbol of the footer (no animation, or outside "working"). */
export function footerGlyph(kind: TerminalFooterKind, provider: Provider): string {
  if (kind === 'working') return isDefaultProvider({ provider }) ? '✻' : '•';
  return { waiting: '✋', shell: '⏳', idle: '○', ended: '■' }[kind];
}

export type TerminalFooterKind = 'working' | 'waiting' | 'shell' | 'idle' | 'ended';

export interface TerminalFooter {
  kind: TerminalFooterKind;
  text: string;
  /** Since when it has been in this state (for the time next to the text). */
  since?: number;
}

/** Footer status line, imitating Claude Code, from the live agent in the snapshot. */
export function terminalFooter(agent: AgentInfo | undefined, agents: readonly AgentInfo[], now: number): TerminalFooter {
  if (!agent || agent.status === 'offline') return { kind: 'ended', text: tr('Session ended') };
  if (agent.status === 'done') return { kind: 'ended', text: tr('Subagent done · session ended') };
  const wait = shellWaitIn(agent, agents, now);
  if (wait) {
    const label = wait.main?.label?.trim();
    const more = wait.jobs.length > 1 ? ` (+${wait.jobs.length - 1})` : '';
    return { kind: 'shell', text: label ? tr('Waiting on shell: {0}{1}', [label, more]) : tr('Waiting for the shell to finish'), since: wait.since };
  }
  switch (agent.status) {
    case 'working': {
      const act = agent.activity?.text?.trim().replace(/(?:…|\.{1,3})$/, '');
      return { kind: 'working', text: `${act || tr('Working')}…`, since: agent.statusSince };
    }
    case 'waiting': {
      const text = agent.waitingFor ? tr('Waiting on you: {0}', [agent.waitingFor]) : tr('Waiting on you');
      if (agent.permission) return { kind: 'waiting', text, since: agent.statusSince };
      // Without the request in Habblaud (the hook already handed it back to the session, the session opened without the
      // plugin or there was no page open when it arrived): the buttons don't come, so it says where to answer.
      if (agent.provider === 'copilot') return { kind: 'waiting', text: tr('{0} · answer in Copilot: approvals from the office are not available for Copilot', [text]), since: agent.statusSince };
      if (agent.provider === 'antigravity') return { kind: 'waiting', text: tr('{0} · answer in Antigravity: approvals from the office are not available for Antigravity', [text]), since: agent.statusSince };
      const hint =
        agent.provider === 'codex'
          ? tr("{0} · answer in Codex: this request didn't reach Habblaud or timed out", [text])
          : tr("{0} · answer in Claude Code: this request didn't reach Habblaud or timed out", [text]);
      return { kind: 'waiting', text: hint, since: agent.statusSince };
    }
    default:
      return { kind: 'idle', text: tr('Waiting for the next prompt') };
  }
}

// ---------------------------------------------------------------- rows (DOM)

type Fill = (target: HTMLElement, text: string) => void;

/** Creates the copy button of an entry (`what` = "prompt", "response", "command", "result"...). */
type Copier = (text: string, what: string) => HTMLElement;

const fillPlain: Fill = (target, text) => {
  target.textContent = text;
};

/** Diff: one line per element, with green (+) or red (-) background, as in Claude Code. */
const fillDiff: Fill = (target, text) => {
  const frag = document.createDocumentFragment();
  for (const line of text.split('\n')) frag.append(h('span', { class: `ui-term__dl is-${diffLineKind(line)}`, text: line || ' ' }));
  target.append(frag);
};

/** Blocks the search opens when it reaches a result hidden in them (collapsed previews, reasoning, details). */
const expandables = new WeakMap<Element, () => void>();

/** Opens the collapsed blocks that hide `el` inside `stop` (e.g. a search result in the "… +N lines"). */
function revealWithin(el: Element, stop: Element): void {
  let hidden = false;
  for (let n: Element | null = el; n && n !== stop; n = n.parentElement) {
    if ((n as HTMLElement).hidden) hidden = true;
    const open = expandables.get(n);
    // Only opens what hides the excerpt (a result already visible in the preview doesn't expand the block).
    if (open && hidden) {
      open();
      hidden = false;
    }
  }
}

/**
 * Text block that collapses when it is long, with "… +N lines" to expand (and "collapse" after). The whole text
 * stays in the DOM (the rest hidden), so the search finds and highlights what is collapsed.
 */
function collapsible(raw: string, maxLines: number, cls: string, fill: Fill = fillPlain): HTMLElement {
  const p = splitPreview(raw, maxLines);
  const body = h('div', { class: 'ui-term__pre' });
  const box = h('div', { class: cls }, body);
  if (!p.collapsed) {
    fill(body, p.text);
    return box;
  }
  // Diff: one line per element (blocks); the rest starts on the next line.
  const block = fill === fillDiff;
  const head = h(block ? 'div' : 'span', {});
  fill(head, p.text.slice(0, p.headEnd));
  const rest = h(block ? 'div' : 'span', { hidden: true });
  fill(rest, block ? p.text.slice(p.headEnd).replace(/^\n/, '') : p.text.slice(p.headEnd));
  const dots = p.ellipsis ? h('span', { class: 'ui-term__dots', text: '…', attrs: { 'aria-hidden': 'true' } }) : null;
  body.append(head, ...(dots ? [dots] : []), rest);
  let open = false;
  const more = h('button', { class: 'ui-term__more', type: 'button', attrs: { 'aria-expanded': 'false' } });
  const set = (v: boolean) => {
    open = v;
    rest.hidden = !open;
    if (dots) dots.hidden = open;
    setText(more, open ? tr('collapse') : moreLabel(p.hiddenLines));
    setAttr(more, 'aria-expanded', String(open));
    setTitle(more, open ? tr('Collapse') : tr('Show all ({0} {1})', [p.total, p.total === 1 ? tr('line') : tr('lines')]));
  };
  set(false);
  more.addEventListener('click', () => set(!open));
  expandables.set(box, () => {
    if (!open) set(true);
  });
  box.append(more);
  return box;
}

/** Text that expands on a click (reasoning, event detail). */
function expander(label: string, cls: string, detail: string, detailCls: string): HTMLElement {
  const body = h('div', { class: detailCls, text: detail, hidden: true });
  const btn = h('button', { class: cls, type: 'button', text: label, attrs: { 'aria-expanded': 'false' } });
  let open = false;
  const set = (v: boolean) => {
    open = v;
    body.hidden = !open;
    setAttr(btn, 'aria-expanded', String(open));
  };
  btn.addEventListener('click', () => set(!open));
  const wrap = h('div', { class: 'ui-term__exp' }, btn, body);
  expandables.set(wrap, () => set(true));
  return wrap;
}

function mark(text: string, extra = ''): HTMLElement {
  return h('span', { class: `ui-term__mark ${extra}`.trim(), text, attrs: { 'aria-hidden': 'true' } });
}

function row(kind: string, at: number, now: number, ...children: (Node | null)[]): HTMLElement {
  return h('div', { class: `ui-term__row ui-term__row--${kind}`, title: entryTimeTitle(at, now) }, ...children);
}

/** "  ⎿  result" (first lines, "… +N lines", the cut notice and the copy button). */
function resultBlock(r: ResultEntry, copy: Copier): HTMLElement {
  const out = h('div', { class: 'ui-term__out' });
  const text = r.text.replace(/\s+$/, '');
  if (text) out.append(collapsible(text, RESULT_PREVIEW_LINES, 'ui-term__res-text'));
  else out.append(h('span', { class: 'ui-term__empty', text: r.error ? tr('(error with no message)') : tr('(no output)'), attrs: { 'data-chrome': '' } }));
  if (r.truncated) out.append(h('span', { class: 'ui-term__cut', text: tr('(result truncated)'), attrs: { 'data-chrome': '' } }));
  const el = h('div', { class: `ui-term__result${r.error ? ' is-error' : ''}` }, h('span', { class: 'ui-term__elbow', text: '⎿', attrs: { 'aria-hidden': 'true' } }), out);
  if (text) el.append(copy(copyTextOf(r), tr('result')));
  return el;
}

function toolInput(t: ToolEntry): HTMLElement | null {
  if (!showToolInput(t)) return null;
  const kind = t.inputKind ?? 'text';
  const input = t.input!.replace(/\s+$/, '');
  if (kind === 'diff') return collapsible(input, INPUT_PREVIEW_LINES, 'ui-term__in ui-term__in--diff', fillDiff);
  if (kind === 'command') {
    const box = collapsible(input, INPUT_PREVIEW_LINES, 'ui-term__in ui-term__in--command');
    box.prepend(h('span', { class: 'ui-term__dollar', text: '$', attrs: { 'aria-hidden': 'true' } }));
    return box;
  }
  return collapsible(input, INPUT_PREVIEW_LINES, `ui-term__in ui-term__in--${kind === 'json' ? 'json' : 'text'}`);
}

interface ToolRefs {
  row: HTMLElement;
  slot: HTMLElement;
}

function toolRow(t: ToolEntry, now: number, copy: Copier): ToolRefs {
  const { name, args } = splitToolTitle(t.title);
  const title = h('div', { class: 'ui-term__title' }, h('strong', { text: name }), args ? document.createTextNode(args) : null);
  const input = toolInput(t);
  // Title + arguments with their own copy button (the command; with no arguments, the title).
  const what = t.inputKind === 'command' || t.tool === 'Bash' ? tr('command') : input ? tr('tool input') : tr('tool');
  const call = h('div', { class: 'ui-term__call' }, title, input, copy(copyTextOf(t), what));
  const slot = h('div', { class: 'ui-term__slot' });
  const el = row('tool', t.at, now, mark(DOT, 'ui-term__dot'), h('div', { class: 'ui-term__col' }, call, slot));
  el.classList.add('is-pending');
  return { row: el, slot };
}

function attachResult(refs: ToolRefs, r: ResultEntry, copy: Copier): void {
  refs.row.classList.remove('is-pending');
  refs.row.classList.toggle('is-error', !!r.error);
  refs.row.classList.toggle('is-ok', !r.error);
  refs.slot.replaceChildren(resultBlock(r, copy));
}

function entryRow(e: PlainEntry, now: number, copy: Copier): HTMLElement {
  switch (e.kind) {
    case 'user': {
      const el = row('user', e.at, now, mark('>'), h('div', { class: 'ui-term__col' }, collapsible(e.text, PROMPT_PREVIEW_LINES, 'ui-term__user-text')));
      el.append(copy(copyTextOf(e), 'prompt'));
      return el;
    }
    case 'assistant': {
      const body = h('div', { class: 'ui-term__col ui-md' });
      body.append(renderMarkdown(e.text));
      const el = row('assistant', e.at, now, mark(DOT, 'ui-term__dot'), body);
      el.append(copy(copyTextOf(e), tr('response')));
      return el;
    }
    case 'thinking': {
      const text = e.text?.trim();
      const content = text ? expander(tr('Thinking…'), 'ui-term__think', text, 'ui-term__think-text') : h('span', { class: 'ui-term__think', text: tr('Thinking…'), attrs: { 'data-chrome': '' } });
      return row('thinking', e.at, now, mark('✻'), h('div', { class: 'ui-term__col' }, content));
    }
    case 'system': {
      const text = h('span', { class: 'ui-term__sys-text', text: e.text });
      const col = h('div', { class: 'ui-term__col' }, text);
      if (e.detail?.trim()) col.append(expander(tr('details'), 'ui-term__sys-more', e.detail.trim(), 'ui-term__sys-detail'));
      const el = row('system', e.at, now, mark('※'), col);
      if (e.level === 'warn' || e.level === 'error') el.classList.add(`is-${e.level}`);
      return el;
    }
  }
}

// ---------------------------------------------------------------- window

/** What the rest of the interface (drawer, shortcuts, history) uses from the terminal. */
export interface TerminalControl {
  /** Agent with the terminal open (null = closed or showing a history session). */
  readonly agentId: string | null;
  open(agentId: string, opener?: HTMLElement | null): void;
  /** Opens a history session: the transcript's conversation or, if it is still open, the agent's live terminal. */
  openSession(session: RecentSession, opener?: HTMLElement | null): void;
  close(): void;
  toggle(agentId: string, opener?: HTMLElement | null): void;
}

type ConnState = 'connecting' | 'open' | 'reconnecting' | 'failed';

/** Current search result: the `index`-th highlight of row `key`. */
interface SearchRef {
  key: string;
  index: number;
}

const NO_FINALS: ReadonlySet<string> = new Set();

export class TerminalPanel implements UiComponent, TerminalControl {
  readonly el: HTMLElement;
  private id: string | null = null;
  /** History session open in the panel (null = an agent's terminal). */
  private session: RecentSession | null = null;
  private last: AgentInfo | null = null;
  private source: EventSource | null = null;
  private opener: HTMLElement | null = null;
  private conn: ConnState = 'connecting';
  /** Already received an `init` from this connection (or from an earlier one, on the same agent). */
  private loaded = false;
  private truncated = false;
  private log = new TerminalLog();
  private rows = new Map<string, HTMLElement>();
  private tools = new Map<string, ToolRefs>();
  /** Stuck to the end: new messages scroll the screen. */
  private follow = true;
  /** Items that arrived while the user was reading up above. */
  private unread = 0;
  private spinTimer: ReturnType<typeof setInterval> | null = null;
  private spinFrame = 0;
  /** Time of the most recent entry (the footer of a resumed session follows it). */
  private lastEntryAt = 0;

  private filter: TerminalFilter = 'all';
  private filterBtns: HTMLButtonElement[] = [];
  /** Rows that show with the current filter. */
  private visibleRows = 0;

  private searchOpen = false;
  /** Search term already folded (lowercase, no accents); '' = no search. */
  private folded = '';
  /** Highlights of each row (including the ones hidden by the filter, which don't enter the count). */
  private hits = new Map<string, HTMLElement[]>();
  private current: SearchRef | null = null;
  private currentEl: HTMLElement | null = null;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;

  private kindEl: HTMLElement;
  private accEl: HTMLElement;
  private nameEl: HTMLElement;
  /** "Codex" badge (Codex session). */
  private provEl: HTMLElement;
  /** Spinner frames of the open session (Claude Code or Codex). */
  private frames: readonly string[] = SPINNER;
  private roleEl: HTMLElement;
  private roomEl: HTMLElement;
  private reconnEl: HTMLElement;
  private findBtn: HTMLButtonElement;
  private alertEl: HTMLElement;
  private alertText: HTMLElement;
  private searchBox: HTMLElement;
  private searchInput: HTMLInputElement;
  private countEl: HTMLElement;
  private scroll: HTMLElement;
  private list: HTMLElement;
  private note: HTMLElement;
  private placeholder: HTMLElement;
  private newBtn: HTMLButtonElement;
  private status: HTMLElement;
  private glyph: HTMLElement;
  private statusText: HTMLElement;
  private statusTime: HTMLElement;
  /** "Take over here" and "End" (interactive terminal on) and the tabs of the project's agents. */
  private actions: TermActions | null;
  private tabs: TermTabs;
  private movable: Movable;
  /** Footer message box (only the live session of a main agent). */
  private composer: MessageComposer;

  constructor(
    private ctx: UiContext,
    pty?: PtyControl,
  ) {
    this.actions = pty ? new TermActions(ctx, pty, true) : null;
    this.tabs = new TermTabs(ctx);
    const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
    const findKey = mac ? '⌘F' : 'Ctrl+F';
    const icon = h('span', { class: 'ui-term__icon', attrs: { 'aria-hidden': 'true' } });
    icon.innerHTML = ICONS.terminal;
    this.kindEl = h('span', { class: 'ui-term__kind', text: 'terminal' });
    this.accEl = createAccountChip('sm');
    this.accEl.hidden = true;
    this.nameEl = h('strong', { class: 'ui-term__name' });
    this.provEl = createProviderTag('ui-prov--xs');
    this.roleEl = h('span', { class: 'ui-role' });
    this.roomEl = h('span', { class: 'ui-term__room' });
    this.reconnEl = h('span', { class: 'ui-term__reconn', text: tr('reconnecting…'), hidden: true, role: 'status' });
    this.findBtn = iconButton(ICONS.search, tr('Search the conversation ({0})', [findKey]), () => this.toggleSearch(), 'ui-icon-btn--sm ui-term__find');
    setAttr(this.findBtn, 'aria-expanded', 'false');
    const close = iconButton(ICONS.close, tr('Close terminal (Esc)'), () => this.close(), 'ui-icon-btn--sm ui-term__close');
    const bar = h(
      'div',
      { class: 'ui-term__bar' },
      icon,
      this.kindEl,
      h('div', { class: 'ui-term__who' }, this.accEl, this.nameEl, this.provEl, this.roleEl, this.roomEl),
      this.reconnEl,
      this.findBtn,
      ...(this.actions ? [this.actions.el] : []),
      maximizeButton(() => this.movable),
      close,
    );

    // Toolbar: filter (segmented) and the search, which shows with Ctrl/⌘+F or the magnifier.
    const filters = h('div', { class: 'ui-seg ui-term__filter', role: 'radiogroup', attrs: { 'aria-label': tr('Filter the conversation') } });
    for (const [value, text, hint] of TERMINAL_FILTERS) {
      const b = h('button', { class: 'ui-seg__opt', type: 'button', role: 'radio', text, title: hint, attrs: { 'aria-checked': 'false' } });
      b.addEventListener('click', () => this.setFilter(value));
      b.addEventListener('keydown', (e) => this.filterKey(e, value));
      this.filterBtns.push(b);
      filters.append(b);
    }
    const searchIcon = h('span', { class: 'ui-term__search-icon', attrs: { 'aria-hidden': 'true' } });
    searchIcon.innerHTML = ICONS.search;
    this.searchInput = h('input', {
      class: 'ui-term__search-input',
      type: 'text',
      attrs: { placeholder: tr('Search the conversation'), 'aria-label': tr('Search the conversation'), autocomplete: 'off', spellcheck: 'false', enterkeyhint: 'search' },
    });
    this.searchInput.addEventListener('input', () => this.scheduleSearch());
    this.searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.go(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.closeSearch(true);
      }
    });
    this.countEl = h('span', { class: 'ui-term__count', attrs: { 'aria-live': 'polite' } });
    this.searchBox = h(
      'div',
      { class: 'ui-term__search', role: 'search', hidden: true },
      searchIcon,
      this.searchInput,
      this.countEl,
      iconButton(ICONS.chevronUp, tr('Previous result (Shift+Enter)'), () => this.go(-1), 'ui-icon-btn--sm ui-term__step'),
      iconButton(ICONS.chevronDown, tr('Next result (Enter)'), () => this.go(1), 'ui-icon-btn--sm ui-term__step'),
      iconButton(ICONS.close, tr('Close search (Esc)'), () => this.closeSearch(true), 'ui-icon-btn--sm ui-term__step'),
    );
    const tools = h('div', { class: 'ui-term__tools' }, filters, this.searchBox);

    const retry = h('button', { class: 'ui-btn ui-btn--sm', type: 'button', text: tr('Try again'), on: { click: () => this.connect() } });
    this.alertText = h('span', { class: 'ui-term__alert-text', text: OPEN_ERROR });
    this.alertEl = h('div', { class: 'ui-term__alert', role: 'alert', hidden: true }, this.alertText, retry);
    this.note = h('p', { class: 'ui-term__note', text: tr('Earlier conversation not loaded'), hidden: true });
    this.list = h('div', { class: 'ui-term__list' });
    this.placeholder = h('p', { class: 'ui-term__placeholder' });
    this.scroll = h('div', { class: 'ui-term__scroll', tabIndex: 0, attrs: { 'aria-label': tr('Session conversation') } }, this.note, this.list, this.placeholder);
    this.scroll.addEventListener('scroll', () => this.onScroll(), { passive: true });
    this.newBtn = h('button', { class: 'ui-term__new', type: 'button', hidden: true, on: { click: () => this.jumpToEnd() } });

    this.glyph = h('span', { class: 'ui-term__glyph', attrs: { 'aria-hidden': 'true' } });
    this.statusText = h('span', { class: 'ui-term__status-text' });
    this.statusTime = h('span', { class: 'ui-term__status-time' });
    this.status = h('p', { class: 'ui-term__status' }, this.glyph, this.statusText, this.statusTime);
    // Esc in the box returns the focus to the conversation (the next one closes the terminal).
    this.composer = new MessageComposer(ctx, 'terminal', { onEscape: () => this.focusLog() });

    this.el = h(
      'section',
      { class: 'ui-term', role: 'dialog', hidden: true, tabIndex: -1, attrs: { 'aria-label': tr('Terminal') } },
      bar,
      this.tabs.el,
      tools,
      h('div', { class: 'ui-term__body' }, this.alertEl, this.scroll, this.newBtn),
      h('div', { class: 'ui-term__foot' }, this.status, this.composer.el),
    );
    this.el.addEventListener('keydown', (e) => this.onKey(e));
    // Dragging by the bar detaches the window (ui/movable.ts).
    this.movable = new Movable(this.el, bar, { key: 'habblaud.move.term', enabled: () => !ctx.isNarrow() });
    this.renderFilter();
    // Window resized: whoever is at the end keeps seeing the end.
    if (typeof ResizeObserver === 'function') new ResizeObserver(() => this.follow && this.scrollToEnd()).observe(this.scroll);
  }

  get agentId(): string | null {
    return this.session ? null : this.id;
  }

  get isOpen(): boolean {
    return this.id !== null;
  }

  open(agentId: string, opener: HTMLElement | null = activeElement()): void {
    this.start(agentId, null, opener);
  }

  openSession(session: RecentSession, opener: HTMLElement | null = activeElement()): void {
    // Still open and in the office: the agent's live terminal (with status in the footer).
    if (session.open && session.agentId && this.ctx.agent(session.agentId)) return this.open(session.agentId, opener);
    this.start(sessionKey(session.account, session.sessionId), session, opener);
  }

  close(): void {
    if (this.id === null) return;
    this.disconnect();
    this.stopSpinner();
    this.closeSearch(false);
    const hadFocus = this.el.contains(document.activeElement) || document.activeElement === document.body;
    this.id = null;
    this.session = null;
    this.last = null;
    this.el.hidden = true;
    this.clear();
    const opener = this.opener;
    this.opener = null;
    if (hadFocus && opener?.isConnected) opener.focus({ preventScroll: true });
    this.ctx.invalidate();
  }

  toggle(agentId: string, opener: HTMLElement | null = activeElement()): void {
    if (this.agentId === agentId) this.close();
    else this.open(agentId, opener);
  }

  /** Esc: the first closes the search; the next, the terminal. Returns false if nothing was open. */
  escape(): boolean {
    if (this.id === null) return false;
    if (this.searchOpen) this.closeSearch(this.el.contains(document.activeElement));
    else this.close();
    return true;
  }

  render(): void {
    if (this.id === null) return;
    if (this.session) this.renderSessionHead(this.session);
    else this.renderAgentHead();
    const live = this.session ? null : (this.ctx.agent(this.id) ?? null);
    this.actions?.render(live);
    this.tabs.render(live ? live.id : null);
    this.renderFooter();
    this.renderState();
    // Messages only for the live session (in the history, the box says the session has ended).
    this.composer.render(this.session ? undefined : this.ctx.agent(this.id), this.id);
  }

  /** Opens the panel on a new conversation (agent or history session); the same conversation only gets the focus. */
  private start(id: string, session: RecentSession | null, opener: HTMLElement | null): void {
    if (opener && !this.el.contains(opener)) this.opener = opener;
    if (this.id === id) {
      this.focusLog();
      return;
    }
    // One terminal at a time: opening another replaces the current one (the search and the filter still apply).
    this.disconnect();
    this.clear();
    this.id = id;
    this.session = session;
    this.last = session ? null : (this.ctx.agent(id) ?? null);
    this.loaded = false;
    this.truncated = false;
    this.follow = true;
    this.unread = 0;
    this.lastEntryAt = 0;
    if (this.el.hidden) this.movable.restore();
    this.el.hidden = false;
    this.el.classList.toggle('is-session', !!session);
    this.connect();
    this.render();
    this.focusLog();
    this.ctx.invalidate();
  }

  private renderAgentHead(): void {
    const live = this.ctx.agent(this.id!);
    if (live) this.last = live;
    const a = this.last;
    const name = a?.name ?? tr('Agent');
    setText(this.kindEl, 'terminal');
    setHidden(this.accEl, true);
    setText(this.nameEl, name);
    setTitle(this.nameEl, '');
    updateProviderTag(this.provEl, providerOf(a));
    setText(this.roleEl, a ? roleLabel(a) : '');
    setHidden(this.roleEl, !a);
    if (a) setVariant(this.roleEl, 'ui-role--', a.kind);
    const room = a ? this.ctx.store.room(a.roomId) : undefined;
    setText(this.roomEl, room ? tr('room {0}', [room.name]) : '');
    setTitle(this.roomEl, room?.path ?? '');
    setHidden(this.roomEl, !room);
    setAttr(this.el, 'aria-label', tr("{0}'s terminal", [name]));
    this.el.classList.toggle('is-gone', !live);
  }

  /** History session: account, title, project and the start date. */
  private renderSessionHead(s: RecentSession): void {
    const title = s.title?.trim() || tr('Untitled session');
    setText(this.kindEl, tr('history'));
    updateAccountChip(this.accEl, this.ctx.account(s.account), s.account, s.provider);
    setHidden(this.accEl, false);
    setText(this.nameEl, title);
    setTitle(this.nameEl, title);
    updateProviderTag(this.provEl, providerOf(s));
    setHidden(this.roleEl, true);
    setText(this.roomEl, `${sessionProjectName(s)} · ${formatDateTime(s.firstAt ?? s.lastAt)}`);
    setTitle(this.roomEl, s.project ?? s.projectDir);
    setHidden(this.roomEl, false);
    setAttr(this.el, 'aria-label', tr('Session {0} terminal', [title]));
    this.el.classList.remove('is-gone');
  }

  private onKey(e: KeyboardEvent): void {
    if (e.defaultPrevented) return;
    const mod = (e.ctrlKey || e.metaKey) && !e.altKey;
    const key = e.key.toLowerCase();
    // Ctrl/⌘+F with the terminal in focus searches the conversation (outside it, it is still the browser's search).
    if (mod && !e.shiftKey && key === 'f') {
      e.preventDefault();
      e.stopPropagation();
      this.openSearch();
      return;
    }
    if (mod && key === 'g' && this.searchOpen) {
      e.preventDefault();
      this.go(e.shiftKey ? -1 : 1);
      return;
    }
    if (e.key !== 'Escape' || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    this.escape();
  }

  // ---------------------------------------------------------------- stream

  private connect(): void {
    this.disconnect();
    const id = this.id;
    if (id === null) return;
    if (this.noStream()) {
      // Antigravity: nothing to stream; the head (title, folder, time) is the summary.
      this.conn = 'open';
      this.loaded = true;
      this.renderState();
      return;
    }
    this.conn = 'connecting';
    let es: EventSource;
    try {
      es = new EventSource(this.session ? sessionTerminalUrl(this.session.account, this.session.sessionId) : terminalUrl(id));
    } catch {
      this.conn = 'failed';
      this.renderState();
      return;
    }
    this.source = es;
    es.addEventListener('open', () => {
      if (this.source !== es) return;
      this.conn = 'open';
      this.renderState();
    });
    es.addEventListener('init', (ev) => {
      if (this.source !== es) return;
      const data = parseInit((ev as MessageEvent).data);
      if (data) this.onInit(data);
    });
    es.addEventListener('append', (ev) => {
      if (this.source !== es) return;
      const entries = parseAppend((ev as MessageEvent).data);
      if (entries.length) this.ingest(entries, false);
    });
    es.addEventListener('error', () => {
      if (this.source !== es) return;
      // Closed = the server refused (403/404/429) or the browser gave up; otherwise, it tries to reconnect by itself.
      if (es.readyState === ES_CLOSED) {
        es.close();
        this.source = null;
        this.conn = 'failed';
      } else {
        this.conn = 'reconnecting';
      }
      this.renderState();
    });
    this.renderState();
  }

  private disconnect(): void {
    this.source?.close();
    this.source = null;
  }

  /** The open conversation has no text transcript to stream (Antigravity). */
  private noStream(): boolean {
    return providerOf(this.session ?? this.last) === 'antigravity';
  }

  private onInit(data: TerminalInit): void {
    // Reconnection with the user reading up above: tries to keep the same entry in the same place.
    const anchor = this.follow ? null : this.captureAnchor();
    this.clear();
    this.conn = 'open';
    this.loaded = true;
    this.truncated = data.truncated;
    this.unread = 0;
    this.ingest(data.entries, true);
    // The conversation was rebuilt: the search redoes the highlights (keeping the current result, if it still exists).
    if (this.folded) this.runSearch(false);
    const target = anchor ? this.rows.get(anchor.key) : undefined;
    if (anchor && target) this.scroll.scrollTop = target.offsetTop - anchor.offset;
    else {
      this.follow = true;
      this.scrollToEnd();
    }
    this.renderState();
  }

  /** Applies a batch: creates the new rows in a fragment, joins results and discards the oldest rows. */
  private ingest(entries: readonly TerminalEntry[], initial: boolean): void {
    for (const e of entries) if (e.at > this.lastEntryAt) this.lastEntryAt = e.at;
    const batch = this.log.push(entries);
    const evicted = this.log.trim(TERMINAL_DOM_LIMIT);
    if (evicted.length) {
      const before = this.follow ? 0 : this.scroll.scrollHeight;
      for (const key of evicted) {
        this.rows.get(key)?.remove();
        this.rows.delete(key);
        this.tools.delete(key);
        this.hits.delete(key);
        if (this.current?.key === key) this.current = null;
      }
      // Reading up above: compensates for the height that left the top so the text doesn't jump.
      if (!this.follow) this.scroll.scrollTop -= before - this.scroll.scrollHeight;
    }
    const touched: string[] = [];
    for (const { toolKey: key, result } of batch.attached) {
      const refs = this.tools.get(key);
      if (!refs) continue;
      attachResult(refs, result, this.copier);
      touched.push(key);
    }
    const gone = new Set(evicted);
    const now = this.ctx.now();
    const frag = document.createDocumentFragment();
    let added = 0;
    for (const item of batch.added) {
      if (gone.has(item.key)) continue;
      const el = this.buildRow(item, now);
      el.dataset.key = item.key;
      this.rows.set(item.key, el);
      frag.append(el);
      touched.push(item.key);
      added++;
    }
    this.list.append(frag);
    this.applyFilter();
    // The search still applies: highlights what arrived (without changing the current result).
    if (!initial && this.folded) this.refreshHits(touched);
    if (!initial) {
      if (this.follow) this.scrollToEnd();
      else this.unread += added + batch.attached.length;
      this.renderState();
    }
  }

  private buildRow(item: TerminalItem, now: number): HTMLElement {
    if (item.type === 'entry') return entryRow(item.entry, now, this.copier);
    if (item.type === 'orphan') {
      const el = row('orphan', item.result.at, now, mark(''), h('div', { class: 'ui-term__col' }, resultBlock(item.result, this.copier)));
      if (!el.title) el.title = tr('Result from an earlier tool');
      return el;
    }
    const refs = toolRow(item.tool, now, this.copier);
    this.tools.set(item.key, refs);
    if (item.result) attachResult(refs, item.result, this.copier);
    return refs.row;
  }

  private clear(): void {
    this.log.reset();
    this.rows.clear();
    this.tools.clear();
    this.hits.clear();
    this.current = null;
    this.currentEl = null;
    this.visibleRows = 0;
    this.list.replaceChildren();
  }

  // ---------------------------------------------------------------- copy

  /** Discreet button (shows on hover or on focus) that copies an entry's text and confirms with "Copied". */
  private copier: Copier = (text, what) => {
    const label = tr('Copy {0}', [what]);
    const icon = h('span', { class: 'ui-term__copy-icon', attrs: { 'aria-hidden': 'true' } });
    icon.innerHTML = ICONS.copy;
    const done = h('span', { class: 'ui-term__copy-done', text: tr('Copied') });
    const btn = h('button', { class: 'ui-term__copy', type: 'button', title: label, attrs: { 'aria-label': label } }, icon, done);
    let timer: ReturnType<typeof setTimeout> | null = null;
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const ok = await copyText(text);
      btn.classList.toggle('is-done', ok);
      btn.classList.toggle('is-fail', !ok);
      icon.innerHTML = ok ? ICONS.check : ICONS.copy;
      setText(done, ok ? tr('Copied') : tr("Couldn't copy"));
      setTitle(btn, ok ? tr('Copied') : tr("Couldn't copy"));
      this.ctx.announce(ok ? tr('Copied.') : tr("Couldn't copy."));
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        btn.classList.remove('is-done', 'is-fail');
        icon.innerHTML = ICONS.copy;
        setText(done, tr('Copied'));
        setTitle(btn, label);
      }, COPIED_MS);
    });
    return btn;
  };

  // ---------------------------------------------------------------- filter

  private setFilter(f: TerminalFilter): void {
    if (f === this.filter) return;
    this.filter = f;
    this.renderFilter();
    this.applyFilter();
    // The current result may have disappeared with the filter.
    if (this.folded) {
      this.markCurrent(false);
      this.renderSearch();
    }
    if (this.follow) this.scrollToEnd();
    this.renderState();
  }

  /** Arrows between the filter options (radiogroup pattern). */
  private filterKey(e: KeyboardEvent, value: TerminalFilter): void {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    e.stopPropagation();
    const i = TERMINAL_FILTERS.findIndex(([v]) => v === value);
    const n = TERMINAL_FILTERS.length;
    const next = (i + (e.key === 'ArrowRight' ? 1 : n - 1)) % n;
    this.setFilter(TERMINAL_FILTERS[next][0]);
    this.filterBtns[next].focus();
  }

  private renderFilter(): void {
    TERMINAL_FILTERS.forEach(([value], i) => {
      const on = value === this.filter;
      setAttr(this.filterBtns[i], 'aria-checked', String(on));
      this.filterBtns[i].tabIndex = on ? 0 : -1;
    });
  }

  /** Shows or hides each row according to the filter ("Prompts only" depends on what comes after each response). */
  private applyFilter(): void {
    const finals = this.filter === 'prompts' ? finalAnswerKeys(this.log.values()) : NO_FINALS;
    let visible = 0;
    for (const item of this.log.values()) {
      const el = this.rows.get(item.key);
      if (!el) continue;
      const show = itemVisible(item, this.filter, finals);
      el.classList.toggle('is-filtered', !show);
      if (show) visible++;
    }
    this.visibleRows = visible;
  }

  // ---------------------------------------------------------------- search

  private toggleSearch(): void {
    if (this.searchOpen) this.closeSearch(true);
    else this.openSearch();
  }

  private openSearch(): void {
    if (this.id === null) return;
    const wasOpen = this.searchOpen;
    this.searchOpen = true;
    setHidden(this.searchBox, false);
    setAttr(this.findBtn, 'aria-expanded', 'true');
    this.findBtn.classList.add('is-on');
    this.searchInput.focus();
    this.searchInput.select();
    // Reopened with the previous term: highlights again.
    if (!wasOpen && this.searchInput.value.trim()) this.runSearch(true);
    else this.renderSearch();
  }

  private closeSearch(focusLog: boolean): void {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = null;
    if (!this.searchOpen) return;
    this.searchOpen = false;
    setHidden(this.searchBox, true);
    setAttr(this.findBtn, 'aria-expanded', 'false');
    this.findBtn.classList.remove('is-on');
    this.runSearch(false);
    if (focusLog) this.focusLog();
  }

  private scheduleSearch(): void {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => this.runSearch(true), SEARCH_DEBOUNCE_MS);
  }

  /** Pending search (the user pressed Enter right after typing): runs now. */
  private flushSearch(): void {
    if (!this.searchTimer) return;
    clearTimeout(this.searchTimer);
    this.runSearch(true);
  }

  /**
   * Redoes all the highlights. `reset` = new term: the current result becomes the first one starting from what is
   * on screen; otherwise, keeps the current one (if it still exists).
   */
  private runSearch(reset: boolean): void {
    this.searchTimer = null;
    const folded = this.searchOpen ? foldQuery(this.searchInput.value) : '';
    for (const spans of this.hits.values()) clearHits(spans);
    this.hits.clear();
    this.currentEl = null;
    const prev = this.current;
    this.current = null;
    this.folded = folded;
    if (folded) {
      for (const [key, el] of this.rows) {
        const spans = highlightHits(el, folded);
        if (spans.length) this.hits.set(key, spans);
      }
      this.current = reset ? this.firstHitInView() : prev;
      this.markCurrent(reset);
    }
    this.renderSearch();
  }

  /** Highlights of new or changed rows (a result that arrived), without touching the current result. */
  private refreshHits(keys: readonly string[]): void {
    for (const key of keys) {
      const old = this.hits.get(key);
      if (old) clearHits(old);
      this.hits.delete(key);
      const el = this.rows.get(key);
      const spans = el ? highlightHits(el, this.folded) : [];
      if (spans.length) this.hits.set(key, spans);
    }
    this.markCurrent(false);
    this.renderSearch();
  }

  /** [row, number of highlights] of the visible rows, in screen order. */
  private visibleCounts(): [string, number][] {
    const out: [string, number][] = [];
    for (const [key, el] of this.rows) {
      const spans = this.hits.get(key);
      if (spans && !el.classList.contains('is-filtered')) out.push([key, spans.length]);
    }
    return out;
  }

  /** The first visible result starting from the top of the screen (or the first of all, if there is none below). */
  private firstHitInView(): SearchRef | null {
    const top = this.scroll.getBoundingClientRect().top;
    let first: SearchRef | null = null;
    for (const [key] of this.visibleCounts()) {
      first ??= { key, index: 0 };
      if (this.rows.get(key)!.getBoundingClientRect().bottom < top) continue;
      const i = this.hits.get(key)!.findIndex((s) => s.getBoundingClientRect().bottom >= top);
      if (i >= 0) return { key, index: i };
    }
    return first;
  }

  /** Next (1) or previous (-1) result: opens the collapsed blocks that hide it and scrolls to it. */
  private go(dir: 1 | -1): void {
    if (!this.searchOpen) return this.openSearch();
    this.flushSearch();
    const counts = this.visibleCounts();
    const total = counts.reduce((n, [, c]) => n + c, 0);
    if (!total) return;
    this.current = refAt(counts, stepMatch(globalIndex(counts, this.current), total, dir));
    this.markCurrent(true);
    this.renderSearch(counts);
  }

  /** Marks the current result (gone if the row left or was hidden by the filter); with `scroll`, goes to it. */
  private markCurrent(scroll: boolean): void {
    this.currentEl?.classList.remove('is-current');
    this.currentEl = null;
    const ref = this.current;
    if (!ref) return;
    const el = this.rows.get(ref.key);
    const spans = this.hits.get(ref.key);
    if (!el || !spans?.length || el.classList.contains('is-filtered')) {
      this.current = null;
      return;
    }
    const index = Math.min(ref.index, spans.length - 1);
    const span = spans[index];
    this.current = { key: ref.key, index };
    revealWithin(span, el);
    span.classList.add('is-current');
    this.currentEl = span;
    if (scroll) this.scrollToHit(span);
  }

  private scrollToHit(span: HTMLElement): void {
    const r = span.getBoundingClientRect();
    const c = this.scroll.getBoundingClientRect();
    if (r.top < c.top + 8 || r.bottom > c.bottom - 8) this.scroll.scrollTop += r.top - c.top - (c.height - r.height) / 2;
    // Left the end to read the result: new messages don't pull the screen back.
    this.follow = this.distanceToEnd() <= STICK_PX;
    this.renderNewButton();
  }

  private renderSearch(counts = this.visibleCounts()): void {
    const total = counts.reduce((n, [, c]) => n + c, 0);
    const active = this.searchOpen && !!this.folded;
    setText(this.countEl, active ? searchCounter(globalIndex(counts, this.current), total) : '');
    setTitle(this.countEl, active ? (total ? `${total} ${total === 1 ? tr('result') : tr('results')}` : tr('No results')) : '');
    this.searchBox.classList.toggle('is-miss', active && total === 0);
  }

  // ---------------------------------------------------------------- scrolling

  private distanceToEnd(): number {
    const s = this.scroll;
    return s.scrollHeight - s.scrollTop - s.clientHeight;
  }

  private onScroll(): void {
    const atEnd = this.distanceToEnd() <= STICK_PX;
    if (atEnd === this.follow) return;
    this.follow = atEnd;
    if (atEnd) this.unread = 0;
    this.renderNewButton();
  }

  private scrollToEnd(): void {
    this.scroll.scrollTop = this.scroll.scrollHeight;
  }

  private jumpToEnd(): void {
    this.follow = true;
    this.unread = 0;
    this.scrollToEnd();
    this.renderNewButton();
  }

  private captureAnchor(): { key: string; offset: number } | null {
    const top = this.scroll.scrollTop;
    for (const [key, el] of this.rows) {
      if (el.classList.contains('is-filtered')) continue;
      if (el.offsetTop + el.offsetHeight > top) return { key, offset: el.offsetTop - top };
    }
    return null;
  }

  private focusLog(): void {
    this.scroll.focus({ preventScroll: true });
  }

  // ---------------------------------------------------------------- state and footer

  private renderState(): void {
    setHidden(this.reconnEl, this.conn !== 'reconnecting');
    setHidden(this.alertEl, this.conn !== 'failed');
    setText(this.alertText, this.session ? SESSION_OPEN_ERROR : OPEN_ERROR);
    setHidden(this.note, !(this.loaded && this.truncated));
    const empty = this.rows.size === 0;
    const filteredOut = !empty && this.visibleRows === 0;
    setHidden(this.placeholder, !(empty || filteredOut) || this.conn === 'failed');
    if (this.noStream()) setText(this.placeholder, ANTIGRAVITY_NO_TERMINAL);
    else if (filteredOut) setText(this.placeholder, tr('Nothing to show with this filter.'));
    else if (empty) setText(this.placeholder, !this.loaded ? tr('Opening the terminal…') : this.session ? tr('No messages in this session.') : tr('No messages in this session yet.'));
    this.renderNewButton();
  }

  private renderNewButton(): void {
    setHidden(this.newBtn, this.follow || this.visibleRows === 0);
    setText(this.newBtn, this.unread > 0 ? tr('↓ New messages') : tr('↓ Jump to the end'));
  }

  private renderFooter(): void {
    if (this.id === null) return;
    const now = this.ctx.now();
    if (this.session) {
      // History session: time of the last activity (the transcript may have grown since the listing).
      const at = Math.max(this.session.lastAt, this.lastEntryAt);
      const text = sessionEndedText(at, now);
      this.stopSpinner();
      setVariant(this.status, 'is-', 'ended');
      setText(this.statusText, text);
      setTitle(this.status, `${text} (${formatDateTime(at)})`);
      setText(this.statusTime, '');
      setHidden(this.statusTime, true);
      setText(this.glyph, '■');
      return;
    }
    const agent = this.ctx.agent(this.id);
    const provider = providerOf(agent ?? this.last);
    this.frames = spinnerFrames(provider);
    const f = terminalFooter(agent, this.ctx.store.snapshot?.agents ?? [], now);
    setVariant(this.status, 'is-', f.kind);
    setText(this.statusText, f.text);
    setTitle(this.status, f.text);
    let time = '';
    if (f.since !== undefined) {
      const ms = Math.max(0, now - f.since);
      if (f.kind === 'working') time = `(${formatDuration(ms)})`;
      else if (f.kind === 'shell') time = formatElapsed(ms);
      else if (f.kind === 'waiting') time = relativeTime(f.since, now);
    }
    setText(this.statusTime, time);
    setHidden(this.statusTime, !time);
    if (f.kind === 'working' && !prefersReducedMotion()) this.startSpinner();
    else {
      this.stopSpinner();
      setText(this.glyph, footerGlyph(f.kind, provider));
    }
  }

  private startSpinner(): void {
    if (this.spinTimer) return;
    setText(this.glyph, this.frames[this.spinFrame % this.frames.length]);
    this.spinTimer = setInterval(() => {
      this.spinFrame = (this.spinFrame + 1) % (this.frames.length * 8);
      setText(this.glyph, this.frames[this.spinFrame % this.frames.length]);
      // The time next to the text advances every ~1 s, even without a new snapshot.
      if (this.spinFrame % 8 === 0) this.renderFooter();
    }, SPINNER_MS);
  }

  private stopSpinner(): void {
    if (this.spinTimer) clearInterval(this.spinTimer);
    this.spinTimer = null;
  }
}

function activeElement(): HTMLElement | null {
  return typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null;
}
