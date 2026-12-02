import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tempDir } from '../../test/fixtures';
import { antigravityOverrides, defaultAntigravityHome, detectAntigravityAccounts, discoverAntigravityDirs } from './accounts';

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

function tmpHome(): string {
  const t = tempDir('habblaud-agy-acc-');
  cleanups.push(t.cleanup);
  return t.dir;
}

describe('Antigravity accounts: discovery', () => {
  it('~/.gemini/antigravity-cli only counts with conversations/', () => {
    const home = tmpHome();
    const dir = defaultAntigravityHome(home);
    expect(dir).toBe(join(home, '.gemini', 'antigravity-cli'));
    mkdirSync(dir, { recursive: true });
    expect(discoverAntigravityDirs({}, home)).toEqual([]);
    mkdirSync(join(dir, 'conversations'));
    expect(discoverAntigravityDirs({}, home)).toEqual([dir]);
  });

  it('HABBLAUD_ANTIGRAVITY_DIRS replaces the discovery (existing folders only, no repeats)', () => {
    const home = tmpHome();
    mkdirSync(join(home, 'a'));
    mkdirSync(join(defaultAntigravityHome(home), 'conversations'), { recursive: true });
    expect(discoverAntigravityDirs({ HABBLAUD_ANTIGRAVITY_DIRS: `${join(home, 'a')}, ~/a ,${join(home, 'missing')}` }, home)).toEqual([join(home, 'a')]);
  });
});

describe('Antigravity accounts: metadata', () => {
  it('one account: "Antigravity", id = folder name, a letter and color not taken', () => {
    const home = tmpHome();
    const [a] = detectAntigravityAccounts([defaultAntigravityHome(home)], { home, env: {}, taken: { shorts: ['A'], colors: ['#f08a3c'] } });
    expect(a).toMatchObject({ id: 'antigravity-cli', provider: 'antigravity', name: 'Antigravity', short: 'G', configDir: defaultAntigravityHome(home), color: '#4aa8e8' });
  });

  it('two accounts: "Antigravity X" each, distinct ids, letters and colors', () => {
    const home = tmpHome();
    const list = detectAntigravityAccounts([join(home, 'u1', 'antigravity-cli'), join(home, 'u2', 'antigravity-cli')], { home, env: {} });
    expect(list.map((a) => a.id)).toEqual(['antigravity-cli', 'antigravity-cli~2']);
    expect(new Set(list.map((a) => a.short)).size).toBe(2);
    expect(new Set(list.map((a) => a.color)).size).toBe(2);
    expect(list[0].name).toBe(`Antigravity ${list[0].short}`);
  });

  it('an `agy` alias gives the default folder its letter', () => {
    const home = tmpHome();
    writeFileSync(join(home, '.zshrc'), "alias ag='agy --model fast'\nalias other='echo agy'\n");
    const [a] = detectAntigravityAccounts([defaultAntigravityHome(home)], { home, env: {} });
    expect(a.short).toBe('AG');
  });

  it('HABBLAUD_ACCOUNTS (Docker): the host folder, name, letter and color of the matching entry', () => {
    const home = tmpHome();
    const env = {
      HABBLAUD_ACCOUNTS: JSON.stringify([
        { provider: 'codex', id: 'x', mountDir: '/antigravity/antigravity-cli' },
        { provider: 'antigravity', id: 'antigravity-cli', mountDir: '/antigravity/antigravity-cli', configDir: '/Users/ana/.gemini/antigravity-cli', short: 'Q', color: '#123456' },
      ]),
    };
    expect(antigravityOverrides(env.HABBLAUD_ACCOUNTS)).toHaveLength(1);
    const [a] = detectAntigravityAccounts(['/antigravity/antigravity-cli'], { home, env });
    expect(a).toMatchObject({ id: 'antigravity-cli', configDir: '/Users/ana/.gemini/antigravity-cli', short: 'Q', color: '#123456' });
  });
});
