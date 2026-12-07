// Pure functions of scripts/docker-up.ts (importing the module doesn't start anything).
import { spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DetectedAccount } from '../accounts/detect';
import { legacyEnvWarning } from '../legacy';
import { tempDir } from './fixtures';
import {
  accountsPayload,
  ANTIGRAVITY_MOUNTED_SUBDIRS,
  antigravityAccountsPayload,
  antigravityDisabled,
  CODEX_MOUNTED_SUBDIRS,
  codexAccountsPayload,
  codexSwitchFromCompose,
  composeFilesForLookup,
  COMPOSE_CONFIG_TIMEOUT_MS,
  type ComposeRunner,
  resolveCodexSwitch,
  COPILOT_MOUNTED_FILES,
  COPILOT_MOUNTED_SUBDIRS,
  copilotAccountsPayload,
  copilotCreditLimit,
  copilotCreditWarnings,
  copilotDisabled,
  copyVolumeArgs,
  type DockerState,
  envFileKeys,
  hookKeyAccess,
  hostTimeZone,
  isDockerDesktop,
  isPrivateGroup,
  localFilesOnly,
  readNsswitch,
  getentLookup,
  type AccountLookup,
  keyNeedsGroup,
  parseArgs,
  isStrictlyInside,
  planAntigravityMounts,
  planCodexMounts,
  planCopilotMounts,
  planMounts,
  planUp,
  prepareHookKey,
  renderOverride,
  sanitizeCachedUsage,
  usageNote,
  worldLine,
  yamlString,
} from '../../scripts/docker-up';

const acc = (id: string, extra: Partial<DetectedAccount> = {}): DetectedAccount => ({
  id,
  configDir: `/Users/fulano/${id}`,
  short: id === '.claude' ? 'C' : 'D',
  name: id === '.claude' ? 'Account C' : 'Account D',
  color: '#000000',
  ...extra,
});

/** The host paths here are written with `/`; on Windows, planMounts' join returns them with `\`. */
const slash = (p: string) => p.replaceAll('\\', '/');

describe('docker-up', () => {
  it('the usage after an account line (also Antigravity, from the helper on the host): up to date, outdated or none', () => {
    expect(usageNote('ok')).toBe(' · usage up to date');
    expect(usageNote('stale')).toBe(' · usage outdated');
    expect(usageNote('disabled')).toBe(' · no usage data');
    expect(usageNote(undefined)).toBe('');
  });

  it('the Habblaud World line: the default without URL; on with the checked address; the environment counts more than the .env', () => {
    expect(worldLine({})).toBe('Habblaud World: on: https://server.habblaud.com (default)');
    expect(worldLine({ HABBLAUD_WORLD_URL: 'wss://server.habblaud.com/' })).toBe('Habblaud World: on: https://server.habblaud.com');
    // From .env (Compose reads it on its own), with quotes.
    const file = 'HABBLAUD_WORLD_URL="http://host.docker.internal:4848"\nHABBLAUD_WORLD_DEV=1\n';
    expect(worldLine({}, file)).toBe('Habblaud World: on: http://host.docker.internal:4848');
    // Without development mode, http:// is refused (and the reason shows); in the container there is no --dev.
    expect(worldLine({ HABBLAUD_WORLD_URL: 'http://host.docker.internal:4848' })).toMatch(/^Habblaud World: off \(HABBLAUD_WORLD_URL with http:\/\/.*development/);
    // The environment wins over .env, even when empty.
    expect(worldLine({ HABBLAUD_WORLD_URL: '' }, file)).toBe('Habblaud World: on: https://server.habblaud.com (default)');
    expect(worldLine({ HABBLAUD_WORLD: '0' }, file)).toBe('Habblaud World: off (HABBLAUD_WORLD=0).');
    // Never repeats the raw URL (it may have a user and password).
    expect(worldLine({ HABBLAUD_WORLD_URL: 'https://ana:secret@server.habblaud.com' })).not.toContain('secret');
  });

  it('arguments', () => {
    expect(parseArgs([])).toEqual({ down: false, build: true, help: false });
    expect(parseArgs(['--no-build'])).toEqual({ down: false, build: false, help: false });
    expect(parseArgs(['--down'])).toMatchObject({ down: true });
    expect(() => parseArgs(['--xyz'])).toThrow(/unknown option/);
  });

  it('mounts only the projects/ and sessions/ that exist', () => {
    const dirs = ['/Users/fulano/.claude', '/Users/fulano/.claude-conta2'];
    const exists = new Set(['/Users/fulano/.claude/projects', '/Users/fulano/.claude/sessions', '/Users/fulano/.claude-conta2/sessions']);
    const mounts = planMounts(dirs, [acc('.claude'), acc('.claude-conta2')], (p) => (exists.has(slash(p)) ? `/real${slash(p)}` : undefined));
    expect(mounts.map((m) => m.binds)).toEqual([
      [
        { source: '/real/Users/fulano/.claude/projects', target: '/claude/.claude/projects' },
        { source: '/real/Users/fulano/.claude/sessions', target: '/claude/.claude/sessions' },
      ],
      [{ source: '/real/Users/fulano/.claude-conta2/sessions', target: '/claude/.claude-conta2/sessions' }],
    ]);
  });

  it('usage cache: only date and percentages/resets of the displayed windows', () => {
    expect(sanitizeCachedUsage(null)).toBeUndefined();
    expect(
      sanitizeCachedUsage({
        fetchedAtMs: 5,
        accountUuid: 'no',
        utilization: { five_hour: { utilization: 10, resets_at: null }, seven_day: { utilization: 20, resets_at: 'x' }, extra_usage: { monthly_limit: 99 } },
      }),
    ).toEqual({ fetchedAtMs: 5, utilization: { five_hour: { utilization: 10 }, seven_day: { utilization: 20, resets_at: 'x' } } });
  });

  it('override: read-only, without creating folders on the host, `$` escaped and the statusline folder at /usage', () => {
    const mounts = planMounts(['/Users/fu$lano/.claude'], [acc('.claude', { email: 'a@b.c', cachedUsage: { fetchedAtMs: 1, utilization: {} } })], slash);
    const yml = renderOverride(mounts, new Date('2026-10-06T00:00:00Z'), '/Users/fulano/.habblaud/usage');
    expect(yml).toContain('source: "/Users/fu$$lano/.claude/projects"');
    expect(yml).toContain('HABBLAUD_USAGE_DIR: "/usage"');
    expect(yml).toContain('source: "/Users/fulano/.habblaud/usage"\n        target: "/usage"\n        read_only: true');
    const binds = yml.split('- type: bind').length - 1;
    expect(binds).toBe(3);
    expect(yml.match(/read_only: true/g)).toHaveLength(3);
    expect(yml.match(/create_host_path: false/g)).toHaveLength(3);
    // Accounts payload: no empty cache, no fields that don't exist.
    expect(accountsPayload(mounts)).toEqual([{ id: '.claude', configDir: '/Users/fulano/.claude', mountDir: '/claude/.claude', short: 'C', name: 'Account C', color: '#000000', email: 'a@b.c' }]);
    // Without the statusline folder: no /usage.
    expect(renderOverride(mounts)).not.toContain('/usage');
    expect(yamlString('a"b$c')).toBe('"a\\"b$$c"');
  });


  it('Codex: mounts ONLY sessions/, archived_sessions/ and thread-writer-locks/ (read-only) and passes the accounts with the host folder', () => {
    expect([...CODEX_MOUNTED_SUBDIRS]).toEqual(['sessions', 'archived_sessions', 'thread-writer-locks']);
    const host = '/Users/fulano/.codex';
    // The host also has auth.json, config.toml, history.jsonl, shell_snapshots/, logs and SQLite: none of that goes in.
    const exists = new Set([`${host}/sessions`, `${host}/thread-writer-locks`, `${host}/auth.json`, `${host}/config.toml`, `${host}/shell_snapshots`, `${host}/history.jsonl`]);
    const codexAcc: DetectedAccount = { id: '.codex', provider: 'codex', configDir: host, short: 'CX', name: 'Codex', color: '#5cc97b', plan: 'Plus' };
    const codex = planCodexMounts([host, '/Users/fulano/.codex-empty'], [codexAcc, { ...codexAcc, id: '.codex-empty' }], (p) => (exists.has(slash(p)) ? `/real${slash(p)}` : undefined));
    expect(codex.map((m) => m.binds)).toEqual([
      [
        { source: `/real${host}/sessions`, target: '/codex/.codex/sessions' },
        { source: `/real${host}/thread-writer-locks`, target: '/codex/.codex/thread-writer-locks' },
      ],
    ]);
    expect(codexAccountsPayload(codex)).toEqual([
      { id: '.codex', provider: 'codex', configDir: host, mountDir: '/codex/.codex', short: 'CX', name: 'Codex', color: '#5cc97b', plan: 'Plus' },
    ]);
    const claude = planMounts(['/Users/fulano/.claude'], [acc('.claude')], slash);
    const yml = renderOverride(claude, new Date(0), undefined, undefined, codex);
    expect(yml).toContain('HABBLAUD_CODEX_DIRS: "/codex/.codex"');
    expect(yml).toContain(`source: "/real${host}/thread-writer-locks"\n        target: "/codex/.codex/thread-writer-locks"\n        read_only: true`);
    expect(yml.match(/read_only: true/g)).toHaveLength(4);
    for (const secret of ['auth.json', 'config.toml', 'history.jsonl', 'shell_snapshots', 'sqlite', 'logs_']) expect(yml).not.toContain(secret);
    const accounts = JSON.parse(JSON.parse(/HABBLAUD_ACCOUNTS: (".*")/.exec(yml)![1]) as string) as Array<Record<string, unknown>>;
    expect(accounts.map((a) => [a.id, a.provider, a.configDir])).toEqual([
      ['.claude', undefined, '/Users/fulano/.claude'],
      ['.codex', 'codex', host],
    ]);
    // Without Codex: no HABBLAUD_CODEX_DIRS.
    expect(renderOverride(claude)).not.toContain('HABBLAUD_CODEX_DIRS');
  });

  it("codexSwitchFromCompose: Compose's resolved HABBLAUD_CODEX decides, read as the server does; anything else is unresolved, never a guess", () => {
    const ok = (environment: unknown) => ({ status: 0, stdout: JSON.stringify({ name: 'habblaud', services: { habblaud: { image: 'habblaud:local', environment } } }) });
    // `HABBLAUD_CODEX: 0` in the YAML: Compose renders the string "0" (a number is read the same way).
    expect(codexSwitchFromCompose(ok({ HABBLAUD_CODEX: '0' }))).toEqual({ disabled: true });
    expect(codexSwitchFromCompose(ok({ HABBLAUD_CODEX: 0 }))).toEqual({ disabled: true });
    expect(codexSwitchFromCompose(ok({ HABBLAUD_CODEX: 'off' }))).toEqual({ disabled: true });
    // `${OFFICE_CODEX}` already interpolated by Compose to 1: on.
    expect(codexSwitchFromCompose(ok({ HABBLAUD_CODEX: '1' }))).toEqual({ disabled: false });
    expect(codexSwitchFromCompose(ok(['OTHER=x', 'HABBLAUD_CODEX=0', 'HABBLAUD_CODEX=1']))).toEqual({ disabled: false });
    // Missing or empty: the server's default, on.
    expect(codexSwitchFromCompose(ok({ OTHER: '0' }))).toEqual({ disabled: false });
    expect(codexSwitchFromCompose(ok({ HABBLAUD_CODEX: '' }))).toEqual({ disabled: false });
    expect(codexSwitchFromCompose(ok(undefined))).toEqual({ disabled: false });
    // Failed, timed out, killed, not found, bad JSON, no service: unresolved, with the reason.
    expect(codexSwitchFromCompose({ status: 1, stdout: '' })).toEqual({ unresolved: 'exit code 1' });
    expect(codexSwitchFromCompose({ status: null, signal: 'SIGTERM', error: { code: 'ETIMEDOUT' } })).toEqual({ unresolved: 'timed out after 20 s' });
    expect(codexSwitchFromCompose({ status: null, signal: 'SIGKILL' })).toEqual({ unresolved: 'stopped (SIGKILL)' });
    expect(codexSwitchFromCompose({ status: null, error: { code: 'ENOENT' } })).toEqual({ unresolved: 'ENOENT' });
    expect(codexSwitchFromCompose({ status: 0, stdout: 'not json' })).toEqual({ unresolved: 'output is not JSON' });
    expect(codexSwitchFromCompose({ status: 0, stdout: '' })).toEqual({ unresolved: 'output is not JSON' });
    expect(codexSwitchFromCompose({ status: 0, stdout: JSON.stringify({ services: { other: {} } }) })).toEqual({ unresolved: 'no "habblaud" service' });
    expect(codexSwitchFromCompose({ status: 0, stdout: '{}' })).toEqual({ unresolved: 'no "habblaud" service' });
  });

  it('composeFilesForLookup: the launch\'s Compose files (COMPOSE_FILE or the defaults), without only the generated override', () => {
    const root = slash('/proj');
    const override = join(root, 'docker-compose.override.yml');
    const has = (...names: string[]) => (f: string) => names.some((n) => join(root, n) === f);
    // No COMPOSE_FILE: Compose's defaults; our override is dropped, a user's own override file stays.
    expect(composeFilesForLookup({}, root, override, has('docker-compose.yml', 'docker-compose.override.yml'), 'linux')).toEqual(['docker-compose.yml']);
    expect(composeFilesForLookup({}, root, override, has('docker-compose.yml'), 'linux')).toEqual(['docker-compose.yml']);
    expect(composeFilesForLookup({}, root, override, has('compose.yaml', 'docker-compose.yml', 'compose.override.yaml'), 'linux')).toEqual(['compose.yaml', 'compose.override.yaml']);
    expect(composeFilesForLookup({}, root, override, has(), 'linux')).toEqual([]);
    // COMPOSE_FILE: exactly its list (separator `:`, `;` on Windows, or COMPOSE_PATH_SEPARATOR), minus our override.
    const any = () => true;
    expect(composeFilesForLookup({ COMPOSE_FILE: 'docker-compose.yml:extra.yml:docker-compose.override.yml' }, root, override, any, 'linux')).toEqual(['docker-compose.yml', 'extra.yml']);
    expect(composeFilesForLookup({ COMPOSE_FILE: `docker-compose.yml:${override}` }, root, override, any, 'linux')).toEqual(['docker-compose.yml']);
    expect(composeFilesForLookup({ COMPOSE_FILE: 'a.yml;b.yml' }, root, override, any, 'win32')).toEqual(['a.yml', 'b.yml']);
    expect(composeFilesForLookup({ COMPOSE_FILE: 'a.yml,b.yml', COMPOSE_PATH_SEPARATOR: ',' }, root, override, any, 'linux')).toEqual(['a.yml', 'b.yml']);
    expect(composeFilesForLookup({ COMPOSE_FILE: 'docker-compose.override.yml' }, root, override, any, 'linux')).toEqual([]);
  });

  it('resolveCodexSwitch: runs Compose with the launch\'s files and environment (HABBLAUD_PORT included) and a finite timeout', () => {
    const root = slash('/proj');
    const override = join(root, 'docker-compose.override.yml');
    const calls: Array<{ args: string[]; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }> = [];
    const answer =
      (r: ReturnType<ComposeRunner>): ComposeRunner =>
      (args, opts) => {
        calls.push({ args, ...opts });
        return r;
      };
    const rendered = JSON.stringify({ services: { habblaud: { environment: { HABBLAUD_CODEX: '0' } } } });
    const base = { env: { COMPOSE_FILE: 'docker-compose.yml:mine.yml:docker-compose.override.yml', OFFICE: 'x' }, port: 4848, root, override, exists: () => true, platform: 'linux' as const };
    expect(resolveCodexSwitch({ ...base, run: answer({ status: 0, stdout: rendered }) })).toEqual({ disabled: true });
    expect(calls[0]).toEqual({
      args: ['compose', '-f', 'docker-compose.yml', '-f', 'mine.yml', 'config', '--format', 'json'],
      cwd: root,
      env: { COMPOSE_FILE: 'docker-compose.yml:mine.yml:docker-compose.override.yml', OFFICE: 'x', HABBLAUD_PORT: '4848' },
      timeoutMs: COMPOSE_CONFIG_TIMEOUT_MS,
    });
    expect(COMPOSE_CONFIG_TIMEOUT_MS).toBe(20_000);
    // The timeout expiring (spawnSync's ETIMEDOUT): unresolved.
    expect(resolveCodexSwitch({ ...base, run: answer({ status: null, signal: 'SIGTERM', error: { code: 'ETIMEDOUT' } }) })).toEqual({ unresolved: 'timed out after 20 s' });
    // Nothing to read but our override: unresolved, and Compose isn't even run.
    const before = calls.length;
    expect(resolveCodexSwitch({ ...base, env: { COMPOSE_FILE: 'docker-compose.override.yml' }, run: answer({ status: 0, stdout: rendered }) })).toEqual({
      unresolved: 'no Compose file besides the generated override',
    });
    expect(calls.length).toBe(before);
  });

  it('Copilot: mounts ONLY session-state/ and the open-sessions-state.json file (read-only), skipping a missing file', () => {
    expect([...COPILOT_MOUNTED_SUBDIRS]).toEqual(['session-state']);
    expect([...COPILOT_MOUNTED_FILES]).toEqual(['open-sessions-state.json']);
    const host = '/Users/fulano/.copilot';
    const other = '/Users/fulano/.copilot-work';
    // The host also has config.json, permissions-config.json, session-store.db, logs/, settings.json and hooks/.
    const dirs = new Set([host, other, `${host}/session-state`, `${other}/session-state`, `${host}/logs`, `${host}/hooks`]);
    const files = new Set([`${host}/open-sessions-state.json`, `${host}/config.json`, `${host}/permissions-config.json`, `${host}/session-store.db`, `${host}/settings.json`]);
    const cop: DetectedAccount = { id: '.copilot', provider: 'copilot', configDir: host, short: 'P', name: 'Copilot P', color: '#4aa8e8' };
    const mounts = planCopilotMounts(
      [host, other, '/Users/fulano/.copilot-empty'],
      [cop, { ...cop, id: '.copilot-work', configDir: other, short: 'W', name: 'Copilot W' }, { ...cop, id: '.copilot-empty' }],
      (p) => (dirs.has(slash(p)) ? `/real${slash(p)}` : undefined),
      (p) => (files.has(slash(p)) ? `/real${slash(p)}` : undefined),
    );
    expect(mounts.map((m) => m.binds)).toEqual([
      [
        { source: `/real${host}/session-state`, target: '/copilot/.copilot/session-state' },
        { source: `/real${host}/open-sessions-state.json`, target: '/copilot/.copilot/open-sessions-state.json' },
      ],
      [{ source: `/real${other}/session-state`, target: '/copilot/.copilot-work/session-state' }],
    ]);
    expect(copilotAccountsPayload(mounts)[0]).toEqual({ id: '.copilot', provider: 'copilot', configDir: host, mountDir: '/copilot/.copilot', short: 'P', name: 'Copilot P', color: '#4aa8e8' });
    const yml = renderOverride([], new Date(0), undefined, undefined, [], undefined, [], mounts);
    expect(yml).toContain('HABBLAUD_COPILOT_DIRS: "/copilot/.copilot,/copilot/.copilot-work"');
    expect(yml).toContain(`source: "/real${host}/open-sessions-state.json"\n        target: "/copilot/.copilot/open-sessions-state.json"\n        read_only: true\n        bind:\n          create_host_path: false`);
    expect(yml.match(/read_only: true/g)).toHaveLength(3);
    for (const secret of ['config.json', 'permissions-config', 'session-store', 'logs', 'settings.json', 'hooks', 'command-history']) expect(yml).not.toContain(secret);
    const accounts = JSON.parse(JSON.parse(/HABBLAUD_ACCOUNTS: (".*")/.exec(yml)![1]) as string) as Array<Record<string, unknown>>;
    expect(accounts.map((a) => [a.id, a.provider, a.configDir])).toEqual([
      ['.copilot', 'copilot', host],
      ['.copilot-work', 'copilot', other],
    ]);
    // Without Copilot: no HABBLAUD_COPILOT_DIRS.
    expect(renderOverride([])).not.toContain('HABBLAUD_COPILOT_DIRS');
    expect(copilotDisabled({ HABBLAUD_COPILOT: '0' })).toBe(true);
    expect(copilotDisabled({ HABBLAUD_COPILOT: 'no' })).toBe(true);
    expect(copilotDisabled({ HABBLAUD_COPILOT: 'on' })).toBe(false);
    expect(copilotDisabled({})).toBe(false);
  });

  it('Copilot: the AI-credit allowance goes in (HABBLAUD_COPILOT_CREDIT_LIMIT and the account creditLimit), checked', () => {
    const host = '/Users/fulano/.copilot';
    const cop: DetectedAccount = { id: '.copilot', provider: 'copilot', configDir: host, short: 'P', name: 'Copilot', color: '#4aa8e8', creditLimit: 300 };
    const dirs = new Set([host, `${host}/session-state`]);
    const resolveDir = (p: string) => (dirs.has(slash(p)) ? `/real${slash(p)}` : undefined);
    const mounts = planCopilotMounts([host], [cop], resolveDir, () => undefined);
    expect(copilotAccountsPayload(mounts)[0]).toMatchObject({ id: '.copilot', provider: 'copilot', creditLimit: 300 });
    expect(copilotAccountsPayload(planCopilotMounts([host], [{ ...cop, creditLimit: undefined }], resolveDir, () => undefined))[0]).not.toHaveProperty('creditLimit');
    expect(copilotCreditLimit({ HABBLAUD_COPILOT_CREDIT_LIMIT: '1500' })).toEqual({ limit: 1500, invalid: false });
    expect(copilotCreditLimit({ HABBLAUD_COPILOT_CREDIT_LIMIT: 'abc' })).toEqual({ invalid: true });
    for (const bad of ['0x10', '1e3', '+5', '1,500', 'Infinity']) expect(copilotCreditLimit({ HABBLAUD_COPILOT_CREDIT_LIMIT: bad })).toEqual({ invalid: true });
    expect(copilotCreditLimit({})).toEqual({ invalid: false });
    const yml = renderOverride([], new Date(0), undefined, undefined, [], undefined, [], mounts, { limit: 1500 });
    expect(yml).toContain('HABBLAUD_COPILOT_CREDIT_LIMIT: "1500"');
    const accounts = JSON.parse(JSON.parse(/HABBLAUD_ACCOUNTS: (".*")/.exec(yml)![1]) as string) as Array<Record<string, unknown>>;
    expect(accounts[0].creditLimit).toBe(300);
    // Not set, or without Copilot accounts: left out.
    expect(renderOverride([], new Date(0), undefined, undefined, [], undefined, [], mounts)).not.toContain('HABBLAUD_COPILOT_CREDIT_LIMIT');
    expect(renderOverride([], new Date(0), undefined, undefined, [], undefined, [], [], { limit: 1500 })).not.toContain('HABBLAUD_COPILOT_CREDIT_LIMIT');
    // Invalid: written EMPTY (compose's `${...:-}` would hand the raw string in), with or without Copilot accounts.
    for (const copilot of [mounts, []]) {
      expect(renderOverride([], new Date(0), undefined, undefined, [], undefined, [], copilot, copilotCreditLimit({ HABBLAUD_COPILOT_CREDIT_LIMIT: 'abc' }))).toContain('HABBLAUD_COPILOT_CREDIT_LIMIT: ""');
    }
  });

  it('Copilot: one warning for an invalid HABBLAUD_COPILOT_CREDIT_LIMIT and one for invalid account creditLimits', () => {
    expect(copilotCreditWarnings({})).toEqual([]);
    expect(copilotCreditWarnings({ HABBLAUD_COPILOT_CREDIT_LIMIT: '1500', HABBLAUD_ACCOUNTS: JSON.stringify([{ id: '.copilot', provider: 'copilot', creditLimit: 300 }]) })).toEqual([]);
    expect(copilotCreditWarnings({ HABBLAUD_COPILOT_CREDIT_LIMIT: '-5' })).toEqual(['HABBLAUD_COPILOT_CREDIT_LIMIT must be a positive number (e.g. 1500); ignored.']);
    const raw = JSON.stringify([
      { id: '.copilot', provider: 'copilot', creditLimit: 'lots' },
      { id: '.copilot-work', provider: 'copilot', creditLimit: -1 },
      // Not a Copilot account: not checked here.
      { id: '.codex', provider: 'codex', creditLimit: 'x' },
    ]);
    expect(copilotCreditWarnings({ HABBLAUD_ACCOUNTS: raw })).toEqual(['HABBLAUD_ACCOUNTS: a Copilot creditLimit must be a positive number (e.g. 1500); ignored.']);
    expect(copilotCreditWarnings({ HABBLAUD_COPILOT_CREDIT_LIMIT: 'abc', HABBLAUD_ACCOUNTS: raw })).toHaveLength(2);
  });

  it('Copilot: a symlink that leads outside the home (after realpath) is not mounted, with a warning', () => {
    const tmp = tempDir('habblaud-docker-up-');
    try {
      const outside = join(tmp.dir, 'outside');
      mkdirSync(join(outside, 'state'), { recursive: true });
      writeFileSync(join(outside, 'open.json'), '{}');
      // Home A: real session-state/, open-sessions-state.json pointing outside. Home B: session-state/ pointing outside.
      // Home C: the home itself is a symlink (what is inside it still counts as inside).
      const a = join(tmp.dir, 'home-a');
      const b = join(tmp.dir, 'home-b');
      const realC = join(tmp.dir, 'real-c');
      const c = join(tmp.dir, 'home-c');
      mkdirSync(join(a, 'session-state'), { recursive: true });
      symlinkSync(join(outside, 'open.json'), join(a, 'open-sessions-state.json'));
      mkdirSync(b);
      symlinkSync(join(outside, 'state'), join(b, 'session-state'), 'dir');
      mkdirSync(join(realC, 'session-state'), { recursive: true });
      writeFileSync(join(realC, 'open-sessions-state.json'), '{}');
      symlinkSync(realC, c, 'dir');
      const cop: DetectedAccount = { id: 'a', provider: 'copilot', configDir: a, short: 'A', name: 'A', color: '#4aa8e8' };
      const outsideSeen: Array<[string, string]> = [];
      const mounts = planCopilotMounts([a, b, c], [cop, { ...cop, id: 'b', configDir: b }, { ...cop, id: 'c', configDir: c }], undefined, undefined, (path, home) =>
        outsideSeen.push([path, home]),
      );
      const real = (p: string) => realpathSync(p);
      expect(mounts.map((m) => [m.account.id, m.binds])).toEqual([
        ['a', [{ source: real(join(a, 'session-state')), target: '/copilot/a/session-state' }]],
        [
          'c',
          [
            { source: real(join(realC, 'session-state')), target: '/copilot/c/session-state' },
            { source: real(join(realC, 'open-sessions-state.json')), target: '/copilot/c/open-sessions-state.json' },
          ],
        ],
      ]);
      expect(outsideSeen).toEqual([
        [join(a, 'open-sessions-state.json'), a],
        [join(b, 'session-state'), b],
      ]);
    } finally {
      tmp.cleanup();
    }
  });

  it('Antigravity: mounts ONLY conversations/ (read-only), never the rest of the folder', () => {
    expect([...ANTIGRAVITY_MOUNTED_SUBDIRS]).toEqual(['conversations']);
    const host = '/Users/fulano/.gemini/antigravity-cli';
    const other = '/Users/other/.gemini/antigravity-cli';
    // The host folder also has sign-in, settings, logs and more: only conversations/ goes in.
    const dirs = new Set([host, other, `${host}/conversations`, `${host}/logs`, `${host}/brain`, `${other}/conversations`]);
    const agy: DetectedAccount = { id: 'antigravity-cli', provider: 'antigravity', configDir: host, short: 'A', name: 'Antigravity A', color: '#a77bf3' };
    const mounts = planAntigravityMounts(
      [host, other, '/Users/fulano/empty'],
      [agy, { ...agy, id: 'antigravity-cli~2', configDir: other, short: 'G', name: 'Antigravity G' }, { ...agy, id: 'empty' }],
      (p) => (dirs.has(slash(p)) ? `/real${slash(p)}` : undefined),
      () => undefined,
    );
    expect(mounts.map((m) => m.binds)).toEqual([
      [{ source: `/real${host}/conversations`, target: '/antigravity/antigravity-cli/conversations' }],
      [{ source: `/real${other}/conversations`, target: '/antigravity/antigravity-cli~2/conversations' }],
    ]);
    expect(antigravityAccountsPayload(mounts)[0]).toEqual({ id: 'antigravity-cli', provider: 'antigravity', configDir: host, mountDir: '/antigravity/antigravity-cli', short: 'A', name: 'Antigravity A', color: '#a77bf3' });
    const yml = renderOverride([], new Date(0), undefined, undefined, [], undefined, [], [], {}, mounts);
    expect(yml).toContain('HABBLAUD_ANTIGRAVITY_DIRS: "/antigravity/antigravity-cli,/antigravity/antigravity-cli~2"');
    expect(yml).toContain('# Antigravity: ONLY <folder>/conversations, read-only.');
    expect(yml.match(/read_only: true/g)).toHaveLength(2);
    for (const other of ['logs', 'brain', 'settings', 'installation_id']) expect(yml).not.toContain(other);
    const accounts = JSON.parse(JSON.parse(/HABBLAUD_ACCOUNTS: (".*")/.exec(yml)![1]) as string) as Array<Record<string, unknown>>;
    expect(accounts.map((a) => [a.id, a.provider, a.configDir])).toEqual([
      ['antigravity-cli', 'antigravity', host],
      ['antigravity-cli~2', 'antigravity', other],
    ]);
    expect(renderOverride([])).not.toContain('HABBLAUD_ANTIGRAVITY_DIRS');
    expect(antigravityDisabled({ HABBLAUD_ANTIGRAVITY: '0' })).toBe(true);
    expect(antigravityDisabled({ HABBLAUD_ANTIGRAVITY: 'off' })).toBe(true);
    expect(antigravityDisabled({ HABBLAUD_ANTIGRAVITY: '1' })).toBe(false);
    expect(antigravityDisabled({})).toBe(false);
  });

  it('Antigravity: a conversations/ symlink that leads outside the home (after realpath) is not mounted, with a warning', () => {
    const tmp = tempDir('habblaud-docker-up-');
    try {
      const outside = join(tmp.dir, 'outside');
      mkdirSync(outside, { recursive: true });
      const a = join(tmp.dir, 'home-a');
      const b = join(tmp.dir, 'home-b');
      const realC = join(tmp.dir, 'real-c');
      const c = join(tmp.dir, 'home-c');
      mkdirSync(join(a, 'conversations'), { recursive: true });
      mkdirSync(b);
      symlinkSync(outside, join(b, 'conversations'), 'dir');
      mkdirSync(join(realC, 'conversations'), { recursive: true });
      symlinkSync(realC, c, 'dir');
      const agy: DetectedAccount = { id: 'a', provider: 'antigravity', configDir: a, short: 'A', name: 'A', color: '#a77bf3' };
      const outsideSeen: Array<[string, string]> = [];
      const mounts = planAntigravityMounts([a, b, c], [agy, { ...agy, id: 'b', configDir: b }, { ...agy, id: 'c', configDir: c }], undefined, (path, home) => outsideSeen.push([path, home]));
      const real = (p: string) => realpathSync(p);
      expect(mounts.map((m) => [m.account.id, m.binds])).toEqual([
        ['a', [{ source: real(join(a, 'conversations')), target: '/antigravity/a/conversations' }]],
        ['c', [{ source: real(join(realC, 'conversations')), target: '/antigravity/c/conversations' }]],
      ]);
      expect(outsideSeen).toEqual([[join(b, 'conversations'), b]]);
    } finally {
      tmp.cleanup();
    }
  });

  it('Antigravity: a conversations/ symlink back to the home itself (or above it) is not mounted: never the whole home', () => {
    const tmp = tempDir('habblaud-docker-up-');
    try {
      const a = join(tmp.dir, 'home-a');
      const b = join(tmp.dir, 'home-b');
      const c = join(tmp.dir, 'home-c');
      mkdirSync(a);
      symlinkSync('.', join(a, 'conversations'), 'dir');
      mkdirSync(join(b, 'deep'), { recursive: true });
      symlinkSync('..', join(b, 'deep', 'up'), 'dir');
      symlinkSync(join(b, 'deep', 'up'), join(b, 'conversations'), 'dir');
      mkdirSync(c);
      symlinkSync(tmp.dir, join(c, 'conversations'), 'dir');
      const agy: DetectedAccount = { id: 'a', provider: 'antigravity', configDir: a, short: 'A', name: 'A', color: '#a77bf3' };
      const outsideSeen: Array<[string, string]> = [];
      const mounts = planAntigravityMounts([a, b, c], [agy, { ...agy, id: 'b', configDir: b }, { ...agy, id: 'c', configDir: c }], undefined, (path, home) => outsideSeen.push([path, home]));
      expect(mounts).toEqual([]);
      expect(outsideSeen).toEqual([
        [join(a, 'conversations'), a],
        [join(b, 'conversations'), b],
        [join(c, 'conversations'), c],
      ]);
    } finally {
      tmp.cleanup();
    }
  });

  it('Antigravity: conversations/ that is a file (or a link to one) is not mounted', () => {
    const tmp = tempDir('habblaud-docker-up-');
    try {
      const a = join(tmp.dir, 'home-a');
      mkdirSync(a);
      writeFileSync(join(a, 'conversations'), 'x');
      const agy: DetectedAccount = { id: 'a', provider: 'antigravity', configDir: a, short: 'A', name: 'A', color: '#a77bf3' };
      expect(planAntigravityMounts([a], [agy], undefined, () => undefined)).toEqual([]);
    } finally {
      tmp.cleanup();
    }
  });

  it('isStrictlyInside: inside only, never the folder itself or above it', () => {
    expect(isStrictlyInside('/h', '/h/conversations')).toBe(true);
    expect(isStrictlyInside('/h', '/h/..conversations')).toBe(true);
    expect(isStrictlyInside('/h', '/h')).toBe(false);
    expect(isStrictlyInside('/h', '/')).toBe(false);
    expect(isStrictlyInside('/h', '/h2/conversations')).toBe(false);
    expect(isStrictlyInside('/h/a', '/h/b')).toBe(false);
  });

  it('host time zone goes to the container as TZ', () => {
    const mounts = planMounts(['/Users/fulano/.claude'], [acc('.claude')], slash);
    expect(renderOverride(mounts, new Date(0), undefined, 'America/Sao_Paulo')).toContain('TZ: "America/Sao_Paulo"');
    expect(renderOverride(mounts)).not.toContain('TZ:');
    expect(hostTimeZone({ TZ: 'America/Sao_Paulo' })).toBe('America/Sao_Paulo');
    expect(hostTimeZone({ TZ: ':Europe/Lisbon' })).toBe('Europe/Lisbon');
    expect(hostTimeZone({ TZ: 'x"; rm -rf' })).toBeUndefined();
    expect(hostTimeZone({})).toMatch(/^[A-Za-z]/);
  });
});

describe('docker-up: migration from the old name (CodeTown)', () => {
  const none: DockerState = { legacyContainer: false, legacyNetwork: false, legacyVolume: false, legacyImage: false, dataVolume: false };
  const upBuild = { kind: 'compose', args: ['up', '-d', '--build'] };

  it('nothing from CodeTown: only the usual compose up', () => {
    expect(planUp(none, true)).toEqual({ steps: [upBuild], cleanup: [] });
    expect(planUp(none, false)).toEqual({ steps: [{ kind: 'compose', args: ['up', '-d'] }], cleanup: [] });
  });

  it('first start after the rename: removes container and network, Compose creates the volume and the data is copied', () => {
    const plan = planUp({ legacyContainer: true, legacyNetwork: true, legacyVolume: true, legacyImage: true, dataVolume: false }, true);
    expect(plan.steps).toEqual([
      { kind: 'remove-container', name: 'codetown' },
      { kind: 'remove-network', name: 'codetown_default' },
      { kind: 'compose', args: ['up', '--no-start', '--build'] },
      { kind: 'copy-volume', from: 'codetown_codetown-data', to: 'habblaud_habblaud-data' },
      { kind: 'compose', args: ['up', '-d'] },
    ]);
    // The old volume is never deleted: it only becomes a hint at the end, along with the image.
    expect(plan.cleanup).toEqual(['docker volume rm codetown_codetown-data', 'docker image rm codetown:local']);
  });

  it('--no-build and old container already taken down: creates it stopped without rebuilding, copies and starts', () => {
    expect(planUp({ ...none, legacyVolume: true }, false)).toEqual({
      steps: [
        { kind: 'compose', args: ['up', '--no-start'] },
        { kind: 'copy-volume', from: 'codetown_codetown-data', to: 'habblaud_habblaud-data' },
        { kind: 'compose', args: ['up', '-d'] },
      ],
      cleanup: ['docker volume rm codetown_codetown-data'],
    });
  });

  it('new volume already exists: does not copy over it', () => {
    // Already migrated before: the old volume stayed, but there is nothing to do or to remind.
    expect(planUp({ ...none, legacyVolume: true, legacyImage: true, dataVolume: true }, true)).toEqual({ steps: [upBuild], cleanup: [] });
    // Old container up with both volumes: the container goes, with no copy.
    expect(planUp({ ...none, legacyContainer: true, legacyVolume: true, dataVolume: true }, true)).toEqual({
      steps: [{ kind: 'remove-container', name: 'codetown' }, upBuild],
      cleanup: ['docker volume rm codetown_codetown-data'],
    });
  });

  it('only the network or the image is left: removes the network, without a hint', () => {
    expect(planUp({ ...none, legacyNetwork: true, legacyImage: true }, true)).toEqual({
      steps: [{ kind: 'remove-network', name: 'codetown_default' }, upBuild],
      cleanup: [],
    });
  });

  it('copy: Habblaud image as root, without network, old volume read-only', () => {
    const args = copyVolumeArgs('old', 'new');
    expect(args[0]).toBe('run');
    expect(args).toContain('--rm');
    expect(args.join(' ')).toContain('--user 0:0 --entrypoint sh');
    expect(args.join(' ')).toContain('--network none');
    expect(args.join(' ')).toContain('-v old:/from:ro -v new:/to habblaud:local -c ');
    const script = args.at(-1)!;
    expect(script).toMatch(/^set -e; cp -a \/from\/\. \/to\/;/);
    expect(script).toContain('chown "$(stat -c %u:%g /from)" /to');
  });

  it('.env: only the names of the variables, never the values', () => {
    const text = [
      '# CODETOWN_COMMENTED=1',
      'CODETOWN_BIND=0.0.0.0',
      '  export CODETOWN_PORT = 4848',
      'HABBLAUD_DEMO=1',
      '',
      'NO_EQUALS',
      '1INVALID=x',
      'SECRET=CODETOWN_X=y\r',
    ].join('\n');
    const keys = envFileKeys(text);
    expect(keys).toEqual(['CODETOWN_BIND', 'CODETOWN_PORT', 'HABBLAUD_DEMO', 'SECRET']);
    const msg = legacyEnvWarning(keys, 'in .env');
    expect(msg).toBe('old-name variables ignored in .env: CODETOWN_BIND → HABBLAUD_BIND, CODETOWN_PORT → HABBLAUD_PORT. Rename to re-enable.');
    expect(msg).not.toContain('0.0.0.0');
    expect(envFileKeys('')).toEqual([]);
  });
});

describe('docker-up: the local key of the Codex hook', () => {
  const codex = planCodexMounts(['/Users/someone/.codex'], [{ id: '.codex', provider: 'codex', configDir: '/Users/someone/.codex', short: 'CX', name: 'Codex', color: '#5cc97b' }], (p) =>
    slash(p).endsWith('/sessions') ? slash(p) : undefined,
  );
  const KEY_PATH = '/Users/some$one/.habblaud/codex-hook.key';

  it('lends ONLY the key file, read-only and creating nothing on the host, at /keys/codex-hook.key, with its path in HABBLAUD_CODEX_HOOK_KEY', () => {
    const yml = renderOverride([], new Date(0), undefined, undefined, codex, undefined, [], [], {}, [], KEY_PATH);
    expect(yml).toContain('HABBLAUD_CODEX_HOOK_KEY: "/keys/codex-hook.key"');
    expect(yml).toContain(
      '      - type: bind\n        source: "/Users/some$$one/.habblaud/codex-hook.key"\n        target: "/keys/codex-hook.key"\n        read_only: true\n        bind:\n          create_host_path: false',
    );
    expect(yml.match(/read_only: true/g)).toHaveLength(2);
    expect(yml.match(/create_host_path: false/g)).toHaveLength(2);
    // Never the whole ~/.habblaud folder (names, usage and the timeline live there).
    expect(yml).not.toContain('source: "/Users/some$$one/.habblaud"');
    expect(yml).not.toContain('group_add');
  });

  it('without the key (Codex off, no Codex account or failure to create it): nothing about the key in the override', () => {
    for (const yml of [renderOverride([], new Date(0), undefined, undefined, codex), renderOverride([], new Date(0))]) {
      expect(yml).not.toContain('HABBLAUD_CODEX_HOOK_KEY');
      expect(yml).not.toContain('codex-hook.key');
      expect(yml).not.toContain('group_add');
    }
  });

  it('keeps everything else the settings have today: phone-login port and certificate, Copilot, Antigravity, usage and time zone', () => {
    const copilot = planCopilotMounts(['/Users/someone/.copilot'], [{ id: '.copilot', provider: 'copilot', configDir: '/Users/someone/.copilot', short: 'CP', name: 'Copilot', color: '#000' }], slash, () => undefined);
    const agy = planAntigravityMounts(['/Users/someone/.gemini/antigravity-cli'], [{ id: 'antigravity-cli', provider: 'antigravity', configDir: '/Users/someone/.gemini/antigravity-cli', short: 'AG', name: 'Antigravity', color: '#111' }], slash);
    const render = (key?: string, gid?: number) =>
      renderOverride([], new Date(0), '/Users/someone/.habblaud/usage', 'Europe/Paris', codex, '/Users/someone/.habblaud/remote-tls', ['127.0.0.1:4748:4748'], copilot, { limit: 1500 }, agy, key, gid);
    const before = render();
    const after = render(KEY_PATH, 1001);
    for (const line of before.split('\n').filter((l) => l && !l.startsWith('# Generated'))) expect(after, line).toContain(line);
    expect(after).toContain('    ports:\n      - "127.0.0.1:4748:4748"\n    group_add:\n      - "1001"\n    volumes:');
    expect(after).toContain('target: "/remote-tls"');
    expect(after).toContain('HABBLAUD_COPILOT_DIRS');
    expect(after).toContain('HABBLAUD_ANTIGRAVITY_DIRS');
    expect(after).toContain('target: "/keys/codex-hook.key"');
  });

  it("with the key's group: group_add with that gid (the container's user reads the 0640 key); without it, nothing", () => {
    const yml = renderOverride([], new Date(0), undefined, undefined, codex, undefined, [], [], {}, [], '/home/someone/.habblaud/codex-hook.key', 1001);
    expect(yml).toContain('    group_add:\n      - "1001"\n    volumes:');
    expect(renderOverride([], new Date(0), undefined, undefined, codex, undefined, [], [], {}, [], '/home/someone/.habblaud/codex-hook.key')).not.toContain('group_add');
    // The group only exists together with the key.
    expect(renderOverride([], new Date(0), undefined, undefined, codex, undefined, [], [], {}, [], undefined, 1001)).not.toContain('group_add');
  });

  it('isDockerDesktop: by what `docker info` says the operating system is', () => {
    expect(isDockerDesktop('Docker Desktop')).toBe(true);
    expect(isDockerDesktop('Docker Desktop\n')).toBe(true);
    expect(isDockerDesktop('Ubuntu 24.04.1 LTS')).toBe(false);
    expect(isDockerDesktop('Debian GNU/Linux 12 (bookworm)')).toBe(false);
    expect(isDockerDesktop('')).toBe(false);
  });

  it("keyNeedsGroup: only on Linux without Docker Desktop with the host's uid other than the container's user (1000)", () => {
    expect(keyNeedsGroup('linux', 1001, false)).toBe(true);
    expect(keyNeedsGroup('linux', 0, false)).toBe(true);
    expect(keyNeedsGroup('linux', 1000, false)).toBe(false);
    // Docker Desktop: file sharing takes care of the owner.
    expect(keyNeedsGroup('linux', 1001, true)).toBe(false);
    expect(keyNeedsGroup('darwin', 501, false)).toBe(false);
    expect(keyNeedsGroup('win32', undefined, false)).toBe(false);
    expect(keyNeedsGroup('linux', undefined, false)).toBe(false);
  });

  const PASSWD = 'root:x:0:0::/root:/bin/sh\nsomeone:x:1001:1001::/home/someone:/bin/bash\nother:x:1002:100::/home/other:/bin/bash\n';
  const GROUP = 'root:x:0:\nusers:x:100:someone\nsomeone:x:1001:\nteam:x:1003:someone,third\nown:x:1004:someone\n';

  it('isPrivateGroup: the group only serves the key if it is the user\'s alone (no other member, no other user with it as primary)', () => {
    expect(isPrivateGroup(1001, 1001, GROUP, PASSWD)).toBe(true);
    // The user itself listed as a member doesn't count.
    expect(isPrivateGroup(1004, 1001, GROUP, PASSWD)).toBe(true);
    // users: another user (other) has it as primary; team: another member.
    expect(isPrivateGroup(100, 1001, GROUP, PASSWD)).toBe(false);
    expect(isPrivateGroup(1003, 1001, GROUP, PASSWD)).toBe(false);
    // A group or user missing from the files (LDAP, unreadable files): when in doubt, no.
    expect(isPrivateGroup(2000, 1001, GROUP, PASSWD)).toBe(false);
    expect(isPrivateGroup(1001, 1001, '', '')).toBe(false);
    expect(isPrivateGroup(1001, 1001, 'someone:x:1001:\r\n', 'someone:x:1001:1001::/home/someone:/bin/bash\r\n')).toBe(true);
  });

  it('isPrivateGroup: every row of a split group counts, and every user with it as primary group', () => {
    // The same GID over two rows: the second one lists another member.
    const split = 'mine:x:1001:someone\nmine:x:1001:third\n';
    expect(isPrivateGroup(1001, 1001, split, PASSWD)).toBe(false);
    expect(isPrivateGroup(1001, 1001, 'mine:x:1001:someone\nmine:x:1001:\n', PASSWD)).toBe(true);
    // Another user with the same primary GID, listed after the first match.
    const twoPrimaries = `${PASSWD}late:x:1005:1001::/home/late:/bin/sh\n`;
    expect(isPrivateGroup(1001, 1001, GROUP, twoPrimaries)).toBe(false);
    // NIS lines in compat mode: the local files don't tell everything.
    expect(isPrivateGroup(1001, 1001, `${GROUP}+:::\n`, PASSWD)).toBe(false);
    expect(isPrivateGroup(1001, 1001, GROUP, `${PASSWD}+::::::\n`)).toBe(false);
    // A GID field that isn't a number never matches.
    expect(isPrivateGroup(1001, 1001, 'mine:x: :\n', PASSWD)).toBe(false);
  });

  const FILES = 'passwd: files\ngroup: files\n';

  it('localFilesOnly: only files/compat for passwd, group and initgroups (initgroups follows group when missing); anything else, no', () => {
    for (const ok of [undefined, FILES, 'passwd: compat\ngroup: compat [NOTFOUND=return] files\ninitgroups: files\n', '# group: sss\nhosts: files dns\npasswd:files\ngroup:files\n']) {
      expect(localFilesOnly(ok), JSON.stringify(ok)).toBe(true);
    }
    for (const bad of [
      null,
      '',
      'hosts: files dns\n',
      'passwd: files\n',
      'group: files\n',
      'passwd: files systemd\ngroup: files systemd\n',
      'passwd: files\ngroup: files systemd\n',
      'passwd: files sss\ngroup: files sss\n',
      'passwd: files\ngroup: files ldap\n',
      'passwd: files\ngroup: files winbind\n',
      'passwd: compat nis\ngroup: compat\n',
      'passwd: files [SUCCESS=return] altfiles\ngroup: files\n',
      'passwd: files\ngroup: files\ninitgroups: files systemd\n',
      'passwd: files\ngroup: files\ninitgroups: files ldap\n',
      'passwd: files\ngroup: files\ninitgroups: sss [NOTFOUND=return] files\n',
      'passwd:\ngroup: files\n',
    ]) {
      expect(localFilesOnly(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  /** A getent that answers like the local files (`group`/`passwd` texts). */
  const getent =
    (group = GROUP, passwd = PASSWD): AccountLookup =>
    (db, key) => {
      if (db === 'passwd') return passwd;
      const rows = group.split('\n').filter((l) => key === undefined || l.split(':')[2] === key);
      return rows.length ? `${rows.join('\n')}\n` : '';
    };

  it('hookKeyAccess grants group read only when the local files prove the group private; any other source keeps 0600 with the warning', () => {
    const access = (nsswitch: string | null | undefined, lookup?: AccountLookup) =>
      hookKeyAccess({ platform: 'linux', uid: 1001, gid: 1001, dockerDesktop: false, groupDb: GROUP, passwdDb: PASSWD, nsswitch, lookup });
    const refused = { mode: 0o600, warning: expect.stringMatching(/couldn't be proven here/) };
    // Files only (or no nsswitch.conf) and a private group: 0640 with group_add.
    expect(access(FILES)).toEqual({ mode: 0o640, groupAdd: 1001 });
    expect(access(undefined)).toEqual({ mode: 0o640, groupAdd: 1001 });
    expect(access(FILES, getent())).toEqual({ mode: 0o640, groupAdd: 1001 });
    // systemd (or any other source) anywhere: 0600, even with getent agreeing.
    expect(access('passwd: files systemd\ngroup: files systemd\n', getent())).toMatchObject(refused);
    expect(access(`${FILES}initgroups: files systemd\n`, getent())).toMatchObject(refused);
    expect(access(`${FILES}initgroups: files ldap\n`, getent())).toMatchObject(refused);
    // An nsswitch.conf that exists but can't be read, or is empty: 0600.
    expect(access(null, getent())).toMatchObject(refused);
    expect(access('', getent())).toMatchObject(refused);
    // getent can only refuse: another member or another primary-group user it shows keeps 0600.
    expect(access(FILES, getent('someone:x:1001:someone,dynuser\n'))).toMatchObject(refused);
    expect(access(FILES, getent(GROUP, `${PASSWD}dynuser:x:61234:1001::/:/usr/sbin/nologin\n`))).toMatchObject(refused);
  });

  it('an empty or failing getent never grants group read', () => {
    const empty: AccountLookup = () => '';
    const failing: AccountLookup = () => undefined;
    const notPrivate = { groupDb: `${GROUP.replace('someone:x:1001:', 'someone:x:1001:other')}`, passwdDb: PASSWD };
    for (const lookup of [empty, failing]) {
      // Where the files don't prove it, getent saying nothing changes nothing.
      expect(isPrivateGroup(1001, 1001, notPrivate.groupDb, notPrivate.passwdDb, FILES, lookup)).toBe(false);
      expect(isPrivateGroup(1001, 1001, GROUP, PASSWD, 'passwd: files systemd\ngroup: files systemd\n', lookup)).toBe(false);
      expect(isPrivateGroup(1001, 1001, GROUP, PASSWD, null, lookup)).toBe(false);
      expect(isPrivateGroup(1001, 1001, '', PASSWD, FILES, lookup)).toBe(false);
      // Where they do, it stays as the files say.
      expect(isPrivateGroup(1001, 1001, GROUP, PASSWD, FILES, lookup)).toBe(true);
    }
  });

  it.skipIf(process.platform !== 'linux' || spawnSync('getent', ['group', '0']).status !== 0)("getentLookup asks this computer's getent; a failure is undefined", () => {
    expect(getentLookup('group', String(process.getgid!()))).toMatch(new RegExp(`^[^:]*:[^:]*:${process.getgid!()}:`));
    expect(getentLookup('group', 'no-such-group-habblaud-test')).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('readNsswitch: missing = undefined (local files), unreadable = null', () => {
    const tmp = tempDir();
    try {
      expect(readNsswitch(join(tmp.dir, 'none.conf'))).toBeUndefined();
      const f = join(tmp.dir, 'nsswitch.conf');
      writeFileSync(f, 'passwd: files\n');
      expect(readNsswitch(f)).toBe('passwd: files\n');
      chmodSync(f, 0o000);
      expect(readNsswitch(f)).toBeNull();
      expect(readNsswitch(tmp.dir)).toBeNull();
    } finally {
      tmp.cleanup();
    }
  });

  it('hookKeyAccess: 0640 with group_add only on Linux without Docker Desktop, another uid and a private group; otherwise 0600, with a warning when the container needs the group', () => {
    const base = { platform: 'linux' as const, uid: 1001, gid: 1001, dockerDesktop: false, groupDb: GROUP, passwdDb: PASSWD };
    expect(hookKeyAccess(base)).toEqual({ mode: 0o640, groupAdd: 1001 });
    // Shared group (users) or a group with another member: stays 0600 and warns.
    for (const gid of [100, 1003, undefined]) {
      const r = hookKeyAccess({ ...base, gid });
      expect(r.mode, String(gid)).toBe(0o600);
      expect(r.groupAdd).toBeUndefined();
      expect(r.warning).toMatch(/can't read the key/);
    }
    // Unreadable group files: when in doubt, 0600 with the warning.
    expect(hookKeyAccess({ ...base, groupDb: '', passwdDb: '' })).toMatchObject({ mode: 0o600, warning: expect.any(String) });
    // No group needed: 0600, no warning.
    for (const over of [{ uid: 1000 }, { dockerDesktop: true }, { platform: 'darwin' as const }, { platform: 'win32' as const, uid: undefined }]) {
      expect(hookKeyAccess({ ...base, ...over }), JSON.stringify(over)).toEqual({ mode: 0o600 });
    }
  });
});

describe.skipIf(process.platform === 'win32')('docker-up: preparing the hook key on the host (prepareHookKey)', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const c of cleanups.splice(0)) c();
  });
  /** A fresh ~/.habblaud and the group a file created in it really gets (the folder's, when it is setgid). */
  function stateDir(): { dir: string; file: string; realGid: number } {
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    const dir = join(tmp.dir, '.habblaud');
    mkdirSync(dir, { mode: 0o700 });
    const st = statSync(dir);
    return { dir, file: join(dir, 'codex-hook.key'), realGid: st.mode & 0o2000 ? st.gid : process.getgid!() };
  }
  /** Host uid that needs the group (not the container's 1000); its primary group in /etc/passwd is 7777, never the file's. */
  const UID = 4242;
  const PRIMARY = 7777;
  /** Shared primary group, private real group: the real group decides, so 0640 with group_add. */
  const sharedPrimary = (g: number) => ({
    passwdDb: `me:x:${UID}:${PRIMARY}::/home/me:/bin/sh\nother:x:${UID + 1}:${PRIMARY}::/home/other:/bin/sh\n`,
    groupDb: `staff:x:${PRIMARY}:\nmine:x:${g}:\n`,
  });
  /** Private primary group, shared real group: the real group decides, so 0600 with the warning. */
  const privatePrimary = (g: number) => ({
    passwdDb: `me:x:${UID}:${PRIMARY}::/home/me:/bin/sh\nother:x:${UID + 1}:${UID + 1}::/home/other:/bin/sh\n`,
    groupDb: `me:x:${PRIMARY}:\nshared:x:${g}:me,other\n`,
  });
  const base = { platform: 'linux' as const, uid: UID, dockerDesktop: false, nsswitch: 'passwd: files\ngroup: files\n' };
  const modeOf = (f: string) => statSync(f).mode & 0o777;

  it("a new key is born 0600 and is judged by the group it really has, not by the user's primary group (both ways)", () => {
    let s = stateDir();
    let r = prepareHookKey({ ...base, dir: s.dir, ...sharedPrimary(s.realGid) });
    expect(statSync(s.file).gid).toBe(s.realGid);
    expect(r).toEqual({ file: realpathSync(s.file), gid: s.realGid, warnings: [] });
    expect(modeOf(s.file)).toBe(0o640);
    expect(readFileSync(s.file)).toHaveLength(32);
    s = stateDir();
    r = prepareHookKey({ ...base, dir: s.dir, ...privatePrimary(s.realGid) });
    expect(r.file).toBe(realpathSync(s.file));
    expect(r.gid).toBeUndefined();
    expect(r.warnings).toEqual([expect.stringMatching(/couldn't be proven here/)]);
    expect(modeOf(s.file)).toBe(0o600);
  });

  it('an existing key is judged the same way, by its real group: 0600 → 0640 with a private group, 0640 → 0600 with a shared one', () => {
    const s = stateDir();
    writeFileSync(s.file, Buffer.alloc(32, 5), { mode: 0o600 });
    chmodSync(s.file, 0o600);
    expect(prepareHookKey({ ...base, dir: s.dir, ...sharedPrimary(s.realGid) })).toEqual({ file: realpathSync(s.file), gid: s.realGid, warnings: [] });
    expect(modeOf(s.file)).toBe(0o640);
    const r = prepareHookKey({ ...base, dir: s.dir, ...privatePrimary(s.realGid) });
    expect(r).toMatchObject({ file: realpathSync(s.file), gid: undefined });
    expect(r.warnings).toHaveLength(1);
    expect(modeOf(s.file)).toBe(0o600);
    expect(readFileSync(s.file).equals(Buffer.alloc(32, 5))).toBe(true);
  });

  it('no group needed (Docker Desktop, uid 1000, macOS): 0600, and a too-open key of ours is put back to 0600', () => {
    for (const over of [{ dockerDesktop: true }, { uid: 1000 }, { platform: 'darwin' as const }]) {
      const s = stateDir();
      writeFileSync(s.file, Buffer.alloc(32, 6), { mode: 0o666 });
      chmodSync(s.file, 0o666);
      expect(prepareHookKey({ ...base, ...over, dir: s.dir, ...sharedPrimary(s.realGid) }), JSON.stringify(over)).toEqual({ file: realpathSync(s.file), gid: undefined, warnings: [] });
      expect(modeOf(s.file)).toBe(0o600);
    }
  });

  it('a symlink in place of the key: refused with a warning, nothing to mount, the target untouched', () => {
    const s = stateDir();
    const target = join(s.dir, '..', 'elsewhere.key');
    writeFileSync(target, Buffer.alloc(32, 7), { mode: 0o644 });
    chmodSync(target, 0o644);
    symlinkSync(target, s.file);
    const r = prepareHookKey({ ...base, dir: s.dir, ...sharedPrimary(s.realGid) });
    expect(r).toEqual({ warnings: [expect.stringMatching(/not a safe Codex hook key/)] });
    expect(lstatSync(s.file).isSymbolicLink()).toBe(true);
    expect(modeOf(target)).toBe(0o644);
  });

  it("a key owned by someone else: refused with a warning, nothing to mount, its mode untouched", () => {
    const s = stateDir();
    writeFileSync(s.file, Buffer.alloc(32, 8), { mode: 0o644 });
    chmodSync(s.file, 0o644);
    vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1);
    const r = prepareHookKey({ ...base, dir: s.dir, ...sharedPrimary(s.realGid) });
    expect(r).toEqual({ warnings: [expect.stringMatching(/not a safe Codex hook key/)] });
    expect(modeOf(s.file)).toBe(0o644);
  });

  it('a file of the wrong size: refused with a warning to delete it, never overwritten', () => {
    const s = stateDir();
    writeFileSync(s.file, 'short');
    expect(prepareHookKey({ ...base, dir: s.dir, ...sharedPrimary(s.realGid) })).toEqual({ warnings: [expect.stringMatching(/delete it/)] });
    expect(readFileSync(s.file, 'utf8')).toBe('short');
  });
});
