// Antigravity CLI history (the 'antigravity' HistoryProvider, see sources/source.ts): the recent conversations of each
// Antigravity folder (open or already ended), listed from conversations/<id>.db (and its -wal) modified in the last
// 7 days, with the title (first prompt), the working folder and the times. Each one is read from a private copy
// (files.ts, CopyReader) only when its files moved, with cache; a conversation the source already follows is not read
// again. Opening one shows its summary only: there is no text transcript to play back, so resolve() never gives a
// file (and the deliveries skip these sessions).
import type { RecentSession } from '../../../shared/types';
import { errMsg, log } from '../../log';
import { HISTORY_LIMIT, HISTORY_MAX_AGE_MS } from '../history';
import type { HistoryProvider, HistoryResolveResult } from '../source';
import { encodeCwd } from '../watcher';
import { CONVERSATIONS_DIR, conversationSig, isConversationId, lastWriteOf, listConversationIds, sameSig, type CopyReader, type FileSig } from './files';
import { conversationState, decodeTrajectory, type ConversationState } from './steps';
import { tr } from '../../../shared/i18n';

export interface AntigravityHistoryAccount {
  id: string;
  /** Antigravity folder read by this process (in Docker, the mounted one). */
  dir: string;
}

export interface AntigravityHistoryOptions {
  accounts: () => readonly AntigravityHistoryAccount[];
  reader: CopyReader;
  /** The state the source already decoded for these files, if any (no second copy). */
  stateOf?: (account: string, id: string, sig: FileSig) => ConversationState | undefined;
  /** Main agent of the conversation, if it is still open in the office. */
  openAgentOf: (account: string, sessionId: string) => string | undefined;
  now?: () => number;
  maxAgeMs?: number;
  limit?: number;
}

/** What the history shows of a conversation. */
export interface ConversationSummary {
  cwd?: string;
  title?: string;
  firstAt?: number;
  lastAt?: number;
}

interface Candidate {
  account: string;
  dir: string;
  id: string;
  sig: FileSig;
}

export class AntigravityHistory implements HistoryProvider {
  readonly provider = 'antigravity' as const;
  private cache = new Map<string, { sig: FileSig; summary: ConversationSummary }>();
  private readonly now: () => number;
  private readonly maxAgeMs: number;
  private readonly limit: number;

  constructor(private readonly opts: AntigravityHistoryOptions) {
    this.now = opts.now ?? Date.now;
    this.maxAgeMs = opts.maxAgeMs ?? HISTORY_MAX_AGE_MS;
    this.limit = opts.limit ?? HISTORY_LIMIT;
  }

  hasAccount(account: string): boolean {
    return this.opts.accounts().some((a) => a.id === account);
  }

  async list(): Promise<RecentSession[]> {
    const now = this.now();
    const all: Candidate[] = [];
    for (const acc of this.opts.accounts()) {
      for (const id of listConversationIds(acc.dir)) {
        const sig = conversationSig(acc.dir, id);
        if (sig && now - lastWriteOf(sig) <= this.maxAgeMs) all.push({ account: acc.id, dir: acc.dir, id, sig });
      }
    }
    all.sort((a, b) => lastWriteOf(b.sig) - lastWriteOf(a.sig));
    const picked = all.slice(0, this.limit);
    const keep = new Set(picked.map((c) => `${c.account}:${c.id}`));
    for (const k of this.cache.keys()) if (!keep.has(k)) this.cache.delete(k);

    const out: RecentSession[] = [];
    for (const c of picked) {
      const s = await this.summaryOf(c);
      const agentId = this.opts.openAgentOf(c.account, c.id);
      const r: RecentSession = {
        account: c.account,
        provider: 'antigravity',
        sessionId: c.id,
        projectDir: s.cwd ? encodeCwd(s.cwd) : CONVERSATIONS_DIR,
        lastAt: s.lastAt ?? Math.round(lastWriteOf(c.sig)),
        size: c.sig.size + c.sig.walSize,
        open: !!agentId,
      };
      if (s.cwd) r.project = s.cwd;
      if (s.title) r.title = s.title;
      if (s.firstAt !== undefined) r.firstAt = s.firstAt;
      if (agentId) r.agentId = agentId;
      out.push(r);
    }
    return out.sort((a, b) => b.lastAt - a.lastAt);
  }

  /** No playback for Antigravity (no text transcript): a known conversation answers 404 with the reason. */
  resolve(account: string, sessionId: string): HistoryResolveResult {
    if (!isConversationId(sessionId)) return { status: 400, error: tr('invalid session id') };
    if (!this.hasAccount(account)) return { status: 404, error: tr('unknown account') };
    return { status: 404, error: tr('the conversation view is not available for Antigravity') };
  }

  private async summaryOf(c: Candidate): Promise<ConversationSummary> {
    const key = `${c.account}:${c.id}`;
    const hit = this.cache.get(key);
    if (hit && sameSig(hit.sig, c.sig)) return hit.summary;
    let state = this.opts.stateOf?.(c.account, c.id, c.sig);
    if (!state) {
      // One copy at a time, letting the event loop breathe between them.
      await new Promise<void>((done) => setImmediate(done));
      try {
        const data = this.opts.reader.read(c.dir, c.id);
        if (data) state = conversationState(data.rows, decodeTrajectory(data.trajectory), key, data.earlierToolSteps);
      } catch (err) {
        log.warnOnce(`antigravity-history:${errMsg(err)}`, tr('Antigravity history: unreadable conversation ({0}).', [errMsg(err)]));
      }
    }
    const summary: ConversationSummary = {};
    if (state?.cwd) summary.cwd = state.cwd;
    if (state?.title) summary.title = state.title;
    if (state?.startedAt !== undefined) summary.firstAt = state.startedAt;
    if (state?.lastAt !== undefined) summary.lastAt = state.lastAt;
    // Unreadable now (moving, broken or too large): not cached; the reader copies it again only once its files move.
    if (state) this.cache.set(key, { sig: c.sig, summary });
    return summary;
  }
}
