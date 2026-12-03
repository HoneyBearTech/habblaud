// Help ("?"): legend of statuses and icons, controls, what the office shows, accounts and usage, Codex and the
// Antigravity usage helper.
import type { AgentStatus } from '../../../shared/types';
import type { HelpSection } from './context';
import { h, iconButton, prefersReducedMotion } from './dom';
import { ICONS } from './icons';
import { SHELL_STAGES, STATUS_LABEL } from './model';
import { CODEX_LIVE_HINT } from './provider';
import { ANTIGRAVITY_USAGE_STEPS, createUsageSetup, richText } from './usage';
import { createAccountChip, updateAccountChip } from './widgets';
import { tr } from '../../../shared/i18n';

const STATUS_HELP: [AgentStatus, string][] = [
  ['working', tr('At the desk, typing: processing a request.')],
  ['waiting', tr('Hand raised: waiting for your answer in the terminal (permission, question or choice).')],
  ['shell', tr('Hourglass overhead: finished its turn and stays at the desk waiting for a shell to finish.')],
  ['idle', tr('Finished its turn and wanders around the office until the next instruction.')],
  ['done', tr('Subagent that finished: hands over the result and leaves.')],
  ['offline', tr('The session was closed: the character walks to the elevator and leaves.')],
];

const ICON_HELP: [string, string][] = [
  ['📨', tr('Got a request')],
  ['💭', tr('Thinking')],
  ['📖', tr('Reading a file')],
  ['🔎', tr('Searching the code')],
  ['✏️', tr('Editing')],
  ['📝', tr('Writing a file')],
  ['💻', tr('Terminal command')],
  ['⏳', tr('Waiting on a shell')],
  ['🧪', tr('Running tests')],
  ['🌐', tr('Searching the web')],
  ['🗒️', tr('Organizing tasks')],
  ['👥', tr('Calling subagents')],
  ['✋', tr('Needs you')],
  ['✅', tr('Done')],
  ['❌', tr('Shell failed')],
  ['🛑', tr('Shell interrupted')],
  ['⚠️', tr('Something went wrong')],
];

/** Social life hangouts (whoever is idle gets together with coworkers). */
const SOCIAL_HELP: [string, string][] = [
  ['📺', tr('TV in the lounge: soccer (they cheer the goal along with the screen), soap opera or cartoons, with popcorn.')],
  ['🎮', tr('Video games on the couch (best of 3) or a duel at the arcade machines, with a cheering crowd.')],
  ['🏓', tr('Ping-pong to 5 points, with a scoreboard and fans behind the table.')],
  ['☕', tr('Chat in the kitchen: they grab coffee and sit down to gossip, tell jokes and talk shop.')],
  ['✊', tr('Rock-paper-scissors for coins: rock, paper, scissors, reveal, the winner takes the 🪙 (and the loser asks for a rematch).')],
  ['💄', tr('Bathroom mirror: they freshen up (lipstick, comb) and show up reflected in the glass.')],
  ['🪙', tr('Wallet: they arrive with 🪙100 (subagents 🪙30), earn 🪙10 per completed task, 🪙5 per handled request and 🪙15 per subagent delivery.')],
];

/** GitHub events seen live in the sessions (gh, git push, GitHub MCP). */
const GITHUB_HELP: [string, string][] = [
  ['🎉', tr('Party: PR opened or merged, release published (or CI green after an alarm). Confetti falls in the room, everyone celebrates and a banner says why (~12 s).')],
  ['🚨', tr("Alarm: CI went red. Flashing beacons in the room's corners, a reddish floor and a “!” bubble over whoever saw the failure, until a green CI in the room (or 10 min).")],
  ['🚀', tr('Push: just the notice and the feed, nothing changes in the room.')],
];

/** Codex in the office: what changes compared with Claude Code (snippets `assim` become code). */
const CODEX_HELP: string[] = [
  tr('Each project open in Codex (in the terminal or the app) becomes a room: the same one as Claude Code for that folder, and the two share the room.'),
  tr('Codex agents have a hollow account chip (only the border in the account color) and the CODEX badge on the label and in the details.'),
  tr("{0} Without the hooks, the office reads Codex's session files: each step shows up when it finishes.", [CODEX_LIVE_HINT]),
  tr("Approving from the office: in Codex, the approval only shows up in the terminal after you answer here or the time runs out (a few seconds). There's no “don't ask again” or “interrupt”, and denying asks for a reason."),
  tr("Messages: they join the session queue and become the next prompt when Codex finishes what it's doing (up to ~10 s). With Habblaud in Docker, keep `npm run codex:bridge` running; in Node mode it works on its own."),
  tr('Codex questions are answered in Codex itself.'),
  tr("Usage: comes from Codex's session files, with nothing to install, and only refreshes while a session is running (that's why the card shows its age, e.g. “12 min ago”). “no quota” means no quota or credits to use right now."),
  tr("My day: Codex counts tokens but doesn't record cost."),
];

/** Antigravity usage: where the numbers come from (snippets `assim` become code). */
const ANTIGRAVITY_USAGE_HELP: string[] = [
  tr("The Antigravity card shows its 5-hour and weekly limits. Antigravity has model groups with limits of their own: each bar shows the group closest to that limit, with the group's short name next to it, and hovering the card shows every group."),
  tr('Habblaud never signs in to Antigravity: a small helper on your computer runs `agy usage --json` every 5 minutes (agy 1.5.22 or newer, signed in) and leaves only the numbers in the usage folder. Numbers older than 30 minutes are grayed out.'),
  tr('With Habblaud in Docker on a Linux machine, run the commands on that machine (not in the container), as the user that runs Habblaud. To keep the job running while you are logged out: `loginctl enable-linger`.'),
];

/** The end of the wait (the server marks it with a ✅ or ❌ activity). */
const SHELL_END_HELP: [string, string][] = [
  ['🎉', tr('Finished well: stands up, celebrates with confetti and a star.')],
  ['🌧️', tr('Failed or was interrupted: a little rain cloud overhead and slumped shoulders.')],
];

const INTRO =
  tr('Each project open in Claude Code or Codex becomes a room (both on the same project share the room), and each open session is a character with its own name. ') +
  tr("Subagents arrive as new coworkers, work in the same room and leave when they're done. ") +
  tr("When a room's last session closes, whoever leaves turns off the light and the room is taken down.");

const SHORTCUTS: [string[], string][] = [
  [['/'], tr('Search for an agent, project or account')],
  [['F'], tr('Follow the selected agent')],
  [['T'], tr("Open or close the selected agent's terminal")],
  [['Ctrl+F'], tr('With the terminal focused: search the conversation (⌘F on Mac); Enter and Shift+Enter navigate')],
  [['L'], tr("Open or close the day's timelapse")],
  [['P'], tr('Go to the next permission request or question to answer from the office')],
  [['M'], tr('My day: where the time went (working, waiting on you...)')],
  [['O', '0'], tr('Building overview')],
  [['Esc'], tr('Close the terminal search, then the terminal; then the details panel and the selection')],
  [['['], tr('Show or hide the sidebar')],
  [[']'], tr('Show or hide the activity feed')],
  [['?'], tr('Open this help')],
  [['←', '↑', '→', '↓'], tr('Move the camera (also W A S D)')],
  [['+', '−'], tr('Zoom in and out')],
];

function keys(list: string[]): HTMLElement {
  return h('span', { class: 'ui-keys' }, ...list.map((k) => h('kbd', { class: 'ui-kbd', text: k })));
}

export class HelpDialog {
  readonly el: HTMLDialogElement;
  private sections = new Map<HelpSection, HTMLElement>();

  constructor() {
    const close = iconButton(ICONS.close, tr('Close help'), () => this.el.close(), 'ui-icon-btn--sm');
    const statusList = h(
      'ul',
      { class: 'ui-legend' },
      ...STATUS_HELP.map(([s, text]) =>
        h('li', {}, h('span', { class: `ui-status-dot is-${s}`, attrs: { 'aria-hidden': 'true' } }), h('strong', { text: STATUS_LABEL[s] }), h('span', { text })),
      ),
    );
    const iconList = h(
      'ul',
      { class: 'ui-icon-legend' },
      ...ICON_HELP.map(([icon, text]) => h('li', {}, h('span', { class: 'ui-icon-legend__icon', text: icon, attrs: { 'aria-hidden': 'true' } }), h('span', { text }))),
    );
    const shortcuts = h('dl', { class: 'ui-shortcuts' }, ...SHORTCUTS.flatMap(([k, text]) => [h('dt', {}, keys(k)), h('dd', { text })]));

    this.el = h(
      'dialog',
      { class: 'ui-dialog ui-help', attrs: { 'aria-labelledby': 'ui-help-title' } },
      h('div', { class: 'ui-dialog__head' }, h('h2', { text: tr('How to read the office'), attrs: { id: 'ui-help-title' } }), close),
      h(
        'div',
        { class: 'ui-dialog__body' },
        h('section', { class: 'ui-help__intro' }, h('p', { text: INTRO })),
        h('section', {}, h('h3', { text: 'Status' }), statusList),
        h('section', {}, h('h3', { text: tr('Activities') }), iconList),
        this.shellSection(),
        this.socialSection(),
        this.githubSection(),
        h(
          'section',
          {},
          h('h3', { text: tr('Controls') }),
          h(
            'ul',
            { class: 'ui-help__list' },
            h('li', { text: tr('Drag the office to move the camera and use the mouse wheel (or pinch) to zoom.') }),
            h('li', { text: tr('Click a character or room to see its details; double-click zooms the camera in.') }),
            h('li', { text: tr("Hover over a character to see what they're doing.") }),
            h('li', {
              text: tr("In an agent's details, “Open terminal” shows the session's conversation as in Claude Code (or Codex), live (requires local access, bind 127.0.0.1)."),
            }),
            h('li', {
              text: tr('With the habblaud-mensagens plugin (npm run mod:install), you can send messages to the main agent from its details or from the box at the bottom of the terminal: the text enters the session as if you had typed it. Enter sends, Shift+Enter adds a line break.'),
            }),
            h('li', {
              text: tr('In the terminal: search (magnifier or Ctrl/⌘+F), the “All / Prompts only / No tools” filter and a copy button on each entry. The clock in the top bar opens the history of sessions from the last 7 days, including ended ones.'),
            }),
            h('li', {
              text: tr('With the Habblaud mod installed (npm run mod:install, which includes the permissions plugin), an agent that “asks for permission” shows the command or edit in its details, along with the Approve, Deny and Answer in terminal buttons; an agent that asks a question shows the options (and an “Other” to write your own) so you can answer from here. The dialog stays open in the terminal: whichever answer comes first wins.'),
            }),
          ),
          shortcuts,
        ),
        this.usageSection(),
        this.codexSection(),
        this.antigravitySection(),
      ),
    );
    // A click on the backdrop (outside the content) closes it.
    this.el.addEventListener('click', (e) => {
      if (e.target === this.el) this.el.close();
    });
  }

  open(section?: HelpSection): void {
    if (!this.el.open) this.el.showModal();
    const target = section ? this.sections.get(section) : undefined;
    if (!target) return;
    // Scrolls to the requested section and highlights it for a moment.
    requestAnimationFrame(() => {
      target.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
      target.classList.remove('is-highlight');
      void target.offsetWidth;
      target.classList.add('is-highlight');
      const heading = target.querySelector<HTMLElement>('h3');
      heading?.focus({ preventScroll: true });
    });
  }

  /** Legend of the wait for a shell: the character's "comic escalation" as the shell takes longer. */
  private shellSection(): HTMLElement {
    const item = (emoji: string, text: string) =>
      h('li', {}, h('span', { class: 'ui-icon-legend__icon', text: emoji, attrs: { 'aria-hidden': 'true' } }), h('span', { text }));
    return h(
      'section',
      { class: 'ui-help__shell' },
      h('h3', { text: tr('Waiting on shell') }),
      h('p', {
        class: 'ui-help__lead',
        text:
          tr("When the agent ends its turn with a command running in the background (or sits on a command for more than 10 s), it doesn't wander off: ") +
          tr("it stays at its desk with the hourglass turning, the monitor shows the progress and a bubble says which shell it's waiting on and for how long. The longer it takes…"),
      }),
      h('ul', { class: 'ui-shell-legend' }, ...SHELL_STAGES.map((s) => item(s.emoji, s.help)), ...SHELL_END_HELP.map(([e, t]) => item(e, t))),
    );
  }

  /** Legend of social life: the hangouts of the idle, the personalities and the little coins. */
  private socialSection(): HTMLElement {
    const item = (emoji: string, text: string) =>
      h('li', {}, h('span', { class: 'ui-icon-legend__icon', text: emoji, attrs: { 'aria-hidden': 'true' } }), h('span', { text }));
    return h(
      'section',
      { class: 'ui-help__shell' },
      h('h3', { text: tr('Social life') }),
      h('p', {
        class: 'ui-help__lead',
        text:
          tr('When two or more agents have nothing to do (idle, or waiting on a shell for more than 40 s), they get together. Each one has 2 or 3 personality traits ') +
          tr("(competition, gossip, vanity, naps…), friendships and rivalries, and that decides what they'd rather do, with whom and what they talk about. ") +
          tr("The agent's details show its personality, wallet and statement; matches and bets show up in the feed."),
      }),
      h('ul', { class: 'ui-shell-legend' }, ...SOCIAL_HELP.map(([e, t]) => item(e, t))),
    );
  }

  /** Legend of GitHub in the office: party and alarm in the rooms. */
  private githubSection(): HTMLElement {
    const item = (emoji: string, text: string) =>
      h('li', {}, h('span', { class: 'ui-icon-legend__icon', text: emoji, attrs: { 'aria-hidden': 'true' } }), h('span', { text }));
    return h(
      'section',
      { class: 'ui-help__shell' },
      h('h3', { text: tr('GitHub in the office') }),
      h('p', {
        class: 'ui-help__lead',
        text:
          tr('What agents do on GitHub (gh pr create/merge, git push, gh run watch, gh pr checks, gh release create and the GitHub MCP) becomes a notice, ') +
          tr("goes into the feed and livens up the project's room. Only what happens live: anything already in the transcripts when Habblaud opened stays in the history only."),
      }),
      h('ul', { class: 'ui-shell-legend' }, ...GITHUB_HELP.map(([e, t]) => item(e, t))),
    );
  }

  private usageSection(): HTMLElement {
    const el = h(
      'section',
      { class: 'ui-help__usage', attrs: { 'aria-labelledby': 'ui-help-usage' } },
      h('h3', { text: tr('Accounts and usage'), tabIndex: -1, attrs: { id: 'ui-help-usage' } }),
      h(
        'ul',
        { class: 'ui-help__list' },
        h('li', { text: tr('The colored chip with the letter (C, D…) shows which Claude Code account each agent belongs to: each terminal shortcut uses a different config folder.') }),
        h('li', {}, accountSample('C', '#f08a3c'), tr(' Claude Code account · '), accountSample('X', '#a77bf3', true), tr(" Codex account (outlined chip, with the CODEX badge where there's room).")),
        h('li', {
          text: tr("At the top, each account shows its 5-hour session and weekly usage. The ↻ shows when each limit resets (a countdown if it's less than a day away). Green below 50%, amber up to 80% and red beyond that."),
        }),
        h('li', { text: tr('Old numbers are grayed out with their age next to them (e.g. “3 h ago”); a window that has reset since the reading shows “—” and “renewed”.') }),
      ),
      h('p', { class: 'ui-help__lead', text: tr("To see an account's usage (“no usage data”), in order of preference:") }),
      createUsageSetup(),
    );
    this.sections.set('usage', el);
    return el;
  }

  /** Codex in the office (the "How it works" on a Codex account's usage card opens here). */
  private codexSection(): HTMLElement {
    const el = h(
      'section',
      { class: 'ui-help__usage', attrs: { 'aria-labelledby': 'ui-help-codex' } },
      h('h3', { text: 'Codex', tabIndex: -1, attrs: { id: 'ui-help-codex' } }),
      h('ul', { class: 'ui-help__list' }, ...CODEX_HELP.map((text) => h('li', {}, ...richText(text)))),
    );
    this.sections.set('codex', el);
    return el;
  }

  /** Antigravity usage (the "How to enable" on an Antigravity usage card opens here). */
  private antigravitySection(): HTMLElement {
    const el = h(
      'section',
      { class: 'ui-help__usage', attrs: { 'aria-labelledby': 'ui-help-antigravity' } },
      h('h3', { text: tr('Antigravity usage'), tabIndex: -1, attrs: { id: 'ui-help-antigravity' } }),
      h('ul', { class: 'ui-help__list' }, ...ANTIGRAVITY_USAGE_HELP.map((text) => h('li', {}, ...richText(text)))),
      h('p', { class: 'ui-help__lead', text: tr('In the Habblaud folder, on the computer where you use Antigravity:') }),
      createUsageSetup(ANTIGRAVITY_USAGE_STEPS),
    );
    this.sections.set('antigravity', el);
    return el;
  }

  get isOpen(): boolean {
    return this.el.open;
  }
}

/** A sample account chip (legend). */
function accountSample(short: string, color: string, codex = false): HTMLElement {
  const chip = createAccountChip('sm');
  updateAccountChip(chip, { id: short, short, name: codex ? 'Codex' : tr('Account {0}', [short]), color, configDir: '', sessions: 0, usageStatus: 'disabled', ...(codex ? { provider: 'codex' as const } : {}) });
  chip.setAttribute('aria-hidden', 'true');
  return chip;
}
