import { describe, expect, it } from 'vitest';
import type { AccountInfo, CreditUsage } from '../../../shared/types';
import { antigravityUsageNote, cardState, codexUsageNote, copilotCounting, copilotCredits, copilotUsageNote, creditsBar, creditsResetText, showsUsageAge, sourceLabel, usageMessage, usageSubtitle } from './usage';

const MIN = 60_000;
type Acc = Pick<AccountInfo, 'usage' | 'usageStatus' | 'provider' | 'email' | 'plan' | 'configDir'>;
const codex = (over: Partial<Acc> = {}): Acc => ({ provider: 'codex', usageStatus: 'ok', configDir: '~/.codex', plan: 'Team', ...over });
const win = { utilization: 42, resetsAt: 10 * 60 * MIN };

describe('sourceLabel', () => {
  it('says who recorded the live usage', () => {
    expect(sourceLabel({ source: 'statusline', via: 'mod', fetchedAt: 0 })).toBe('live (Habblaud mod)');
    expect(sourceLabel({ source: 'statusline', via: 'tap', fetchedAt: 0 })).toBe('live (Claude Code statusline)');
    expect(sourceLabel({ source: 'statusline', fetchedAt: 0 })).toBe('live (Claude Code statusline)');
    expect(sourceLabel({ source: 'cache', fetchedAt: 0 })).toBe('Claude Code /usage cache');
    expect(sourceLabel({ source: 'codex', fetchedAt: 0 })).toBe('Codex files');
  });
});

describe('usage card of a Codex account', () => {
  it('"no quota" is a state of its own (never 0% or "no data")', () => {
    const noQuota = codex({ usage: { source: 'codex', noQuota: true, fetchedAt: 0 } });
    expect(cardState(noQuota)).toBe('noquota');
    expect(usageMessage(noQuota)).toEqual(['no quota', 'no quota']);
    expect(codexUsageNote(noQuota, 3 * MIN)).toMatch(/^At the last reading \(3 min ago\), the account had no quota or credits .*It's not 0%/);
    expect(cardState(codex({ usage: { source: 'codex', fiveHour: win, fetchedAt: 0 } }))).toBe('ok');
    expect(cardState(codex({ usage: { source: 'codex', fiveHour: win, fetchedAt: 0 }, usageStatus: 'stale' }))).toBe('stale');
    expect(cardState(codex())).toBe('empty');
  });

  it('the age always shows in Codex (it only renews with a session running); in Claude Code, only when it is old', () => {
    const fresh = { source: 'codex' as const, fiveHour: win, fetchedAt: 0 };
    expect(showsUsageAge(codex({ usage: fresh }))).toBe(true);
    expect(showsUsageAge(codex({ usage: { source: 'codex', noQuota: true, fetchedAt: 0 } }))).toBe(true);
    expect(showsUsageAge(codex())).toBe(false);
    expect(showsUsageAge({ usage: { ...fresh, source: 'statusline' }, usageStatus: 'ok' })).toBe(false);
    expect(showsUsageAge({ usage: { ...fresh, source: 'cache' }, usageStatus: 'stale' })).toBe(true);
    expect(codexUsageNote(codex({ usage: fresh }), 12 * MIN)).toBe('Codex only records usage while a session is running: these numbers are from the last reading (12 min ago).');
  });

  it('no numbers: there is nothing to install; under the name, the plan (no email)', () => {
    expect(usageMessage(codex())).toEqual(['no data yet', 'no data']);
    expect(codexUsageNote(codex(), 0)).toBe('Nothing to install: the numbers arrive with the next Codex session.');
    expect(usageSubtitle(codex())).toBe('Team plan');
    expect(usageSubtitle(codex({ plan: undefined }))).toBe('Codex');
    // Claude Code: as before.
    expect(usageMessage({ usageStatus: 'disabled' })).toEqual(['no usage data', 'no data']);
    expect(usageSubtitle({ email: 'a@b.c', configDir: '~/.claude' })).toBe('a@b.c');
    expect(usageSubtitle({ configDir: '~/.claude' })).toBe('~/.claude');
    expect(codexUsageNote({ usageStatus: 'ok' }, 0)).toBe('');
  });
});

describe('usage card of a Copilot account', () => {
  const DAY = 24 * 60 * MIN;
  const cop = (credits?: Partial<CreditUsage>): Acc =>
    credits
      ? { provider: 'copilot', usageStatus: 'ok', configDir: '~/.copilot', usage: { source: 'copilot', credits: { month: 140, today: 35, resetsAt: 16 * DAY, ...credits }, fetchedAt: 0 } }
      : { provider: 'copilot', usageStatus: 'disabled', configDir: '~/.copilot' };

  it('no AI credits this month: a message, no bar and nothing to set up', () => {
    expect(cardState(cop())).toBe('empty');
    expect(usageMessage(cop())).toEqual(['No Copilot AI credits used this month', 'no credits']);
    expect(copilotCredits(cop())).toBeUndefined();
    expect(copilotUsageNote(cop())).toMatch(/on this computer/);
    expect(copilotUsageNote(cop())).toMatch(/Set HABBLAUD_COPILOT_CREDIT_LIMIT to show a bar\.$/);
    expect(copilotUsageNote(codex())).toBe('');
    expect(codexUsageNote(cop(), 0)).toBe('');
    expect(showsUsageAge(cop())).toBe(false);
    expect(usageSubtitle(cop())).toBe('on this computer');
  });

  it('while the session files are read for the first time: "counting", never "none used"', () => {
    const a: Acc = { provider: 'copilot', usageStatus: 'ok', configDir: '~/.copilot', usage: { source: 'copilot', counting: true, fetchedAt: 0 } };
    expect(copilotCounting(a)).toBe(true);
    expect(copilotCounting(cop())).toBe(false);
    expect(copilotCredits(a)).toBeUndefined();
    expect(cardState(a)).toBe('empty');
    expect(usageMessage(a)).toEqual(['Counting Copilot AI credits…', 'counting…']);
    expect(copilotUsageNote(a)).not.toMatch(/HABBLAUD_COPILOT_CREDIT_LIMIT/);
    expect(showsUsageAge(a)).toBe(false);
  });

  it('with an allowance and nothing used yet this month: the bar at 0', () => {
    const a = cop({ month: 0, today: 0, limit: 1500 });
    expect(cardState(a)).toBe('ok');
    expect(creditsBar(copilotCredits(a)!)).toEqual({ line: '0 of 1,500 AI credits', short: '0/1,500', pct: 0 });
  });

  it('without an allowance: the month and today in a line, and the hint to get a bar', () => {
    const a = cop({ month: 1234.56, today: 35.04 });
    expect(cardState(a)).toBe('ok');
    expect(usageMessage(a)).toEqual(['1,234.6 AI credits this month · 35 today (UTC)', '1,234.6 credits']);
    expect(creditsBar(copilotCredits(a)!)).toBeUndefined();
    expect(copilotUsageNote(a)).toMatch(/1 unit = 1 credit; the month starts on the 1st, UTC/);
    expect(copilotUsageNote(a)).toMatch(/Set HABBLAUD_COPILOT_CREDIT_LIMIT to show a bar/);
    expect(showsUsageAge(a)).toBe(false);
    expect(sourceLabel(a.usage!)).toBe('Copilot files');
  });

  it('with an allowance: "{0} of {1} AI credits", the percent used and "resets in N days"', () => {
    const a = cop({ limit: 1500 });
    expect(cardState(a)).toBe('ok');
    expect(creditsBar(copilotCredits(a)!)).toEqual({ line: '140 of 1,500 AI credits', short: '140/1,500', pct: 9 });
    expect(creditsBar({ month: 1650, today: 0, limit: 1500, resetsAt: 0 })?.pct).toBe(110);
    expect(creditsResetText(copilotCredits(a)!, 0)).toBe('resets in 16 days');
    expect(creditsResetText(copilotCredits(a)!, 15.5 * DAY)).toBe('resets in 1 day');
    expect(copilotUsageNote(a)).not.toMatch(/HABBLAUD_COPILOT_CREDIT_LIMIT/);
  });
});

describe('usage card of an Antigravity account', () => {
  const agy: Acc = { provider: 'antigravity', usageStatus: 'disabled', configDir: '~/.gemini/antigravity-cli' };

  it('no usage-limit data: a message, no bar, no age and nothing to set up', () => {
    expect(cardState(agy)).toBe('empty');
    expect(usageMessage(agy)).toEqual(['no usage-limit data in its files', 'no data']);
    expect(antigravityUsageNote(agy)).toMatch(/no usage-limit data/);
    expect(antigravityUsageNote(agy)).toMatch(/nothing to set up/);
    expect(antigravityUsageNote(codex())).toBe('');
    expect(copilotUsageNote(agy)).toBe('');
    expect(codexUsageNote(agy, 0)).toBe('');
    expect(showsUsageAge(agy)).toBe(false);
    expect(usageSubtitle(agy)).toBe('on this computer');
  });
});
