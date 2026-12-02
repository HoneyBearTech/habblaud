// Session history (popover opened by the top bar button): the sessions of the last 7 days from all
// accounts (GET /api/sessions/recent), grouped by day, with search by title, project or account. Clicking opens the
// conversation in the terminal ("session ended" mode); a session that is still open opens the agent's live
// terminal. It only exists with the terminal on (local access). The grouping, the search and the validation of the
// response are pure and tested in ui/history.test.ts; the assembly uses only textContent. Codex sessions come with
// the "Codex" badge and the search finds "codex".
import { access } from '../net/access';
import type { RecentSession } from '../../../shared/types';
import type { UiComponent, UiContext } from './context';
import { h, iconButton, setAttr, setHidden, setText, setTitle } from './dom';
import { calendarDayDiff, formatClock, formatDateTime, normalizeSearch, plural, shortPath } from './format';
import { ICONS } from './icons';
import { isAntigravity, isCopilot, isDefaultProvider, PROVIDER_NAME, providerOf } from './provider';
import { sessionProjectName, TERMINAL_UNAVAILABLE_HINT, type TerminalControl } from './terminal';
import { createAccountChip, updateAccountChip } from './widgets';
import { intlLocale, tr } from '../../../shared/i18n';

export const HISTORY_URL = '/api/sessions/recent';
/** Closed (click outside) so recently that the same click on the button must not reopen it. */
const REOPEN_GUARD_MS = 250;

const weekdayDateFmt = new Intl.DateTimeFormat(intlLocale(), { weekday: 'short', day: '2-digit', month: 'short' });

// ---------------------------------------------------------------- model (pure)

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** Valid sessions from the /api/sessions/recent response (the rest is ignored), from most recent to oldest. */
export function parseRecentSessions(raw: unknown): RecentSession[] {
  const list = raw && typeof raw === 'object' ? (raw as { sessions?: unknown }).sessions : undefined;
  if (!Array.isArray(list)) return [];
  const out: RecentSession[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const account = str(o.account);
    const sessionId = str(o.sessionId);
    const lastAt = num(o.lastAt);
    if (!account || !sessionId || lastAt === undefined) continue;
    const s: RecentSession = { account, sessionId, projectDir: str(o.projectDir) ?? '', lastAt, size: num(o.size) ?? 0, open: o.open === true };
    const project = str(o.project);
    const title = str(o.title);
    const firstAt = num(o.firstAt);
    const agentId = str(o.agentId);
    // Absent = Claude Code (it never writes 'claude').
    if (o.provider === 'codex' || o.provider === 'copilot' || o.provider === 'antigravity') s.provider = o.provider;
    if (project) s.project = project;
    if (title) s.title = title;
    if (firstAt !== undefined) s.firstAt = firstAt;
    if (s.open && agentId) s.agentId = agentId;
    out.push(s);
  }
  return out.sort((a, b) => b.lastAt - a.lastAt);
}

/**
 * History search: title, project (name or path), account name/letter and the tool ("codex"), ignoring
 * case and accents.
 */
export function filterSessions(list: readonly RecentSession[], query: string, accountLabel: (id: string) => string = (id) => id): RecentSession[] {
  const terms = normalizeSearch(query).split(/\s+/).filter(Boolean);
  if (!terms.length) return list.slice();
  return list.filter((s) => {
    const hay = normalizeSearch([s.title ?? '', s.project ?? '', s.projectDir, accountLabel(s.account), isDefaultProvider(s) ? '' : PROVIDER_NAME[providerOf(s)]].join(' '));
    return terms.every((t) => hay.includes(t));
  });
}

/** Day label: "Today", "Yesterday" or "Mon, Oct 05". */
export function dayLabel(at: number, now: number): string {
  const diff = calendarDayDiff(at, now);
  if (diff === 0) return tr('Today');
  if (diff === -1) return tr('Yesterday');
  const label = weekdayDateFmt.format(at);
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export interface SessionDay {
  /** Start of the day (local time), stable for the list. */
  key: number;
  label: string;
  sessions: RecentSession[];
}

/** Groups by day of the last activity (local time), from the most recent day to the oldest. */
export function groupSessionsByDay(list: readonly RecentSession[], now: number): SessionDay[] {
  const days = new Map<number, SessionDay>();
  for (const s of [...list].sort((a, b) => b.lastAt - a.lastAt)) {
    const d = new Date(s.lastAt);
    d.setHours(0, 0, 0, 0);
    const key = d.getTime();
    let day = days.get(key);
    if (!day) {
      day = { key, label: dayLabel(s.lastAt, now), sessions: [] };
      days.set(key, day);
    }
    day.sessions.push(s);
  }
  return [...days.values()].sort((a, b) => b.key - a.key);
}

/** Transcript size for the tooltip: "820 KB", "3,4 MB". */
export function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
}

// ---------------------------------------------------------------- popover

type LoadState = 'idle' | 'loading' | 'ready' | 'error';

export class HistoryPopover implements UiComponent {
  readonly el: HTMLElement;
  /** Top bar button (index.ts puts it in the panels group). */
  readonly button: HTMLButtonElement;
  private input: HTMLInputElement;
  private listEl: HTMLElement;
  private stateEl: HTMLElement;
  private stateText: HTMLElement;
  private retryBtn: HTMLButtonElement;
  private footEl: HTMLElement;
  private sessions: RecentSession[] = [];
  private state: LoadState = 'idle';
  private error = '';
  private query = '';
  private request = 0;
  private closedAt = -Infinity;
  /** What is drawn in the list (avoids redoing the DOM every frame). */
  private drawn = '';

  constructor(
    private ctx: UiContext,
    private terminal: Pick<TerminalControl, 'openSession'>,
  ) {
    this.button = iconButton(ICONS.clock, tr('Session history'), () => this.toggle(), 'ui-hist-btn');
    setAttr(this.button, 'aria-haspopup', 'dialog');
    setAttr(this.button, 'aria-expanded', 'false');

    const searchIcon = h('span', { class: 'ui-search__icon', attrs: { 'aria-hidden': 'true' } });
    searchIcon.innerHTML = ICONS.search;
    this.input = h('input', {
      class: 'ui-search__input',
      type: 'search',
      attrs: { placeholder: tr('Search by title, project or account'), 'aria-label': tr('Search sessions by title, project or account'), autocomplete: 'off', spellcheck: 'false' },
    });
    this.input.addEventListener('input', () => {
      this.query = this.input.value;
      this.renderList();
    });
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        this.items()[0]?.focus();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        this.items()[0]?.click();
      } else if (e.key === 'Escape' && this.input.value) {
        // The first Esc clears the search; the next one closes the popover (the browser's light dismiss).
        e.preventDefault();
        e.stopPropagation();
        this.input.value = '';
        this.query = '';
        this.renderList();
      }
    });

    this.stateText = h('span');
    this.retryBtn = h('button', { class: 'ui-link-btn', type: 'button', text: tr('Try again'), hidden: true, on: { click: () => void this.load() } });
    this.stateEl = h('p', { class: 'ui-hist__state', role: 'status' }, this.stateText, this.retryBtn);
    this.listEl = h('div', { class: 'ui-hist__list', attrs: { 'aria-label': tr('Recent sessions') } });
    this.listEl.addEventListener('keydown', (e) => this.onListKey(e));
    this.footEl = h('p', { class: 'ui-hist__foot' });

    const close = iconButton(ICONS.close, tr('Close history'), () => this.hide(), 'ui-icon-btn--sm');
    this.el = h(
      'div',
      { class: 'ui-popover ui-hist', role: 'dialog', tabIndex: -1, attrs: { 'aria-label': tr('Session history'), id: 'ui-history', popover: 'auto' } },
      h('div', { class: 'ui-popover__head' }, h('h2', { text: tr('Session history') }), close),
      h('p', { class: 'ui-hist__hint', text: tr('Last 7 days, all accounts. Click to read the conversation in the terminal.') }),
      h('label', { class: 'ui-search ui-hist__search' }, searchIcon, this.input),
      this.stateEl,
      this.listEl,
      this.footEl,
    );
    this.el.addEventListener('toggle', () => {
      setAttr(this.button, 'aria-expanded', String(this.isOpen));
      this.button.classList.toggle('is-on', this.isOpen);
      if (!this.isOpen) this.closedAt = performance.now();
      this.ctx.root.classList.toggle('has-popover', this.isOpen);
    });
  }

  get isOpen(): boolean {
    try {
      return this.el.matches(':popover-open');
    } catch {
      return this.el.classList.contains('is-open');
    }
  }

  /** Feature available (terminal on: local access and real server). */
  private get available(): boolean {
    return !!this.ctx.store.snapshot?.meta.terminal && access().terminal && !this.ctx.store.mock;
  }

  toggle(): void {
    if (this.isOpen) return this.hide();
    if (!this.available) {
      this.ctx.announce(`${TERMINAL_UNAVAILABLE_HINT}.`);
      return;
    }
    // The click that closed the popover (outside it, on the button itself) does not reopen it.
    if (performance.now() - this.closedAt < REOPEN_GUARD_MS) return;
    const r = this.button.getBoundingClientRect();
    this.el.style.top = `${Math.round(r.bottom + 8)}px`;
    this.el.style.right = `${Math.max(8, Math.round(innerWidth - r.right - 4))}px`;
    if (typeof this.el.showPopover === 'function') this.el.showPopover();
    else this.el.classList.add('is-open');
    setAttr(this.button, 'aria-expanded', 'true');
    this.button.classList.add('is-on');
    this.ctx.root.classList.add('has-popover');
    this.renderList();
    this.input.focus();
    this.input.select();
    void this.load();
  }

  hide(): void {
    if (typeof this.el.hidePopover === 'function' && this.isOpen) this.el.hidePopover();
    this.el.classList.remove('is-open');
    setAttr(this.button, 'aria-expanded', 'false');
    this.button.classList.remove('is-on');
    this.ctx.root.classList.remove('has-popover');
  }

  render(): void {
    const available = this.available;
    // aria-disabled (and not disabled): the button stays focusable and the hint with the reason shows on hover.
    setAttr(this.button, 'aria-disabled', available ? null : 'true');
    this.button.classList.toggle('is-disabled', !available);
    setTitle(this.button, available ? tr('Session history (last 7 days)') : TERMINAL_UNAVAILABLE_HINT);
    setAttr(this.button, 'aria-label', available ? tr('Session history') : tr('Session history: {0}', [TERMINAL_UNAVAILABLE_HINT]));
    if (!this.isOpen) return;
    if (!available) return this.hide();
    this.renderList();
  }

  /** Fetches the list from the server on every open (the previous one stays on screen meanwhile). */
  private async load(): Promise<void> {
    const id = ++this.request;
    this.error = '';
    this.state = this.sessions.length ? 'ready' : 'loading';
    this.renderList();
    try {
      const res = await fetch(HISTORY_URL, { headers: { Accept: 'application/json' } });
      if (!res.ok) {
        this.error = res.status === 403 ? `${TERMINAL_UNAVAILABLE_HINT}.` : tr("Couldn't load the history.");
        throw new Error(String(res.status));
      }
      const sessions = parseRecentSessions(await res.json());
      if (id !== this.request) return;
      this.sessions = sessions;
      this.state = 'ready';
    } catch {
      if (id !== this.request) return;
      if (!this.error) this.error = tr("Couldn't reach the server.");
      this.state = 'error';
    }
    this.renderList();
  }

  private renderList(): void {
    const now = this.ctx.now();
    const shown = filterSessions(this.sessions, this.query, (id) => this.accountLabel(id));
    const days = groupSessionsByDay(shown, now);
    const q = this.query.trim();
    const loading = this.state === 'loading' || this.state === 'idle';
    let stateText = '';
    if (this.state === 'error') stateText = this.error || tr("Couldn't load the history.");
    else if (loading) stateText = tr('Loading sessions…');
    else if (!this.sessions.length) stateText = tr('No sessions in the last 7 days.');
    else if (!shown.length) stateText = tr('No sessions found for “{0}”.', [q]);
    setText(this.stateText, stateText);
    setHidden(this.stateEl, !stateText);
    setHidden(this.retryBtn, this.state !== 'error');
    setText(
      this.footEl,
      this.sessions.length ? (q ? `${shown.length} de ${plural(this.sessions.length, tr('session'), tr('sessions'))}` : plural(this.sessions.length, tr('session'), tr('sessions'))) : '',
    );
    setHidden(this.footEl, !this.sessions.length);

    // Redoes the DOM only when the content changes (the list is small: at most ~150 sessions).
    const sig = JSON.stringify([days.map((d) => [d.key, d.label]), shown.map((s) => [s.account, s.sessionId, s.title, s.lastAt, s.open, s.agentId && !!this.ctx.agent(s.agentId)])]);
    if (sig === this.drawn) return;
    const focusedKey = (document.activeElement as HTMLElement | null)?.dataset?.session;
    this.drawn = sig;
    const frag = document.createDocumentFragment();
    for (const day of days) {
      const group = h('section', { class: 'ui-hist__day', attrs: { 'aria-label': day.label } }, h('h3', { class: 'ui-hist__day-label', text: day.label }));
      for (const s of day.sessions) group.append(this.item(s, now));
      frag.append(group);
    }
    this.listEl.replaceChildren(frag);
    if (focusedKey) this.items().find((b) => b.dataset.session === focusedKey)?.focus();
  }

  private item(s: RecentSession, now: number): HTMLButtonElement {
    const account = this.ctx.account(s.account);
    const chip = createAccountChip('sm');
    updateAccountChip(chip, account, s.account, s.provider);
    const title = s.title?.trim() || tr('Untitled session');
    const project = sessionProjectName(s);
    const live = s.open && !!s.agentId && !!this.ctx.agent(s.agentId);
    const tool = isDefaultProvider(s) ? undefined : PROVIDER_NAME[providerOf(s)];
    const meta = h(
      'span',
      { class: 'ui-hist__meta' },
      tool ? h('span', { class: 'ui-prov ui-prov--xs', text: tool, attrs: { 'data-provider': isCopilot(s) || isAntigravity(s) ? providerOf(s) : undefined } }) : null,
      h('span', { class: 'ui-hist__project', text: project }),
      h('span', { class: 'ui-hist__time', text: formatClock(s.lastAt, false) }),
    );
    if (live) meta.append(h('span', { class: 'ui-hist__live', text: tr('open') }));
    const btn = h('button', { class: `ui-hist__item${live ? ' is-live' : ''}`, type: 'button' }, chip, h('span', { class: 'ui-hist__text' }, h('span', { class: 'ui-hist__title', text: title }), meta));
    btn.dataset.session = `${s.account}:${s.sessionId}`;
    const when = s.firstAt !== undefined && calendarDayDiff(s.firstAt, s.lastAt) !== 0 ? `${formatDateTime(s.firstAt)} → ${formatDateTime(s.lastAt)}` : s.firstAt !== undefined ? `${formatDateTime(s.firstAt)} → ${formatClock(s.lastAt, false)}` : formatDateTime(s.lastAt);
    setTitle(
      btn,
      [title, shortPath(s.project ?? s.projectDir), `${account?.name ?? s.account}${tool ? ` (${tool})` : ''} · ${when} · ${formatSize(s.size)}`, live ? tr("Still open: opens the agent's live terminal") : tr('Ended: opens the conversation in the terminal')].join('\n'),
    );
    setAttr(btn, 'aria-label', `${title}, ${project}, ${account?.name ?? s.account}${tool ? `, ${tool}` : ''}, ${live ? tr('open') : tr('last activity {0} at {1}', [dayLabel(s.lastAt, now).toLowerCase(), formatClock(s.lastAt, false)])}`);
    btn.addEventListener('click', () => {
      this.hide();
      this.terminal.openSession(s, this.button);
    });
    return btn;
  }

  private items(): HTMLButtonElement[] {
    return [...this.listEl.querySelectorAll<HTMLButtonElement>('.ui-hist__item')];
  }

  /** Arrows, Home and End between the sessions; up arrow on the first one goes back to the search. */
  private onListKey(e: KeyboardEvent): void {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const items = this.items();
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    e.preventDefault();
    if (e.key === 'ArrowUp' && i === 0) return this.input.focus();
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : Math.max(0, Math.min(items.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
    items[next]?.focus();
  }

  private accountLabel(id: string): string {
    const a = this.ctx.account(id);
    return a ? `${a.name} ${a.short}` : id;
  }
}
