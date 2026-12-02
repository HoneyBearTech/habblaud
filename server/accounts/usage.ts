// Plan usage (5h session and weekly) per account, coming from local sources:
// - 'statusline': rate_limits that Claude Code sends to the statusline, written by
//   scripts/statusline-tap.mjs (recommended: live);
// - 'cache': cachedUsageUtilization written by Claude Code itself (when someone runs /usage);
// - 'codex': rate_limits from the Codex session files, pushed by the Codex source (AccountsService.setUsage);
// - 'copilot': AI credits counted from the Copilot session files, pushed by the Copilot source. It is a running count
//   kept up to date by the source (not a reading that ages), so it never goes "stale";
// - 'antigravity': the 5h and weekly limits of each model group, written to the usage folder by the helper on the host
//   (scripts/antigravity-usage.mjs) and pushed by the Antigravity source (antigravity-usage.ts).
// The source with the most recent numbers always counts (highest fetchedAt). None of them reads credentials
// or makes network calls: they are only files that Claude Code already writes on the machine.
import type { AccountInfo, AccountUsage, UsageWindow } from '../../shared/types';

export type UsageSource = AccountUsage['source'];
export type UsageStatus = AccountInfo['usageStatus'];

/** Numbers older than 30 min are displayed as "outdated". */
export const STALE_AFTER_MS = 30 * 60_000;
const WINDOW_KEYS = ['fiveHour', 'sevenDay', 'sevenDayOpus', 'sevenDaySonnet'] as const;
const GROUP_WINDOW_KEYS = ['fiveHour', 'sevenDay'] as const;

function num(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

/** Converts an ISO date, epoch in ms or epoch in seconds to epoch ms. */
export function toEpochMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
  if (typeof v === 'string' && v.trim()) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

/** A window in the Claude Code format ({utilization, resets_at}) -> UsageWindow. */
function parseWindow(raw: unknown): UsageWindow | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const u = num(r.utilization);
  if (u === undefined) return undefined;
  const w: UsageWindow = { utilization: Math.min(100, Math.max(0, u)) };
  const resets = toEpochMs(r.resets_at ?? r.resetsAt);
  if (resets !== undefined) w.resetsAt = resets;
  return w;
}

/**
 * Normalizes the usage windows in the format that Claude Code writes (/usage cache) and sends to the
 * statusline: {five_hour, seven_day, seven_day_opus, seven_day_sonnet, ...}. No window at all -> undefined.
 */
export function usageFromWindows(raw: unknown, source: UsageSource, fetchedAt: number): AccountUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const usage: AccountUsage = { source, fetchedAt };
  const five = parseWindow(r.five_hour);
  const week = parseWindow(r.seven_day);
  const opus = parseWindow(r.seven_day_opus);
  const sonnet = parseWindow(r.seven_day_sonnet);
  if (five) usage.fiveHour = five;
  if (week) usage.sevenDay = week;
  if (opus) usage.sevenDayOpus = opus;
  if (sonnet) usage.sevenDaySonnet = sonnet;
  return five || week || opus || sonnet ? usage : undefined;
}

/** `cachedUsageUtilization` from .claude.json ({fetchedAtMs, utilization:{...}}) -> AccountUsage. */
export function usageFromCache(cached: unknown): AccountUsage | undefined {
  if (!cached || typeof cached !== 'object') return undefined;
  const c = cached as Record<string, unknown>;
  const fetchedAt = toEpochMs(c.fetchedAtMs ?? c.fetchedAt);
  if (fetchedAt === undefined) return undefined;
  return usageFromWindows(c.utilization, 'cache', fetchedAt);
}

/**
 * Windows whose reset has already passed since the collection are left WITH NO DATA (they are omitted): the old
 * percentage no longer counts and there is no way to know how much was already used in the new window — showing
 * 0% would make the quota look full. They show up again when the source brings new numbers.
 */
export function rollover(usage: AccountUsage, now: number): AccountUsage {
  const out: AccountUsage = { ...usage };
  for (const key of WINDOW_KEYS) {
    const w = usage[key];
    if (w?.resetsAt !== undefined && w.resetsAt <= now) delete out[key];
  }
  // Antigravity: the same rule for each model group's windows (the group itself stays, so it keeps its place).
  if (usage.groups) {
    out.groups = usage.groups.map((g) => {
      const next = { ...g };
      for (const key of GROUP_WINDOW_KEYS) {
        const w = g[key];
        if (w?.resetsAt !== undefined && w.resetsAt <= now) delete next[key];
      }
      return next;
    });
  }
  return out;
}

export interface UsageView {
  usage?: AccountUsage;
  status: UsageStatus;
}

/** Keeps the numbers of each source per account and decides what to display. */
export class UsageStore {
  private entries = new Map<string, Map<UsageSource, AccountUsage>>();

  /** Records numbers from a source. Returns true if something changed. */
  set(accountId: string, usage: AccountUsage): boolean {
    let m = this.entries.get(accountId);
    if (!m) this.entries.set(accountId, (m = new Map()));
    const prev = m.get(usage.source);
    m.set(usage.source, usage);
    return JSON.stringify(prev) !== JSON.stringify(usage);
  }

  clear(accountId: string, source: UsageSource): boolean {
    return this.entries.get(accountId)?.delete(source) ?? false;
  }

  /** Forgets all the origins of the account (it left). Returns true if there was something. */
  forget(accountId: string): boolean {
    const had = !!this.entries.get(accountId)?.size;
    this.entries.delete(accountId);
    return had;
  }

  view(accountId: string, now: number): UsageView {
    const all = [...(this.entries.get(accountId)?.values() ?? [])];
    const best = all.reduce<AccountUsage | undefined>((acc, u) => (!acc || u.fetchedAt > acc.fetchedAt ? u : acc), undefined);
    if (!best) return { status: 'disabled' };
    const stale = best.source !== 'copilot' && now - best.fetchedAt > STALE_AFTER_MS;
    return { usage: rollover(best, now), status: stale ? 'stale' : 'ok' };
  }
}
