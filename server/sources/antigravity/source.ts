// Antigravity CLI agent source (AgentSource 'antigravity', see sources/source.ts): watches the conversations of each
// Antigravity folder (~/.gemini/antigravity-cli) and feeds the Office. Read-only, by polling every second (fs.watch
// on conversations/ only speeds it up), with the files listed in files.ts and nothing else, always through copies.
//
// Reading: a conversation is copied and re-read only when the size or change time of its .db or -wal moved
// (CopyReader: the copy lives a moment in a private temporary folder, removed on stop()). Steps → activity in
// steps.ts. The working folder is the room; the first prompt, the title.
//
// Status: a step not finished, or the conversation written in the last RECENT_WRITE_MS, = 'working'; a finished model
// reply as the last step = 'idle'; 'working' with no write for QUIET_WINDOW_MS becomes 'idle'. Presence: the
// conversation leaves the office after QUIET_WINDOW_MS with no write. No tokens (see steps.ts), no messages, approvals
// or terminal view (no text transcript: transcriptPathOf is always undefined).
//
// Nested runs (nested.ts): a conversation that matches a running shell command of a session that tracks its shells
// becomes that agent's coworker (Office.addSub with provider 'antigravity' and the Antigravity account) instead of a
// main agent. A new conversation is held back for HOLD_MS before it is shown on its own, so a parent whose transcript
// is a moment late can still claim it (no arrive/leave ghost). A conversation already shown on its own that is still
// working moves under a parent that shows up later (after a restart the parents' commands are read again a moment
// after the boot): Office.dropMainQuietly, then addSub under the same id. Once a coworker, always a coworker: the link
// lives apart from the conversation record (CoworkerLink), follows the command when another agent of the session
// publishes it (Office.moveSub), and when the command ends the coworker is completed (completeSub), even if its file
// went away; the conversation is never shown on its own again. A command that runs `agy` itself with no conversation
// matched (or known) after PLACEHOLDER_DELAY_MS gets a placeholder coworker (the command as its title, the parent's
// account, no live activity): this part runs whenever the source is on, also with no Antigravity folder or without
// node:sqlite.
//
// Usage (opt-in): with the usage folder given, <usageDir>/antigravity-usage.json (written on the host by
// scripts/antigravity-usage.mjs) is read every USAGE_READ_MS, and only re-parsed when it changes. Its numbers go to the
// one Antigravity account or, with several, to the one in the standard folder (~/.gemini/antigravity-cli); with several
// and none there, to none. When the file disappears, the numbers are cleared. This part needs no node:sqlite either.
import { watch, type FSWatcher } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AgentStatus, SourceInfo } from '../../../shared/types';
import type { DetectedAccount } from '../../accounts/detect';
import type { AccountEntry, AccountsService } from '../../accounts/service';
import { errMsg, log } from '../../log';
import type { Office, TranscriptSummary } from '../../model/office';
import type { AgentSource } from '../source';
import { AntigravityUsageReader } from '../../accounts/antigravity-usage';
import { defaultAntigravityHome, detectAntigravityAccounts } from './accounts';
import { conversationSig, CONVERSATIONS_DIR, conversationsDir, CopyReader, isAntigravityHome, lastWriteOf, listConversationIds, loadSqlite, removeStaleCopies, sameSig, type FileSig, type SqliteModule } from './files';
import { commandHomes, matchParent, parentJobs, placeholderTitle, runsAgy, stableJobId, type ParentJob } from './nested';
import { conversationState, decodeTrajectory, type ConversationState } from './steps';
import { tr } from '../../../shared/i18n';

/** Written within this window: 'working' (a step may be in flight without a row yet). */
export const RECENT_WRITE_MS = 5_000;
/** No write for this long: 'idle' and, after it, out of the office. */
export const QUIET_WINDOW_MS = 30 * 60_000;
/** A new conversation waits this long for a parent before it is shown on its own. */
export const HOLD_MS = 3_000;
/** A command running `agy` with no conversation matched for this long gets a placeholder coworker. */
export const PLACEHOLDER_DELAY_MS = 5_000;
/** How often the usage file is checked (it is written every 5 minutes at most). */
export const USAGE_READ_MS = 5_000;
/** Full stat of every conversation file (the recent ones are checked every poll). */
const RESCAN_MS = 10_000;
/** Ids of conversations that became coworkers, kept so they are never shown on their own. */
const MAX_COWORKERS = 2_000;
const MAIN_ROLE = tr('Main agent (Antigravity)');
const COWORKER_ROLE = tr('Antigravity run');

export interface AntigravitySourceOptions {
  accounts: AccountsService;
  office: Office;
  /** Antigravity folders read by this process (in Docker, the mounted ones), one per account. May be empty. */
  dirs: string[];
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => number;
  pollMs?: number;
  /** Turns off fs.watch (tests). */
  watch?: boolean;
  /** node:sqlite (tests); default: loaded at runtime, undefined where missing. */
  sqlite?: SqliteModule | null;
  /** Where the private temporary folder goes (tests). */
  tmpRoot?: string;
  /** How many coworker links are kept (tests); default MAX_COWORKERS. */
  maxCoworkers?: number;
  /** Usage folder (HABBLAUD_USAGE_DIR, in Docker the mounted one) with antigravity-usage.json; without it, no usage. */
  usageDir?: string;
}

interface AntigravityAccount {
  id: string;
  dir: string;
  configDir: string;
  scanAt: number;
  error?: string;
}

interface Conversation {
  key: string;
  acc: AntigravityAccount;
  id: string;
  /** Signature of the files at the last stat. */
  seen?: FileSig;
  /** Signature of the files at the last good read. */
  readSig?: FileSig;
  state?: ConversationState;
  /** When this source first saw the conversation. */
  firstSeenAt: number;
  /** First seen after the boot (held back before it shows on its own). */
  fresh: boolean;
  /** Shown in the office as a main agent (a coworker is in AntigravitySource.coworkers instead). */
  shown?: 'main';
  /**
   * `ParentJob.key` of the command it joined: a coworker, never shown on its own, as long as this record lives (also
   * once its CoworkerLink was dropped to keep at most MAX_COWORKERS).
   */
  coworkerOf?: string;
  /** Highest step idx sent to the office as a main agent. */
  sentIdx: number;
}

/**
 * A conversation that joined a parent's command. Kept apart from the Conversation record, so that the coworker is
 * completed when the command ends even if the conversation file goes away (and goes on if it comes back).
 */
interface CoworkerLink {
  /** `ParentJob.key` of the command (same session and tool_use id, whichever agent publishes it). */
  jobKey: string;
  /** The agent it is a sub of now (moves to the main agent when the subagent that ran the command leaves). */
  parentId: string;
  /** Highest step idx sent to the office. */
  sentIdx: number;
  /** The command ended: completed, and never shown again. */
  done: boolean;
}

/** A placeholder coworker of a command (no conversation matched). */
interface Placeholder {
  subId: string;
  parentId: string;
}

export class AntigravitySource implements AgentSource {
  readonly provider = 'antigravity' as const;
  private accs: AntigravityAccount[] = [];
  private entries: readonly AccountEntry[] = [];
  private detected: DetectedAccount[] = [];
  private convs = new Map<string, Conversation>();
  /** Conversations that joined a parent (conversation key → link), never shown on their own. */
  private coworkers = new Map<string, CoworkerLink>();
  /** Placeholder coworkers by command key. */
  private placeholders = new Map<string, Placeholder>();
  private dirWatchers = new Map<string, FSWatcher>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private kick: ReturnType<typeof setTimeout> | null = null;
  private lastPollAt = 0;
  private readonly now: () => number;
  private readonly useWatch: boolean;
  private readonly reader?: CopyReader;
  private readonly homes: string[];
  private stopped = false;
  /** Why the conversations are not read (no node:sqlite), for sources(). */
  private readonly off?: string;
  private readonly usageReader?: AntigravityUsageReader;
  private readonly usageAccount?: string;
  private usageReadAt = -Infinity;

  constructor(private readonly opts: AntigravitySourceOptions) {
    this.now = opts.now ?? Date.now;
    this.useWatch = opts.watch ?? true;
    const env = opts.env ?? process.env;
    const home = opts.home ?? env.HOME ?? '';
    // Loaded only with an Antigravity folder to read: with none, no ExperimentalWarning at startup (the placeholder
    // coworkers below don't need it).
    const sqlite = opts.sqlite === undefined ? (opts.dirs.length ? loadSqlite() : undefined) : (opts.sqlite ?? undefined);
    const dirs = sqlite ? opts.dirs : [];
    // Without node:sqlite: nothing is read (the server's startup summary says so in one line; sources() gives the reason).
    if (!sqlite && opts.dirs.length) this.off = tr('node:sqlite is not available (Node 22.13 or newer needed)');
    if (sqlite) this.reader = new CopyReader(sqlite, opts.tmpRoot);
    const others = opts.accounts.allEntries();
    this.detected = detectAntigravityAccounts(opts.dirs, {
      env,
      home: opts.home,
      taken: { shorts: others.map((e) => e.detected.short), colors: others.map((e) => e.detected.color) },
    });
    this.entries = opts.accounts.setProviderAccounts(
      'antigravity',
      opts.dirs.map((dir, i) => ({ dir, detected: this.detected[i] })),
    );
    this.accs = this.entries.filter((e) => dirs.includes(e.dir)).map((e) => ({ id: e.id, dir: e.dir, configDir: e.detected.configDir, scanAt: -Infinity }));
    this.homes = commandHomes(home, this.entries.map((e) => e.detected.configDir));
    if (opts.usageDir) this.usageReader = new AntigravityUsageReader(opts.usageDir);
    this.usageAccount = usageAccountOf(this.entries, home);
  }

  /** The Antigravity account that gets the usage numbers, if any. */
  usageAccountId(): string | undefined {
    return this.usageReader ? this.usageAccount : undefined;
  }

  /** Antigravity accounts (final ids, in the AccountsService). */
  accountEntries(): readonly AccountEntry[] {
    return this.entries;
  }

  /** The conversations are read (node:sqlite is here and there is at least one folder). */
  reads(): boolean {
    return this.accs.length > 0;
  }

  start(): void {
    // Copies left in the temporary folder by a Habblaud that was killed before stop().
    if (this.reader) removeStaleCopies(this.opts.tmpRoot);
    this.boot();
    this.timer = setInterval(() => this.safePoll(), this.opts.pollMs ?? 1_000);
    this.timer.unref?.();
  }

  /** Rebuilds the open conversations without generating notices. Synchronous and short. */
  boot(): void {
    this.opts.office.beginBoot();
    try {
      this.poll(true);
    } finally {
      this.opts.office.endBoot();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.kick) clearTimeout(this.kick);
    this.timer = null;
    this.kick = null;
    for (const w of this.dirWatchers.values()) w.close();
    this.dirWatchers.clear();
    this.reader?.close();
  }

  sources(): SourceInfo[] {
    return this.entries.map((e) => {
      const acc = this.accs.find((a) => a.id === e.id);
      let sessions = 0;
      for (const c of this.convs.values()) if (c.acc === acc && c.shown === 'main' && this.opts.office.has(c.key)) sessions++;
      const error = this.off ?? acc?.error;
      const info: SourceInfo = { label: e.id, provider: 'antigravity', path: e.detected.configDir, sessions, ok: !error };
      if (error) info.error = error;
      return info;
    });
  }

  /** No text transcript: the terminal view is not available for Antigravity. */
  transcriptPathOf(): string | undefined {
    return undefined;
  }

  /** The decoded state of a conversation this source follows (history reuses it). */
  stateOf(account: string, id: string, sig: FileSig): ConversationState | undefined {
    const c = this.convs.get(`${account}:${id}`);
    return c?.state && sameSig(c.readSig, sig) ? c.state : undefined;
  }

  /** The private copy reader (history reads through it); undefined without node:sqlite. */
  copyReader(): CopyReader | undefined {
    return this.reader;
  }

  // ---------------------------------------------------------------- polling

  private safePoll(): void {
    try {
      this.poll(false);
    } catch (err) {
      log.warnOnce(`antigravity-poll:${errMsg(err)}`, tr('Antigravity: read cycle failed: {0}', [errMsg(err)]));
    }
  }

  private schedule(): void {
    if (this.kick || this.stopped) return;
    const wait = Math.max(60, 150 - (this.now() - this.lastPollAt));
    this.kick = setTimeout(() => {
      this.kick = null;
      this.safePoll();
    }, wait);
    this.kick.unref?.();
  }

  poll(boot = false): void {
    const now = (this.lastPollAt = this.now());
    this.syncUsage(now, boot);
    const office = this.opts.office;
    const jobs = parentJobs(office.list(), (roomId) => office.roomPath(roomId));
    const running = new Map(jobs.map((j) => [j.key, j]));
    const keep = new Set<string>();
    for (const acc of this.accs) {
      this.watchDir(join(acc.dir, CONVERSATIONS_DIR));
      const full = boot || now - acc.scanAt >= RESCAN_MS;
      if (full) {
        acc.scanAt = now;
        if (conversationsDir(acc.dir)) delete acc.error;
        else acc.error = isAntigravityHome(acc.dir) ? tr('conversations/ leads outside the Antigravity folder') : tr('conversations/ not found');
      }
      for (const id of listConversationIds(acc.dir)) {
        const key = `${acc.id}:${id}`;
        keep.add(key);
        let c = this.convs.get(key);
        if (!c) {
          c = { key, acc, id, firstSeenAt: now, fresh: !boot, sentIdx: -1 };
          this.convs.set(key, c);
        } else if (!full && !this.followed(c, now)) continue;
        try {
          this.sync(c, running, jobs, now, boot);
        } catch (err) {
          log.warnOnce(`antigravity-conv:${key}:${errMsg(err)}`, tr('Antigravity: conversation {0}: {1}', [key, errMsg(err)]));
        }
      }
    }
    for (const [key, c] of [...this.convs]) {
      if (keep.has(key)) continue;
      this.leave(c);
      this.convs.delete(key);
    }
    this.syncCoworkers(running);
    this.syncPlaceholders(jobs, running, now);
  }

  /** Checked on every poll (not only on the full rescan): written recently, or in the office. */
  private followed(c: Conversation, now: number): boolean {
    return !!c.shown || this.coworkers.get(c.key)?.done === false || (!!c.seen && now - lastWriteOf(c.seen) <= QUIET_WINDOW_MS);
  }

  /** One cycle of a conversation: re-read if its files moved, then place it (main, coworker or nothing). */
  private sync(c: Conversation, running: Map<string, ParentJob>, jobs: readonly ParentJob[], now: number, boot: boolean): void {
    const sig = conversationSig(c.acc.dir, c.id);
    if (!sig) {
      this.leave(c);
      return;
    }
    c.seen = sig;
    const recent = now - lastWriteOf(sig) <= QUIET_WINDOW_MS;
    if (!recent) {
      this.leave(c);
      delete c.state;
      delete c.readSig;
      return;
    }
    if (!c.state || !sameSig(c.readSig, sig)) this.read(c);
    const st = c.state;
    if (!st?.cwd) return;
    if (c.coworkerOf !== undefined || this.coworkers.has(c.key)) return; // syncCoworkers takes care of it
    const match = matchParent({ cwd: st.cwd, startedAt: st.startedAt ?? lastWriteOf(sig) }, jobs, this.homes, this.claimedJobs());
    if (c.shown === 'main') {
      // Shown on its own while its parent's commands were not known yet (e.g. right after a restart, before the
      // parent's transcript is read again): still running and now matched, it moves under that parent quietly.
      if (match && this.statusOf(c, now) === 'working' && this.opts.office.dropMainQuietly(c.key)) {
        delete c.shown;
        this.joinParent(c, match, now);
        return;
      }
      this.toOffice(c, now, !boot);
      return;
    }
    if (match) {
      this.joinParent(c, match, now);
      return;
    }
    // Held back: a parent whose transcript is late may still claim it.
    if (c.fresh && now - c.firstSeenAt < HOLD_MS) return;
    this.enterMain(c, now, !boot);
  }

  private read(c: Conversation): void {
    const data = this.reader?.read(c.acc.dir, c.id);
    if (!data) return; // missing, moving or unreadable: tried again on the next poll
    c.readSig = data.sig;
    c.state = conversationState(data.rows, decodeTrajectory(data.trajectory), c.key, data.earlierToolSteps);
  }

  /** Status from the steps and the last write. */
  private statusOf(c: Conversation, now: number): AgentStatus {
    const st = c.state;
    const quiet = c.seen ? now - lastWriteOf(c.seen) : Infinity;
    if (quiet <= RECENT_WRITE_MS) return 'working';
    if (st && (st.busy || !st.turnOver) && quiet <= QUIET_WINDOW_MS) return 'working';
    return 'idle';
  }

  private summaryOf(c: Conversation): TranscriptSummary {
    const st = c.state;
    const summary: TranscriptSummary = { tasks: [], stats: { ...(st?.stats ?? { toolCalls: 0, tokensIn: 0, tokensOut: 0, subagents: 0 }) } };
    if (!st) return summary;
    if (st.title) summary.title = st.title;
    if (st.startedAt !== undefined) {
      summary.startedAt = st.startedAt;
      summary.firstAt = st.startedAt;
    }
    if (st.lastAt !== undefined) summary.lastAt = st.lastAt;
    return summary;
  }

  private enterMain(c: Conversation, now: number, live: boolean): void {
    const st = c.state;
    if (!st?.cwd) return;
    const office = this.opts.office;
    // Back within the grace period: what was already sent stays (no repeats in the long history).
    if (!office.has(c.key)) c.sentIdx = -1;
    office.addMain({
      id: c.key,
      provider: 'antigravity',
      account: c.acc.id,
      sessionId: c.id,
      cwd: st.cwd,
      role: MAIN_ROLE,
      startedAt: st.startedAt ?? now,
      status: this.statusOf(c, now),
    });
    if (!office.has(c.key)) return;
    c.shown = 'main';
    c.sentIdx = this.sendActivities(c.state, c.key, c.sentIdx, false);
    this.toOffice(c, now, live);
  }

  /** Main agent: new steps, status and summary. */
  private toOffice(c: Conversation, now: number, live: boolean): void {
    const office = this.opts.office;
    if (!office.has(c.key) || office.get(c.key)?.status === 'offline') {
      // Left (grace over, or closed): shown again from scratch.
      delete c.shown;
      this.enterMain(c, now, live);
      return;
    }
    c.sentIdx = this.sendActivities(c.state, c.key, c.sentIdx, live);
    office.setStatus(c.key, this.statusOf(c, now));
    office.applyTranscript(c.key, this.summaryOf(c));
    office.fillWorkingActivity(c.key);
  }

  /** Steps after `sentIdx` go to the agent `id` (live = to the feed too); returns the new highest idx sent. */
  private sendActivities(state: ConversationState | undefined, id: string, sentIdx: number, live: boolean): number {
    for (const s of state?.activities ?? []) {
      if (s.idx <= sentIdx) continue;
      this.opts.office.addActivity(id, { ...s.activity, id: `${id}#step:${s.idx}` }, true, { feed: live });
    }
    return state ? Math.max(sentIdx, state.lastIdx) : sentIdx;
  }

  /** A main agent leaves the office (a coworker ends with its command, in syncCoworkers). */
  private leave(c: Conversation): void {
    if (c.shown !== 'main') return;
    this.opts.office.closeMain(c.key);
    delete c.shown;
  }

  /** Commands that already have a conversation (preferred less when matching). */
  private claimedJobs(): Set<string> {
    return new Set([...this.coworkers.values()].map((l) => l.jobKey));
  }

  // ---------------------------------------------------------------- usage

  /** Every USAGE_READ_MS: the helper's file to the usage account (cleared when the file goes away). */
  syncUsage(now: number, force = false): void {
    const id = this.usageAccount;
    if (!this.usageReader || !id || (!force && now - this.usageReadAt < USAGE_READ_MS)) return;
    this.usageReadAt = now;
    const r = this.usageReader.read(now);
    if (r.state === 'ok') this.opts.accounts.setUsage(id, r.usage);
    else if (r.state === 'missing') this.opts.accounts.clearUsage(id, 'antigravity');
    // 'bad' (too big or broken): ignored; the last numbers stay and turn outdated.
  }

  // ---------------------------------------------------------------- coworkers

  private joinParent(c: Conversation, pj: ParentJob, now: number): void {
    const st = c.state;
    const office = this.opts.office;
    const added = office.addSub({
      id: c.key,
      parentId: pj.parentId,
      sessionId: c.id,
      role: COWORKER_ROLE,
      title: st?.title ?? placeholderTitle(pj.job.command),
      background: pj.job.background,
      startedAt: st?.startedAt ?? now,
      provider: 'antigravity',
      account: c.acc.id,
    });
    if (!added) return;
    const link: CoworkerLink = { jobKey: pj.key, parentId: pj.parentId, sentIdx: -1, done: false };
    this.coworkers.set(c.key, link);
    c.coworkerOf = pj.key;
    this.forgetOldCoworkers(c.key);
    // A placeholder for the same command is no longer needed.
    const ph = this.placeholders.get(pj.key);
    if (ph) office.completeSub(ph.subId, { notify: false });
    link.sentIdx = this.sendActivities(st, c.key, link.sentIdx, false);
    office.applyTranscript(c.key, this.summaryOf(c));
  }

  /**
   * Keeps at most MAX_COWORKERS links: the oldest finished ones go first (never a running one). A conversation still
   * listed stays a coworker through its record (Conversation.coworkerOf).
   */
  private forgetOldCoworkers(keep: string): void {
    const max = this.opts.maxCoworkers ?? MAX_COWORKERS;
    for (const [key, link] of this.coworkers) {
      if (this.coworkers.size <= max) return;
      if (link.done && key !== keep) this.coworkers.delete(key);
    }
  }

  /**
   * Coworkers, whether or not their conversation file is still listed: new steps while the command runs; moved to
   * the agent that publishes the command now (the subagent that ran it left); completed when it ends.
   */
  private syncCoworkers(running: Map<string, ParentJob>): void {
    const office = this.opts.office;
    for (const [key, link] of this.coworkers) {
      if (link.done) continue;
      const pj = running.get(link.jobKey);
      if (!pj || office.isSubDone(key) || !office.has(key)) {
        office.completeSub(key);
        link.done = true;
        continue;
      }
      if (pj.parentId !== link.parentId && office.moveSub(key, pj.parentId)) link.parentId = pj.parentId;
      const c = this.convs.get(key);
      if (!c?.state) continue;
      link.sentIdx = this.sendActivities(c.state, key, link.sentIdx, true);
      office.applyTranscript(key, this.summaryOf(c));
      office.fillWorkingActivity(key);
    }
  }

  /**
   * Does a conversation this source knows match the command (then it gets no placeholder)? A conversation that joined
   * another command is that command's, not this one's.
   */
  private hasConversation(pj: ParentJob): boolean {
    for (const c of this.convs.values()) {
      const linked = this.coworkers.get(c.key)?.jobKey ?? c.coworkerOf;
      if (linked !== undefined && linked !== pj.key) continue;
      const st = c.state;
      if (st?.cwd && c.seen && matchParent({ cwd: st.cwd, startedAt: st.startedAt ?? lastWriteOf(c.seen) }, [pj], this.homes)) return true;
    }
    return false;
  }

  /** Commands that run `agy` with no conversation matched: a placeholder coworker while they run. */
  private syncPlaceholders(jobs: readonly ParentJob[], running: Map<string, ParentJob>, now: number): void {
    const office = this.opts.office;
    const matched = this.claimedJobs();
    for (const [jobKey, ph] of [...this.placeholders]) {
      const pj = running.get(jobKey);
      if (pj && !matched.has(jobKey)) {
        if (pj.parentId !== ph.parentId && office.moveSub(ph.subId, pj.parentId)) ph.parentId = pj.parentId;
        continue;
      }
      // The command ended (delivered), or a conversation took its place (quietly).
      office.completeSub(ph.subId, pj ? { notify: false } : {});
      if (!pj) this.placeholders.delete(jobKey);
    }
    for (const pj of jobs) {
      if (this.placeholders.has(pj.key) || matched.has(pj.key) || !runsAgy(pj.job.command)) continue;
      if (now - pj.job.startedAt < PLACEHOLDER_DELAY_MS || this.hasConversation(pj)) continue;
      const id = `${pj.parentId}#agy:${stableJobId(pj.job)}`;
      const added = office.addSub({
        id,
        parentId: pj.parentId,
        sessionId: pj.sessionId,
        role: COWORKER_ROLE,
        title: placeholderTitle(pj.job.command),
        background: pj.job.background,
        startedAt: pj.job.startedAt,
        provider: 'antigravity',
      });
      if (added) this.placeholders.set(pj.key, { subId: id, parentId: pj.parentId });
    }
  }

  // ---------------------------------------------------------------- fs.watch (accelerator)

  private watchDir(dir: string): void {
    if (!this.useWatch || this.dirWatchers.has(dir)) return;
    try {
      const w = watch(dir, { persistent: false }, () => this.schedule());
      w.on('error', () => {
        w.close();
        this.dirWatchers.delete(dir);
      });
      this.dirWatchers.set(dir, w);
    } catch {
      // not supported (or the folder doesn't exist yet): polling covers it
    }
  }
}

/** The standard Antigravity folder, on this machine or (in Docker) the host path the account came with. */
function isStandardFolder(e: AccountEntry, home: string): boolean {
  const std = defaultAntigravityHome(home);
  if (resolve(e.dir) === std || resolve(e.detected.configDir) === std) return true;
  return /[\\/]\.gemini[\\/]antigravity-cli[\\/]?$/.test(e.detected.configDir);
}

/** Account for the usage: the only one or, with several, the single one in the standard folder; otherwise none. */
export function usageAccountOf(entries: readonly AccountEntry[], home: string): string | undefined {
  if (entries.length === 1) return entries[0].id;
  const std = entries.filter((e) => isStandardFolder(e, home));
  return std.length === 1 ? std[0].id : undefined;
}
