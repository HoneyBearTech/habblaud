// 'antigravity' usage source: <usageDir>/antigravity-usage.json, written on the host by scripts/antigravity-usage.mjs
// (from `agy usage --json`, every 5 minutes, opt-in: npm run antigravity-usage:install). The server only reads this
// small file (re-read only when its size or date changes); it never runs `agy`, makes no network call and reads no
// credentials.
//
// Format (the helper writes ONLY this):
//   {"fetchedAt": 1790000000000, "groups": [{"name": "Main Models", "limits": [
//     {"id": "main-5h", "window": "5h", "remaining_fraction": 0.88, "reset_time": "2026-12-02T22:48:28.000Z"},
//     {"id": "main-weekly", "window": "weekly", "remaining_fraction": 0.96, "reset_time": "2026-12-08T14:33:02.000Z"}]}]}
// Used = 100% minus the fraction left. A limit not used yet comes with no reset_time (it used to be a date in
// 1970): it becomes 0% with no reset time (not "just renewed"). A limit with no usable reset time but some use keeps its
// percent, with no reset time.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AccountUsage, UsageGroup, UsageWindow } from '../../shared/types';
import { toEpochMs } from './usage';

/** File name in the usage folder (the statusline reader skips it). */
export const ANTIGRAVITY_USAGE_FILE = 'antigravity-usage.json';
/** The helper writes well under 2 KB: anything bigger is not from it. */
const MAX_FILE_BYTES = 64 * 1024;
const MAX_GROUPS = 8;
const MAX_LIMITS = 8;
const MAX_NAME = 100;
/** A reset time before this is "not used yet" (Antigravity used to send 1 January 1970). */
const UNUSED_BEFORE = Date.UTC(2001, 0, 1);

function windowOf(raw: Record<string, unknown>): UsageWindow | undefined {
  const left = raw.remaining_fraction;
  if (typeof left !== 'number' || !Number.isFinite(left)) return undefined;
  const utilization = Math.min(100, Math.max(0, (1 - left) * 100));
  const resetsAt = toEpochMs(raw.reset_time);
  // No usable reset time: the percent still comes from the fraction left (an unused limit, fraction 1, is 0%).
  if (resetsAt === undefined || resetsAt < UNUSED_BEFORE) return { utilization };
  return { utilization, resetsAt };
}

/**
 * Parses the content of the helper's file. `mtimeMs` is used when `fetchedAt` is missing; a date in the future
 * (different clocks) is capped at `now`. Undefined when broken or with no usable limit.
 */
export function parseAntigravityUsage(raw: string, now: number, mtimeMs?: number): AccountUsage | undefined {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return undefined;
  const r = j as Record<string, unknown>;
  const fetched = toEpochMs(r.fetchedAt) ?? (mtimeMs !== undefined ? Math.round(mtimeMs) : undefined);
  if (fetched === undefined || !Array.isArray(r.groups)) return undefined;
  const groups: UsageGroup[] = [];
  for (const g of r.groups.slice(0, MAX_GROUPS) as unknown[]) {
    if (!g || typeof g !== 'object') continue;
    const gr = g as Record<string, unknown>;
    const name = typeof gr.name === 'string' ? gr.name.trim().slice(0, MAX_NAME) : '';
    if (!name || !Array.isArray(gr.limits)) continue;
    const group: UsageGroup = { name };
    for (const l of gr.limits.slice(0, MAX_LIMITS) as unknown[]) {
      if (!l || typeof l !== 'object') continue;
      const lr = l as Record<string, unknown>;
      const key = lr.window === '5h' ? 'fiveHour' : lr.window === 'weekly' ? 'sevenDay' : undefined;
      if (!key || group[key]) continue;
      const w = windowOf(lr);
      if (w) group[key] = w;
    }
    if (group.fiveHour || group.sevenDay) groups.push(group);
  }
  if (!groups.length) return undefined;
  return { source: 'antigravity', fetchedAt: Math.min(now, fetched), groups };
}

export type AntigravityUsageRead = { state: 'ok'; usage: AccountUsage } | { state: 'missing' } | { state: 'bad' };

/** Reads <dir>/antigravity-usage.json, re-parsing only when its size or date changed. */
export class AntigravityUsageReader {
  readonly file: string;
  private cache?: { size: number; mtimeMs: number; usage?: AccountUsage };

  constructor(dir: string) {
    this.file = join(dir, ANTIGRAVITY_USAGE_FILE);
  }

  /** 'missing' = no file (the numbers are cleared); 'bad' = too big or broken (ignored). */
  read(now: number): AntigravityUsageRead {
    let size: number;
    let mtimeMs: number;
    try {
      const st = statSync(this.file);
      if (!st.isFile()) throw new Error('not a file');
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      this.cache = undefined;
      return { state: 'missing' };
    }
    const c = this.cache;
    if (c && c.size === size && c.mtimeMs === mtimeMs) return c.usage ? { state: 'ok', usage: c.usage } : { state: 'bad' };
    let usage: AccountUsage | undefined;
    if (size <= MAX_FILE_BYTES) {
      try {
        usage = parseAntigravityUsage(readFileSync(this.file, 'utf8'), now, mtimeMs);
      } catch {
        return { state: 'bad' }; // gone between the stat and the read: tried again next time
      }
    }
    this.cache = { size, mtimeMs, usage };
    return usage ? { state: 'ok', usage } : { state: 'bad' };
  }
}
