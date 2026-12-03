// USAGE PER ACCOUNT cards in the top bar: 5-hour session and weekly, with the reset and the source of the numbers.
// Presentation rules:
// - an old number never passes for a current one: a window that already renewed after the reading shows "—" and
//   "renewed"; old numbers are grayed out with the age ("6 d ago") in the header or, on the phone, a badge on the chip;
// - the reset comes with the verb implied in the ↻ icon and a countdown when less than a day is left;
// - an account with no numbers says "no usage data" and offers "How to enable" (Habblaud mod, recommended).
// Codex account: the numbers come from its session files, which only renew while some session is running; that is why
// the age ("12 min ago") is always on display. No quota or credits ("no quota") never becomes 0%. There is nothing to
// install for the usage: "How it works" opens the help at the Codex section. No Opus/Sonnet or email (only the plan).
// Copilot account: the AI credits counted from its session files on this computer ('copilot' usage). With an allowance
// (HABBLAUD_COPILOT_CREDIT_LIMIT), a bar "140 of 1,500 AI credits" with the percent and "resets in N days"; without
// one, the month's and today's credits in a line (the tooltip says how to get a bar); with none this month, a message.
// While the session files are still being read for the first time ('counting'), "Counting Copilot AI credits…", never 0.
// Antigravity account: the numbers come from a helper on the host (npm run antigravity-usage:install) that fetches
// them every 5 minutes, per model group ('antigravity' usage, `groups`). The card keeps the same two bars as the others
// (5h and Week): each shows the group closest to that limit, with a short group tag; the tooltip shows every group with
// its own two bars. With no numbers yet, "How to enable" opens the help at "Antigravity usage".
import type { AccountInfo, AccountUsage, CreditUsage, UsageGroup, UsageWindow } from '../../../shared/types';
import type { HelpSection, UiContext } from './context';
import { h, KeyedList, setAttr, setHidden, setStyleVar, setText, setTitle, setVariant } from './dom';
import { daysUntil, FIVE_HOURS_MS, formatCredits, relativeTime, usageLevel, usageWindowView, WEEK_MS, type UsageWindowView } from './format';
import { ICONS } from './icons';
import { isAntigravity, isCodex, isCopilot, isDefaultProvider, PROVIDER_NAME, providerOf, showsProviderTag } from './provider';
import { usageRowFits } from './usage-row';
import { createAccountChip, createProviderTag, updateAccountChip, updateProviderTag } from './widgets';
import { tr } from '../../../shared/i18n';

export const SOURCE_LABEL: Record<NonNullable<AccountInfo['usage']>['source'], string> = {
  cache: tr('Claude Code /usage cache'),
  statusline: tr('live (Claude Code statusline)'),
  codex: tr('Codex files'),
  copilot: tr('Copilot files'),
  antigravity: tr('Antigravity usage helper'),
};

/** Source to show: the live file may have been written by the Habblaud mod or by the tap. */
export function sourceLabel(u: NonNullable<AccountInfo['usage']>): string {
  if (u.source === 'statusline' && u.via === 'mod') return tr('live (Habblaud mod)');
  return SOURCE_LABEL[u.source] ?? u.source;
}

/**
 * How to turn on the usage of an account, in order of preference (card tooltip and help).
 * Parts between backticks become code (no line break in the middle of the command).
 */
export const USAGE_SETUP_STEPS: readonly [string, string][] = [
  [
    'npm run mod:install',
    tr('Recommended: installs the Habblaud mod in Claude Code (2.1.287 or newer), which streams 5 h and weekly usage live. Run it in the Habblaud folder, on the computer where Claude Code runs; in sessions already open, `/reload-plugins`.'),
  ],
  [
    'npm run usage:install',
    tr('On Claude Code older than 2.1.287: hooks a tap into the status line, which streams the same numbers live.'),
  ],
  ['/usage', tr('Without installing anything: run `/usage` in Claude Code on this account to refresh the cache (the numbers go stale until the next time).')],
];

/** How to turn on the usage of an Antigravity account (help). Parts between backticks become code. */
export const ANTIGRAVITY_USAGE_STEPS: readonly [string, string][] = [
  [
    'npm run antigravity-usage:install',
    tr('Turns it on: a background job (launchd on macOS, systemd on Linux) that fetches the numbers every 5 minutes. It runs once right away and says whether it worked.'),
  ],
  ['npm run antigravity-usage:status', tr('Shows whether the job is on and how old the last numbers are.')],
  ['npm run antigravity-usage:uninstall', tr('Turns it off: removes the job and the numbers it wrote.')],
];

/** Text with parts `assim` as code. */
export function richText(text: string): Node[] {
  return text.split('`').map((part, i) => (i % 2 ? h('code', { class: 'ui-usage-setup__inline', text: part }) : document.createTextNode(part)));
}

interface Meter {
  el: HTMLElement;
  bar: HTMLElement;
  pct: HTMLElement;
  reset: HTMLElement;
  /** Antigravity: short name of the model group shown in the bar ("" on the other accounts). */
  tag: HTMLElement;
  resetLong: HTMLElement;
  resetShort: HTMLElement;
}

interface CardRefs {
  chip: HTMLElement;
  flag: HTMLElement;
  name: HTMLElement;
  prov: HTMLElement;
  email: HTMLElement;
  state: HTMLElement;
  stateText: HTMLElement;
  meters: HTMLElement;
  five: Meter;
  week: Meter;
  /** Copilot with an allowance: the credit bar and the "140 of 1,500 AI credits" line under it. */
  credits: Meter;
  creditsLine: HTMLElement;
  creditsLong: HTMLElement;
  creditsShort: HTMLElement;
  msg: HTMLElement;
  msgLong: HTMLElement;
  msgShort: HTMLElement;
  how: HTMLButtonElement;
  howLong: HTMLElement;
  howShort: HTMLElement;
  tip: HTMLElement;
  tipTitle: HTMLElement;
  tipRows: HTMLElement;
  tipNote: HTMLElement;
  tipSetup: HTMLElement;
  /** Antigravity: each model group with its own 5h and weekly bars. */
  tipGroups: HTMLElement;
  groupMeters: { el: HTMLElement; name: HTMLElement; meters: HTMLElement; five: Meter; week: Meter }[];
}

let tipSeq = 0;

function createMeter(long: string, short: string, title: string): Meter {
  const bar = h('span', { class: 'ui-meter__bar' }, h('span', { class: 'ui-meter__fill' }));
  const pct = h('span', { class: 'ui-meter__pct' });
  const resetLong = h('span', { class: 'ui-meter__reset-long' });
  const resetShort = h('span', { class: 'ui-meter__reset-short' });
  const tag = h('span', { class: 'ui-meter__tag' });
  const reset = h('span', { class: 'ui-meter__reset' }, tag, resetLong, resetShort);
  const label = h(
    'span',
    { class: 'ui-meter__label' },
    h('span', { class: 'ui-meter__label-long', text: long }),
    h('span', { class: 'ui-meter__label-short', text: short, attrs: { 'aria-hidden': 'true' } }),
  );
  const el = h('div', { class: 'ui-meter', role: 'img', attrs: { 'aria-label': title } }, label, bar, pct, reset);
  return { el, bar, pct, reset, tag, resetLong, resetShort };
}

function updateMeter(m: Meter, view: UsageWindowView | null, windowName: string, group?: string): void {
  setText(m.tag, group && view ? groupTag(group) : '');
  setTitle(m.tag, group && view ? group : '');
  if (group && view) windowName = `${windowName} · ${group}`;
  if (!view || view.pct === null) {
    setVariant(m.el, 'is-', 'none');
    m.el.classList.remove('is-zero');
    m.el.classList.toggle('is-renewed', !!view?.renewed);
    setStyleVar(m.bar, '--pct', '0');
    setText(m.pct, '—');
    setText(m.resetLong, view?.renewed ? tr('↻ reset') : '');
    setText(m.resetShort, '');
    const text = view ? `${windowName}: ${view.summary}` : tr('{0}: no data', [windowName]);
    setAttr(m.el, 'aria-label', text);
    setTitle(m.el, view?.renewed ? tr('{0}: the window has reset since the last reading; current usage is unknown.', [windowName]) : text);
    return;
  }
  const p = view.pct;
  m.el.classList.remove('is-renewed');
  setVariant(m.el, 'is-', usageLevel(p));
  m.el.classList.toggle('is-zero', p === 0);
  setStyleVar(m.bar, '--pct', String(p));
  setText(m.pct, `${p}%`);
  setText(m.resetLong, view.reset ? `↻ ${view.reset}` : '');
  setText(m.resetShort, view.resetShort ? `↻${view.resetShort}` : '');
  setAttr(m.el, 'aria-label', `${windowName}: ${view.summary}`);
  setTitle(m.el, `${windowName}: ${view.summary}`);
}

function syncRows(dl: HTMLElement, rows: [string, string][]): void {
  while (dl.children.length > rows.length * 2) dl.lastElementChild!.remove();
  rows.forEach(([k, v], i) => {
    let dt = dl.children[i * 2] as HTMLElement | undefined;
    let dd = dl.children[i * 2 + 1] as HTMLElement | undefined;
    if (!dt || !dd) {
      dt = h('dt');
      dd = h('dd');
      dl.append(dt, dd);
    }
    setText(dt, k);
    setText(dd, v);
  });
}

/** Step by step to turn on the usage (card tooltip and help); by default, the steps of the default tool. */
export function createUsageSetup(steps: readonly [string, string][] = USAGE_SETUP_STEPS): HTMLElement {
  return h(
    'ol',
    { class: 'ui-usage-setup' },
    ...steps.map(([cmd, text]) => h('li', {}, h('code', { class: 'ui-usage-setup__cmd', text: cmd }), h('span', {}, ...richText(text)))),
  );
}

/** ok/stale: recent/old numbers; empty: no numbers; noquota: Codex with no quota or credits (never 0%). */
export type CardState = 'ok' | 'stale' | 'empty' | 'noquota';

function hasWindows(a: Pick<AccountInfo, 'usage'>): boolean {
  return !!a.usage && !!(a.usage.fiveHour || a.usage.sevenDay || a.usage.groups?.some((g) => g.fiveHour || g.sevenDay));
}

/**
 * An Antigravity reading from the helper (model groups) in which every window has reset since it was taken: there are
 * numbers, just no current ones. Shown as outdated with its age, never as "no data / turn on the helper".
 */
export function antigravityRolledOver(a: Pick<AccountInfo, 'usage'>): boolean {
  const u = a.usage;
  return u?.source === 'antigravity' && !!u.groups?.length && !hasWindows(a);
}

/** A window of an Antigravity model group, with the group's name. */
export interface GroupWindow {
  group: string;
  win: UsageWindow;
}

/**
 * The two bars of an Antigravity card: for each window (5h, week), the model group closest to its limit (the highest
 * percent used; the first one on a tie). A window a group no longer has (its reset passed) is left out.
 */
export function antigravityBars(u: Pick<AccountUsage, 'groups'> | undefined): { five?: GroupWindow; week?: GroupWindow } {
  const pick = (key: 'fiveHour' | 'sevenDay'): GroupWindow | undefined => {
    let best: GroupWindow | undefined;
    for (const g of u?.groups ?? []) {
      const win = g[key];
      if (win && (!best || win.utilization > best.win.utilization)) best = { group: g.name, win };
    }
    return best;
  };
  const out: { five?: GroupWindow; week?: GroupWindow } = {};
  const five = pick('fiveHour');
  const week = pick('sevenDay');
  if (five) out.five = five;
  if (week) out.week = week;
  return out;
}

/** Short tag of a model group next to its bar: its first word, at most 8 characters ("Main Models" → "Main"). */
export function groupTag(name: string): string {
  const first = name.trim().split(/\s+/)[0] ?? '';
  return first.length > 8 ? `${first.slice(0, 7)}…` : first;
}

/** Effective state of the card. */
export function cardState(a: Pick<AccountInfo, 'usage' | 'usageStatus'>): CardState {
  // "No quota" comes first: the reading brings no windows, but it isn't "no data".
  if (a.usage?.noQuota) return 'noquota';
  // Copilot: its AI credits are the numbers (no windows).
  if (copilotCredits(a)) return a.usageStatus === 'stale' ? 'stale' : 'ok';
  // An Antigravity reading whose every window has reset: outdated numbers (with their age), not "no data".
  if (antigravityRolledOver(a)) return 'stale';
  // A reading with none of the windows (e.g. /usage cache with no numbers) counts as "no data".
  if (!hasWindows(a)) return 'empty';
  return a.usageStatus === 'ok' ? 'ok' : 'stale';
}

/** Is the age of the numbers always on display? (Codex: they only renew while some session is running.) */
export function showsUsageAge(a: Pick<AccountInfo, 'usage' | 'usageStatus' | 'provider'>): boolean {
  if (!a.usage) return false;
  const state = cardState(a);
  return state === 'stale' || (isCodex(a) && state !== 'empty');
}

/** Line under the name: email; on Codex (no email), the plan; on the others, the folder. */
export function usageSubtitle(a: Pick<AccountInfo, 'email' | 'plan' | 'configDir' | 'provider'>): string {
  if (a.email) return a.email;
  if (isCodex(a)) return a.plan ? tr('{0} plan', [a.plan]) : 'Codex';
  if (isCopilot(a) || isAntigravity(a)) return tr('on this computer');
  return a.configDir;
}

/** Message in place of the bars (states with no numbers): [long, short]. */
export function usageMessage(a: Pick<AccountInfo, 'usage' | 'usageStatus' | 'provider'>): [string, string] {
  const state = cardState(a);
  if (state === 'noquota') return [tr('no quota'), tr('no quota')];
  if (isCodex(a)) return [tr('no data yet'), tr('no data')];
  if (isAntigravity(a)) return [tr('no usage data yet'), tr('no data')];
  if (isCopilot(a)) {
    // Still reading the session files for the first time: no numbers yet, but not "none used" either.
    if (copilotCounting(a)) return [tr('Counting Copilot AI credits…'), tr('counting…')];
    const c = copilotCredits(a);
    if (!c) return [tr('No Copilot AI credits used this month'), tr('no credits')];
    return [tr('{0} AI credits this month · {1} today (UTC)', [formatCredits(c.month), formatCredits(c.today)]), tr('{0} credits', [formatCredits(c.month)])];
  }
  return [tr('no usage data'), tr('no data')];
}

/** AI credits of a Copilot account (its 'copilot' usage), or undefined. */
export function copilotCredits(a: Pick<AccountInfo, 'usage'>): CreditUsage | undefined {
  return a.usage?.source === 'copilot' ? a.usage.credits : undefined;
}

/** Is a Copilot account still counting its AI credits (first read of its session files)? */
export function copilotCounting(a: Pick<AccountInfo, 'usage'>): boolean {
  return a.usage?.source === 'copilot' && !!a.usage.counting;
}

/** "resets in 16 days" (a few hours left = 1 day). */
export function creditsResetText(c: Pick<CreditUsage, 'resetsAt'>, now: number): string {
  const days = daysUntil(c.resetsAt, now);
  return days === 1 ? tr('resets in 1 day') : tr('resets in {0} days', [days]);
}

/** Bar of a Copilot account with an allowance: "140 of 1,500 AI credits", its short form and the percent used. */
export function creditsBar(c: CreditUsage): { line: string; short: string; pct: number } | undefined {
  if (c.limit === undefined || !(c.limit > 0)) return undefined;
  const used = formatCredits(c.month);
  const limit = formatCredits(c.limit);
  return { line: tr('{0} of {1} AI credits', [used, limit]), short: `${used}/${limit}`, pct: Math.round((c.month / c.limit) * 100) };
}

/** Explanation of the card of a Copilot account (tooltip); '' on the others. */
export function copilotUsageNote(a: Pick<AccountInfo, 'provider' | 'usage'>): string {
  if (!isCopilot(a)) return '';
  const note = tr('AI credits used by the Copilot CLI sessions on this computer, counted from their session files (1 unit = 1 credit; the month starts on the 1st, UTC). Credits used on other computers, in the editor or on the website are not included.');
  return copilotCredits(a)?.limit === undefined && !copilotCounting(a) ? `${note} ${tr('Set HABBLAUD_COPILOT_CREDIT_LIMIT to show a bar')}.` : note;
}

/** Explanation of the card of an Antigravity account (tooltip); '' on the others. */
export function antigravityUsageNote(a: Pick<AccountInfo, 'provider' | 'usage' | 'usageStatus'>): string {
  if (!isAntigravity(a)) return '';
  const state = cardState(a);
  if (state === 'empty') return tr('No usage numbers yet: turn on the usage helper on the computer where you use Antigravity (“How to enable”).');
  if (antigravityRolledOver(a)) return tr('No current numbers: every limit has reset since the last reading. Is the usage helper still running? Check with npm run antigravity-usage:status.');
  if (state === 'stale') return tr('Old numbers: is the usage helper still running? Check with npm run antigravity-usage:status.');
  return tr('Each bar shows the model group closest to that limit. A helper on this computer fetches the numbers every 5 minutes.');
}

/** Explanation of the card of a Codex account (tooltip); '' on the others. */
export function codexUsageNote(a: Pick<AccountInfo, 'usage' | 'usageStatus' | 'provider'>, now: number): string {
  if (!isCodex(a)) return '';
  const u = a.usage;
  const state = cardState(a);
  if (state === 'empty') return tr('Nothing to install: the numbers arrive with the next Codex session.');
  const age = u ? relativeTime(u.fetchedAt, now) : '';
  if (state === 'noquota')
    return tr("At the last reading ({0}), the account had no quota or credits left to use (e.g. the workspace credits ran out). It's not 0%: Codex didn't report the windows. The numbers come back with the next session.", [age]);
  return tr('Codex only records usage while a session is running: these numbers are from the last reading ({0}).', [age]);
}

export class UsageCards {
  readonly el: HTMLElement;
  private list: KeyedList<AccountInfo>;
  private refs = new WeakMap<HTMLElement, CardRefs>();

  constructor(private ctx: UiContext) {
    this.el = h('div', { class: 'ui-usage', role: 'group', attrs: { 'aria-label': tr('Usage by account') } });
    this.list = new KeyedList<AccountInfo>(this.el, {
      key: (a) => a.id,
      create: () => this.createCard(),
      update: (el, a) => this.updateCard(el, a),
    });
    // The window width changed: redoes the fit-or-not calculation (see fit()).
    if (typeof ResizeObserver === 'function') new ResizeObserver(() => this.fit()).observe(ctx.root);
  }

  render(): void {
    const accounts = this.ctx.store.snapshot?.accounts ?? [];
    this.list.sync(accounts);
    this.el.classList.toggle('is-empty', accounts.length === 0);
    setStyleVar(this.el, '--count', String(accounts.length));
    // Measuring forces the page layout, and the render runs every frame in the replay: only when the accounts change (the
    // window width is left to the constructor's ResizeObserver).
    const key = accounts.map((a) => a.id).join('|');
    if (key !== this.fitKey) {
      this.fitKey = key;
      this.fit();
    }
  }

  /** Accounts of the last measurement in fit() (see render). */
  private fitKey = '';

  /**
   * Do the cards not fit on the bar's line (many accounts or a narrow window)? Then they go to a second line
   * (`has-usage-row` on the root, rules in styles.css). It only counts the minimum sizes, which don't depend on the row
   * being on one line or the other, so the result doesn't oscillate. On the phone the bar already has two lines (its own
   * CSS block).
   */
  private fit(): void {
    const bar = this.el.parentElement;
    if (!bar) return;
    if (window.matchMedia('(max-width: 600px)').matches) {
      this.ctx.root.classList.remove('has-usage-row');
      return;
    }
    const barStyle = getComputedStyle(bar);
    const px = (v: string) => Number.parseFloat(v) || 0;
    // Natural width of the other items (scrollWidth): on the single line they shrink, on the bottom line they don't, and
    // the decision can't depend on which of the two states the bar is in.
    const others = [...bar.children]
      .filter((c) => c !== this.el && getComputedStyle(c).display !== 'none')
      .map((c) => Math.max((c as HTMLElement).offsetWidth, c.scrollWidth));
    const fits = usageRowFits({
      barWidth: bar.clientWidth - px(barStyle.paddingLeft) - px(barStyle.paddingRight),
      others,
      gap: px(barStyle.columnGap),
      cardGap: px(getComputedStyle(this.el).columnGap),
      cards: [...this.el.children].map((c) => px(getComputedStyle(c).minWidth)),
    });
    this.ctx.root.classList.toggle('has-usage-row', !fits);
  }

  private createCard(): HTMLElement {
    const tipId = `ui-usage-tip-${++tipSeq}`;
    const chip = createAccountChip('lg');
    const flag = h('span', { class: 'ui-usage-card__flag', hidden: true, attrs: { 'aria-hidden': 'true' } });
    flag.innerHTML = ICONS.clock;
    const name = h('span', { class: 'ui-usage-card__name' });
    const prov = createProviderTag('ui-prov--xs');
    const email = h('span', { class: 'ui-usage-card__email' });
    const stateIcon = h('span', { class: 'ui-usage-card__state-icon', attrs: { 'aria-hidden': 'true' } });
    stateIcon.innerHTML = ICONS.clock;
    const stateText = h('span');
    const state = h('span', { class: 'ui-usage-card__state' }, stateIcon, stateText);
    const five = createMeter('5h', '5h', tr('5-hour session'));
    const week = createMeter(tr('Week'), tr('Wk.'), tr('Weekly limit'));
    const credits = createMeter(tr('Month'), tr('Mo.'), tr('AI credits this month'));
    const creditsLong = h('span', { class: 'ui-usage-card__credits-long' });
    const creditsShort = h('span', { class: 'ui-usage-card__credits-short', attrs: { 'aria-hidden': 'true' } });
    const creditsLine = h('div', { class: 'ui-usage-card__credits', hidden: true }, creditsLong, creditsShort);
    setHidden(credits.el, true);
    const meters = h('div', { class: 'ui-usage-card__meters' }, five.el, week.el, credits.el, creditsLine);
    const msgLong = h('span', { class: 'ui-usage-card__msg-long', text: tr('no usage data') });
    const msgShort = h('span', { class: 'ui-usage-card__msg-short', text: tr('no data'), attrs: { 'aria-hidden': 'true' } });
    const howLong = h('span', { class: 'ui-usage-card__how-long', text: tr('How to enable') });
    const howShort = h('span', { class: 'ui-usage-card__how-short', text: tr('Enable'), attrs: { 'aria-hidden': 'true' } });
    const howBtn = h(
      'button',
      {
        class: 'ui-usage-card__how',
        type: 'button',
        title: tr("How to show this account's usage (opens help at “Accounts and usage”)"),
        on: { click: () => this.ctx.openHelp(helpSectionOf(howBtn.dataset.help)) },
      },
      howLong,
      howShort,
    );
    const msg = h('div', { class: 'ui-usage-card__msg' }, h('span', { class: 'ui-usage-card__msg-text' }, msgLong, msgShort), howBtn);
    const tipTitle = h('div', { class: 'ui-usage-tip__title' });
    const tipRows = h('dl', { class: 'ui-kv' });
    const tipNote = h('p', { class: 'ui-usage-tip__note' });
    const tipSetup = h('div', { class: 'ui-usage-tip__setup' }, h('p', { class: 'ui-usage-tip__setup-title', text: tr('How to get live usage') }), createUsageSetup());
    const tipGroups = h('div', { class: 'ui-usage-tip__groups', hidden: true });
    const tip = h('div', { class: 'ui-usage-tip', role: 'tooltip', attrs: { id: tipId } }, tipTitle, tipRows, tipGroups, tipNote, tipSetup);
    const card = h(
      'div',
      { class: 'ui-usage-card', tabIndex: 0, attrs: { 'aria-describedby': tipId } },
      chip,
      flag,
      h('div', { class: 'ui-usage-card__body' }, h('div', { class: 'ui-usage-card__head' }, name, prov, email, state), meters, msg),
      tip,
    );
    this.refs.set(card, {
      chip,
      flag,
      name,
      prov,
      email,
      state,
      stateText,
      meters,
      five,
      week,
      credits,
      creditsLine,
      creditsLong,
      creditsShort,
      msg,
      msgLong,
      msgShort,
      how: howBtn,
      howLong,
      howShort,
      tip,
      tipTitle,
      tipRows,
      tipNote,
      tipSetup,
      tipGroups,
      groupMeters: [],
    });
    return card;
  }

  private updateCard(card: HTMLElement, a: AccountInfo): void {
    const r = this.refs.get(card)!;
    const now = this.ctx.now();
    const codex = isCodex(a);
    const copilot = isCopilot(a);
    const agy = isAntigravity(a);
    updateAccountChip(r.chip, a);
    setStyleVar(card, '--acc', a.color);
    setText(r.name, a.name);
    updateProviderTag(r.prov, providerOf(a), a.name);
    setText(r.email, usageSubtitle(a));
    setAttr(card, 'aria-label', tr('{0}{1}: plan usage', [a.name, isDefaultProvider(a) ? '' : ` (${PROVIDER_NAME[providerOf(a)]})`]));

    const usage = a.usage;
    const state = cardState(a);
    setVariant(card, 'is-', state);
    // Antigravity: each bar shows the model group closest to that limit.
    const groupBars = agy ? antigravityBars(usage) : {};
    // Antigravity with every window reset: both bars show "renewed" (a window that reset at the reading's own time).
    const rolledOver = agy && antigravityRolledOver(a);
    const renewed = usage && rolledOver ? { utilization: 0, resetsAt: usage.fetchedAt } : undefined;
    const five = usage ? usageWindowView(agy ? (groupBars.five?.win ?? renewed) : usage.fiveHour, usage.fetchedAt, now, FIVE_HOURS_MS) : null;
    const week = usage ? usageWindowView(agy ? (groupBars.week?.win ?? renewed) : usage.sevenDay, usage.fetchedAt, now, WEEK_MS) : null;
    const bar = copilot ? creditsBar(copilotCredits(a) ?? { month: 0, today: 0, resetsAt: 0 }) : undefined;
    const showMeters = hasWindows(a) || !!bar || rolledOver;
    setHidden(r.meters, !showMeters);
    setHidden(r.five.el, !!bar);
    setHidden(r.week.el, !!bar);
    setHidden(r.credits.el, !bar);
    setHidden(r.creditsLine, !bar);
    const credits = copilotCredits(a);
    if (bar && credits) {
      this.updateCredits(r, credits, bar, now);
      setTitle(r.creditsLine, copilotUsageNote(a));
    }
    else if (usage && showMeters) {
      updateMeter(r.five, five, tr('5-hour session'), groupBars.five?.group);
      updateMeter(r.week, week, tr('Week'), groupBars.week?.group);
    }
    r.meters.classList.toggle('is-dim', state !== 'ok');

    // Age of the old numbers in the header (on the phone, a badge on the chip plays that role). On Codex the age is
    // always on display (the numbers only renew while some session is running), discreet while they are recent.
    const stale = state === 'stale';
    const showAge = showsUsageAge(a);
    setHidden(r.state, !showAge);
    setHidden(r.flag, !stale);
    r.state.classList.toggle('is-fresh', showAge && a.usageStatus === 'ok');
    if (showAge && usage) {
      const age = relativeTime(usage.fetchedAt, now);
      setText(r.stateText, age);
      setTitle(
        r.state,
        codex
          ? tr('Updated {0}: Codex only records usage while a session is running.', [age])
          : tr('Numbers from {0}: they may not reflect current usage.', [age]),
      );
    }

    // No numbers: "no usage data" + "How to enable" (on Codex, "How it works": there is nothing to install). No quota:
    // the message, with no button.
    const [msgLong, msgShort] = usageMessage(a);
    setText(r.msgLong, msgLong);
    setText(r.msgShort, msgShort);
    // Copilot: the message is the credits line (or "none this month") whenever there is no bar.
    setHidden(r.msg, copilot ? !!bar : state !== 'empty' && state !== 'noquota');
    // Copilot: nothing to enable (its credits are counted from the session files). Antigravity: the usage helper.
    setHidden(r.how, state === 'noquota' || copilot);
    r.msg.classList.toggle('is-noquota', state === 'noquota');
    setTitle(r.msg, state === 'noquota' ? codexUsageNote(a, now) : agy ? antigravityUsageNote(a) : copilotUsageNote(a));
    setText(r.howLong, codex ? tr('How it works') : tr('How to enable'));
    setText(r.howShort, codex ? tr('Learn more') : tr('Enable'));
    r.how.dataset.help = codex ? 'codex' : agy ? 'antigravity' : 'usage';
    setTitle(
      r.how,
      codex
        ? tr('How Codex usage reaches Habblaud (opens help at “Codex”)')
        : agy
          ? tr('How to show Antigravity usage (opens help at “Antigravity usage”)')
          : tr("How to show this account's usage (opens help at “Accounts and usage”)"),
    );
    this.updateTip(r, a, state, five, week, now);
  }

  /** Antigravity tooltip: every model group with its own 5h and weekly bars (none on the other accounts). */
  private updateTipGroups(r: CardRefs, u: AccountUsage | undefined, state: CardState, now: number): void {
    const groups: UsageGroup[] = u?.groups ?? [];
    setHidden(r.tipGroups, !groups.length);
    while (r.groupMeters.length > groups.length) r.groupMeters.pop()!.el.remove();
    groups.forEach((g, i) => {
      let gm = r.groupMeters[i];
      if (!gm) {
        const name = h('p', { class: 'ui-usage-tip__group-name' });
        const five = createMeter('5h', '5h', tr('5-hour session'));
        const week = createMeter(tr('Week'), tr('Wk.'), tr('Weekly limit'));
        const meters = h('div', { class: 'ui-usage-card__meters' }, five.el, week.el);
        gm = { el: h('div', { class: 'ui-usage-tip__group' }, name, meters), name, meters, five, week };
        r.groupMeters.push(gm);
        r.tipGroups.append(gm.el);
      }
      setText(gm.name, g.name);
      gm.meters.classList.toggle('is-dim', state !== 'ok');
      updateMeter(gm.five, u ? usageWindowView(g.fiveHour, u.fetchedAt, now, FIVE_HOURS_MS) : null, tr('5-hour session'));
      updateMeter(gm.week, u ? usageWindowView(g.sevenDay, u.fetchedAt, now, WEEK_MS) : null, tr('Week'));
    });
  }

  /** Copilot credit bar: the month's credits against the allowance (the percent may pass 100; the bar stops full). */
  private updateCredits(r: CardRefs, c: CreditUsage, bar: { line: string; short: string; pct: number }, now: number): void {
    const m = r.credits;
    const reset = creditsResetText(c, now);
    m.el.classList.remove('is-renewed');
    setVariant(m.el, 'is-', usageLevel(bar.pct));
    m.el.classList.toggle('is-zero', bar.pct === 0);
    setStyleVar(m.bar, '--pct', String(Math.min(100, bar.pct)));
    setText(m.pct, `${bar.pct}%`);
    setText(m.resetLong, reset);
    setText(m.resetShort, `↻${daysUntil(c.resetsAt, now)}d`);
    const summary = tr('{0} · {1}% used · {2}', [bar.line, bar.pct, reset]);
    setAttr(m.el, 'aria-label', summary);
    setTitle(m.el, summary);
    setText(r.creditsLong, bar.line);
    setText(r.creditsShort, bar.short);
  }

  private updateTip(r: CardRefs, a: AccountInfo, state: CardState, five: UsageWindowView | null, week: UsageWindowView | null, now: number): void {
    const codex = isCodex(a);
    const tool = isDefaultProvider(a) ? undefined : PROVIDER_NAME[providerOf(a)];
    setText(r.tipTitle, `${a.name}${showsProviderTag(providerOf(a), a.name) ? ` · ${tool}` : ''}${a.plan ? tr(' · {0} plan', [a.plan]) : ''}`);
    const rows: [string, string][] = [];
    if (tool) rows.push([tr('Tool'), tool]);
    if (a.email) rows.push(['E-mail', a.email]);
    if (a.organization) rows.push([tr('Organization'), a.organization]);
    if (a.plan) rows.push([tr('Plan'), a.plan]);
    rows.push([tr('Folder'), a.configDir]);
    rows.push([tr('Open sessions'), String(a.sessions)]);
    const u = a.usage;
    const agy = isAntigravity(a);
    if (u && !agy && (u.fiveHour || u.sevenDay)) {
      rows.push([tr('5 h session'), five?.summary ?? '—']);
      rows.push([tr('Week'), week?.summary ?? '—']);
      // Opus and Sonnet are Claude windows: on Codex they don't exist.
      const opus = codex ? null : usageWindowView(u.sevenDayOpus, u.fetchedAt, now, WEEK_MS);
      const sonnet = codex ? null : usageWindowView(u.sevenDaySonnet, u.fetchedAt, now, WEEK_MS);
      if (opus) rows.push([tr('Opus (week)'), opus.summary]);
      if (sonnet) rows.push([tr('Sonnet (week)'), sonnet.summary]);
    }
    if (u && state === 'noquota') rows.push([tr('Quota'), tr('no quota or credits right now')]);
    const credits = copilotCredits(a);
    if (credits) {
      rows.push([tr('This month'), tr('{0} AI credits', [formatCredits(credits.month)])]);
      rows.push([tr('Today (UTC)'), tr('{0} AI credits', [formatCredits(credits.today)])]);
      const bar = creditsBar(credits);
      if (bar && credits.limit !== undefined) rows.push([tr('Allowance'), tr('{0} AI credits ({1}% used)', [formatCredits(credits.limit), bar.pct])]);
      rows.push([tr('Monthly count'), creditsResetText(credits, now)]);
    }
    if (u && (state !== 'empty' || codex)) {
      rows.push([tr('Source'), sourceLabel(u)]);
      // Copilot: a running count kept up to date, not a reading that ages.
      if (!credits) rows.push([tr('Updated'), relativeTime(u.fetchedAt, now)]);
    }
    syncRows(r.tipRows, rows);

    this.updateTipGroups(r, agy ? u : undefined, state, now);
    // Codex: its own explanation, without the Claude Code step by step (there is nothing to install for the usage).
    if (agy) {
      // Antigravity: each group's bars above; the setup steps are in the help ("How to enable").
      setText(r.tipNote, antigravityUsageNote(a));
      setHidden(r.tipNote, false);
      setHidden(r.tipSetup, true);
      return;
    }
    if (isCopilot(a)) {
      // Copilot: what is counted (this computer only) and, without an allowance, how to get a bar.
      setText(r.tipNote, copilotUsageNote(a));
      setHidden(r.tipNote, false);
      setHidden(r.tipSetup, true);
      return;
    }
    if (codex) {
      const note = codexUsageNote(a, now);
      setText(r.tipNote, note);
      setHidden(r.tipNote, !note);
      setHidden(r.tipSetup, true);
      return;
    }

    let note = '';
    if (state === 'empty')
      note = u ? tr('The last reading ({0}, {1}) had no 5 h or weekly numbers.', [sourceLabel(u), relativeTime(u.fetchedAt, now)]) : tr('No usage numbers for this account yet.');
    else if (state === 'stale') note = tr('Old numbers: they reflect the last reading, not current usage.');
    else if (u?.source === 'cache') note = tr('/usage cache: updates when someone runs /usage on this account.');
    else if (five?.renewed || week?.renewed) note = tr('One of the windows has reset since the last reading.');
    setText(r.tipNote, note);
    setHidden(r.tipNote, !note);
    // The step by step shows whenever the numbers aren't live.
    const live = u?.source === 'statusline' && state === 'ok';
    setHidden(r.tipSetup, live);
  }
}

/** Help section a card's "How to enable" opens. */
function helpSectionOf(v: string | undefined): HelpSection {
  return v === 'codex' || v === 'antigravity' ? v : 'usage';
}
