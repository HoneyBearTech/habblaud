// Antigravity usage helper (scripts/antigravity-usage.mjs, also run as a real process with a fake `agy`) and its
// installer (scripts/antigravity-usage-install.ts). All with a FAKE HOME and usage folder in temporary folders: nothing
// touches ~/.habblaud, launchd or systemd.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  findAgy,
  firstRunEnv,
  helperResult,
  installedUsageFile,
  jobCommands,
  jobEnv,
  jobFiles,
  lastNumbers,
  parseArgs,
  plistFor,
  run,
  savedUsageDir,
  systemdArg,
  systemdLogPath,
  systemdService,
  systemdTimer,
  unsafeJob,
  jobValues,
  type ExecResult,
  type Job,
  type RunContext,
  type RunOptions,
} from '../../scripts/antigravity-usage-install';
import { HAS_POSIX_MODES, tempDir } from './fixtures';

const HELPER = resolve(__dirname, '../../scripts/antigravity-usage.mjs');
const helper = (await import(pathToFileURL(HELPER).href)) as {
  parseUsageOutput: (text: unknown) => Array<{ name: string; limits: Array<Record<string, unknown>> }> | undefined;
  needsSignIn: (text: string) => boolean;
  writeUsageFile: (rec: unknown, dir: string) => string;
  fetchUsage: (o: { agy?: string; env?: NodeJS.ProcessEnv; stdinText?: string; now?: () => number; timeoutMs?: number }) => Promise<number>;
  USAGE_FILE: string;
  EXIT_FAILED: number;
  EXIT_SIGN_IN: number;
  SIGN_IN_LINE: string;
  FAILED_LINE: string;
};

type Bucket = { id: unknown; window: unknown; remaining_fraction: unknown; reset_time: unknown; name?: string; description?: string };

function bucket(id: string, window: string, left: number, reset: string): Bucket {
  return { id, name: 'Limit Remaining', description: 'Some words about the limit.', window, remaining_fraction: left, reset_time: reset };
}

/** Output shaped like `agy usage --json`, with made-up group names. */
function sample(over: { groups?: unknown; status?: string; command?: string; extra?: Record<string, unknown> } = {}): string {
  const groups = over.groups ?? [
    {
      name: 'Main Models',
      description: 'Models within this group: one, two',
      buckets: [bucket('main-weekly', 'weekly', 0.9583, '2026-12-08T14:33:02Z'), bucket('main-5h', '5h', 0.8856, '2026-12-02T22:48:28Z')],
    },
    {
      name: 'Other Models',
      description: 'Models within this group: three',
      buckets: [bucket('other-weekly', 'weekly', 1, '1970-01-01T00:00:00Z'), bucket('other-5h', '5h', 1, '1970-01-01T00:00:00Z')],
    },
  ];
  return JSON.stringify({
    conversation_id: '',
    status: over.status ?? 'SUCCESS',
    response: 'Main Models\tWeekly Limit Remaining\t96%\n',
    duration_seconds: 0,
    usage: { input_tokens: 0, total_tokens: 0 },
    command: { name: over.command ?? 'usage', data: { description: 'How limits work.', groups } },
    ...over.extra,
  });
}

describe('antigravity-usage.mjs: what is kept', () => {
  it('keeps only the group names and each limit id, window, fraction left and reset time', () => {
    const groups = helper.parseUsageOutput(sample());
    expect(groups).toEqual([
      {
        name: 'Main Models',
        limits: [
          { id: 'main-weekly', window: 'weekly', remaining_fraction: 0.9583, reset_time: '2026-12-08T14:33:02.000Z' },
          { id: 'main-5h', window: '5h', remaining_fraction: 0.8856, reset_time: '2026-12-02T22:48:28.000Z' },
        ],
      },
      {
        name: 'Other Models',
        limits: [
          { id: 'other-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00.000Z' },
          { id: 'other-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00.000Z' },
        ],
      },
    ]);
    // Descriptions, the response text, tokens and conversation id are dropped.
    expect(JSON.stringify(groups)).not.toMatch(/description|Models within|response|tokens|conversation/);
  });

  it('extra fields are ignored; unknown windows are skipped; a group left with no limit is dropped', () => {
    const groups = helper.parseUsageOutput(
      sample({
        extra: { new_field: { deep: [1, 2, 3] } },
        groups: [
          { name: 'Main Models', future: true, buckets: [{ ...bucket('main-5h', '5h', 0.5, '2026-12-02T22:48:28Z'), extra: 'x' }, bucket('main-month', 'monthly', 0.2, '2026-12-30T00:00:00Z')] },
          { name: 'Other Models', buckets: [bucket('other-day', 'daily', 0.1, '2026-12-03T00:00:00Z')] },
        ],
      }),
    );
    expect(groups).toEqual([{ name: 'Main Models', limits: [{ id: 'main-5h', window: '5h', remaining_fraction: 0.5, reset_time: '2026-12-02T22:48:28.000Z' }] }]);
  });

  it('accepts a limit with no reset time (not used yet): it is kept, with no reset_time, and so are the other groups', () => {
    const { reset_time: _weekly, ...weekly } = bucket('other-weekly', 'weekly', 1, '');
    const { reset_time: _fiveHour, ...fiveHour } = bucket('other-5h', '5h', 1, '');
    const groups = helper.parseUsageOutput(
      sample({
        groups: [
          { name: 'Main Models', buckets: [bucket('main-weekly', 'weekly', 0.9583, '2026-12-08T14:33:02Z'), bucket('main-5h', '5h', 0.8856, '2026-12-02T22:48:28Z')] },
          { name: 'Other Models', buckets: [weekly, fiveHour] },
        ],
      }),
    );
    // toStrictEqual: a reset_time key left as undefined would fail too.
    expect(groups).toStrictEqual([
      {
        name: 'Main Models',
        limits: [
          { id: 'main-weekly', window: 'weekly', remaining_fraction: 0.9583, reset_time: '2026-12-08T14:33:02.000Z' },
          { id: 'main-5h', window: '5h', remaining_fraction: 0.8856, reset_time: '2026-12-02T22:48:28.000Z' },
        ],
      },
      {
        name: 'Other Models',
        limits: [
          { id: 'other-weekly', window: 'weekly', remaining_fraction: 1 },
          { id: 'other-5h', window: '5h', remaining_fraction: 1 },
        ],
      },
    ]);
  });

  it('refuses a reset time that is there but malformed: wrong type, blank, too long or not a date', () => {
    const padded = `2026-12-02T22:48:28Z${' '.repeat(45)}`; // a valid date, but 65 characters
    for (const reset of [null, 1_790_000_000, false, {}, [], '', '   ', padded, 'next tuesday']) {
      const groups = [{ name: 'Main Models', buckets: [{ ...bucket('main-5h', '5h', 0.5, ''), reset_time: reset }] }];
      expect(helper.parseUsageOutput(sample({ groups })), JSON.stringify(reset)).toBeUndefined();
    }
  });

  it('refuses broken JSON, anything but a success of the usage command, and values of the wrong kind', () => {
    for (const bad of [
      '',
      '{"status":"SUCCESS"',
      'not json',
      '[]',
      sample({ status: 'ERROR' }),
      sample({ command: 'chat' }),
      sample({ groups: [] }),
      sample({ groups: 'Main Models' }),
      sample({ groups: [{ name: '', buckets: [bucket('a', '5h', 0.5, '2026-12-02T22:48:28Z')] }] }),
      sample({ groups: [{ name: 'Main\u0007Models', buckets: [bucket('a', '5h', 0.5, '2026-12-02T22:48:28Z')] }] }),
      sample({ groups: [{ name: 'Main Models', buckets: [bucket('a', '5h', 1.5, '2026-12-02T22:48:28Z')] }] }),
      sample({ groups: [{ name: 'Main Models', buckets: [bucket('a', '5h', -0.1, '2026-12-02T22:48:28Z')] }] }),
      sample({ groups: [{ name: 'Main Models', buckets: [{ ...bucket('a', '5h', 0.5, ''), remaining_fraction: '0.5' }] }] }),
      sample({ groups: [{ name: 'Main Models', buckets: [bucket('a', '5h', 0.5, 'next tuesday')] }] }),
      sample({ groups: [{ name: 'Main Models', buckets: [{ ...bucket('a', '5h', 0.5, '2026-12-02T22:48:28Z'), id: 42 }] }] }),
      sample({ groups: [{ name: 'Main Models', buckets: [{ ...bucket('a', '5h', 0.5, '2026-12-02T22:48:28Z'), window: 5 }] }] }),
      sample({ groups: [{ name: 'Main Models', buckets: 'none' }] }),
    ]) {
      expect(helper.parseUsageOutput(bad), bad.slice(0, 80)).toBeUndefined();
    }
  });

  it('refuses output that is too big: over 64 KB, more than 8 groups or 8 limits, names over 100 characters', () => {
    const g = (i: number) => ({ name: `Group ${i}`, buckets: [bucket(`g${i}`, '5h', 0.5, '2026-12-02T22:48:28Z')] });
    expect(helper.parseUsageOutput(sample({ groups: Array.from({ length: 8 }, (_, i) => g(i)) }))).toHaveLength(8);
    expect(helper.parseUsageOutput(sample({ groups: Array.from({ length: 9 }, (_, i) => g(i)) }))).toBeUndefined();
    const many = Array.from({ length: 9 }, (_, i) => bucket(`b${i}`, '5h', 0.5, '2026-12-02T22:48:28Z'));
    expect(helper.parseUsageOutput(sample({ groups: [{ name: 'Main Models', buckets: many }] }))).toBeUndefined();
    expect(helper.parseUsageOutput(sample({ groups: [{ name: 'M'.repeat(101), buckets: [many[0]] }] }))).toBeUndefined();
    expect(helper.parseUsageOutput(sample({ groups: [{ name: 'M'.repeat(100), buckets: [many[0]] }] }))).toHaveLength(1);
    expect(helper.parseUsageOutput(sample({ extra: { padding: 'x'.repeat(64 * 1024) } }))).toBeUndefined();
  });

  it('recognizes a sign-in message ("sign in" / "signed in", any case) without keeping it', () => {
    expect(helper.needsSignIn('Error: please sign in to continue')).toBe(true);
    expect(helper.needsSignIn('You are not Signed In.')).toBe(true);
    expect(helper.needsSignIn('SIGN-IN required')).toBe(true);
    expect(helper.needsSignIn('You are not logged in.')).toBe(false);
    expect(helper.needsSignIn('please log in')).toBe(false);
    expect(helper.needsSignIn('dial tcp: no such host')).toBe(false);
  });
});

describe('antigravity-usage.mjs: writing the file', { timeout: 20_000 }, () => {
  let tmp: ReturnType<typeof tempDir>;
  let usageDir: string;
  let env: NodeJS.ProcessEnv;
  const file = () => join(usageDir, helper.USAGE_FILE);

  beforeEach(() => {
    tmp = tempDir('habblaud-agy-usage-');
    usageDir = join(tmp.dir, 'usage');
    env = { PATH: process.env.PATH, HOME: join(tmp.dir, 'home'), HABBLAUD_USAGE_DIR: usageDir };
  });
  afterEach(() => tmp.cleanup());

  it('writes {fetchedAt, groups} atomically, readable only by its owner', async () => {
    expect(await helper.fetchUsage({ env, stdinText: sample(), now: () => 1_790_000_000_000 })).toBe(0);
    const rec = JSON.parse(readFileSync(file(), 'utf8'));
    expect(Object.keys(rec)).toEqual(['fetchedAt', 'groups']);
    expect(rec.fetchedAt).toBe(1_790_000_000_000);
    expect(rec.groups.map((g: { name: string }) => g.name)).toEqual(['Main Models', 'Other Models']);
    expect(readdirSync(usageDir)).toEqual([helper.USAGE_FILE]); // no tmp left behind
    if (HAS_POSIX_MODES) {
      expect(statSync(file()).mode & 0o777).toBe(0o600);
      expect(statSync(usageDir).mode & 0o777).toBe(0o700);
    }
  });

  it('the tmp file is new and unguessable: a symlink at the old pid-only name is never followed', () => {
    if (!HAS_POSIX_MODES) return;
    mkdirSync(usageDir, { recursive: true, mode: 0o700 });
    const victim = join(tmp.dir, 'victim.txt');
    writeFileSync(victim, 'untouched');
    const planted = join(usageDir, `${helper.USAGE_FILE}.${process.pid}.tmp`);
    symlinkSync(victim, planted);
    const written = helper.writeUsageFile({ fetchedAt: 1, groups: [] }, usageDir);
    expect(readFileSync(victim, 'utf8')).toBe('untouched');
    expect(lstatSync(planted).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(written, 'utf8'))).toEqual({ fetchedAt: 1, groups: [] });
    expect(statSync(written).mode & 0o777).toBe(0o600);
    expect(readdirSync(usageDir).sort()).toEqual([helper.USAGE_FILE, `${helper.USAGE_FILE}.${process.pid}.tmp`].sort());
    expect(readFileSync(HELPER, 'utf8')).toMatch(/randomBytes\(\d+\)[\s\S]*flag: 'wx'/);
  });

  it('on bad output writes nothing and keeps the old file', async () => {
    expect(await helper.fetchUsage({ env, stdinText: '{"status":"ERROR"}' })).toBe(helper.EXIT_FAILED);
    expect(existsSync(usageDir)).toBe(false);
    expect(await helper.fetchUsage({ env, stdinText: sample(), now: () => 1 })).toBe(0);
    expect(await helper.fetchUsage({ env, stdinText: 'garbage', now: () => 2 })).toBe(helper.EXIT_FAILED);
    expect(JSON.parse(readFileSync(file(), 'utf8')).fetchedAt).toBe(1);
  });

  describe.skipIf(process.platform === 'win32')('as a real process with a fake agy', () => {
    function fakeAgy(script: string): string {
      const dir = join(tmp.dir, 'bin');
      mkdirSync(dir, { recursive: true });
      const p = join(dir, 'agy');
      writeFileSync(p, `#!/bin/sh\n${script}\n`);
      chmodSync(p, 0o755);
      return p;
    }
    const runHelper = (args: string[], input?: string) =>
      spawnSync(process.execPath, [HELPER, ...args], { env, input, encoding: 'utf8', timeout: 15_000 });

    it('runs `agy usage --json` and writes the file; prints nothing on success', () => {
      const out = join(tmp.dir, 'sample.json');
      writeFileSync(out, sample());
      const agy = fakeAgy(`[ "$1 $2" = "usage --json" ] || exit 9\necho "secret-stderr-text" >&2\ncat "${out}"`);
      const r = runHelper(['--agy', agy]);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
      expect(r.stderr).toBe('');
      expect(JSON.parse(readFileSync(file(), 'utf8')).groups).toHaveLength(2);
    });

    it('agy needs signing in: its own exit code and one fixed line, never what agy printed', () => {
      const agy = fakeAgy('echo "Error: please sign in (token abc123 expired)" >&2\nexit 1');
      const r = runHelper(['--agy', agy]);
      expect(r.status).toBe(helper.EXIT_SIGN_IN);
      expect(r.stderr).toBe(`${helper.SIGN_IN_LINE}\n`);
      expect(r.stderr).not.toMatch(/abc123/);
      expect(existsSync(file())).toBe(false);
    });

    it('"needs signing in" only when agy exited with an error and said "sign in"; otherwise the generic failure', () => {
      for (const script of ['echo "you are signed in as someone" >&2\necho "{not json"', 'echo "please log in" >&2\nexit 1', 'echo "sign in" \nexit 1']) {
        const r = runHelper(['--agy', fakeAgy(script)]);
        expect(r.status, script).toBe(helper.EXIT_FAILED);
        expect(r.stderr).toBe(`${helper.FAILED_LINE}\n`);
      }
      expect(runHelper(['--agy', fakeAgy('echo "Not Signed In" >&2\nexit 4')]).status).toBe(helper.EXIT_SIGN_IN);
    });

    it('any other failure: another exit code and one fixed line; nothing written', () => {
      for (const script of ['echo "unknown command usage" >&2\nexit 2', 'echo "{not json"', 'exit 0']) {
        const r = runHelper(['--agy', fakeAgy(script)]);
        expect(r.status).toBe(helper.EXIT_FAILED);
        expect(r.stderr).toBe(`${helper.FAILED_LINE}\n`);
      }
      const missing = runHelper(['--agy', join(tmp.dir, 'nope', 'agy')]);
      expect(missing.status).toBe(helper.EXIT_FAILED);
      expect(runHelper(['--what']).status).toBe(helper.EXIT_FAILED);
      expect(existsSync(file())).toBe(false);
    });

    it('time limit: an agy that hangs is stopped', async () => {
      const agy = fakeAgy('sleep 10');
      const t0 = Date.now();
      expect(await helper.fetchUsage({ agy, env, timeoutMs: 300 })).toBe(helper.EXIT_FAILED);
      expect(Date.now() - t0).toBeLessThan(5_000);
    });

    it('output over 64 KB is refused', () => {
      const agy = fakeAgy(`head -c 70000 /dev/zero | tr '\\0' 'x'`);
      expect(runHelper(['--agy', agy]).status).toBe(helper.EXIT_FAILED);
      expect(existsSync(file())).toBe(false);
    });

    it('--stdin reads sample output instead of running agy', () => {
      const r = runHelper(['--stdin'], sample());
      expect(r.status).toBe(0);
      expect(JSON.parse(readFileSync(file(), 'utf8')).groups[0].name).toBe('Main Models');
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Installer
// ---------------------------------------------------------------------------------------------

const JOB: Job = {
  node: '/opt/node 22/bin/node',
  helper: '/Users/someone/My Projects/habblaud/scripts/antigravity-usage.mjs',
  agy: '/Users/someone/.local/bin/agy',
  home: '/Users/someone',
  logFile: '/Users/someone/.habblaud/logs/antigravity-usage.log',
};

describe('antigravity-usage-install: job files', () => {
  it('the environment: HOME, a PATH with the agy and node folders, HABBLAUD_USAGE_DIR only when set', () => {
    expect(jobEnv(JOB)).toEqual([
      ['HOME', '/Users/someone'],
      ['PATH', '/Users/someone/.local/bin:/opt/node 22/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'],
    ]);
    expect(jobEnv({ ...JOB, usageDir: '/data/usage' })).toContainEqual(['HABBLAUD_USAGE_DIR', '/data/usage']);
  });

  it('macOS: launchd every 5 minutes and at login, no KeepAlive, paths with spaces and & kept whole', () => {
    const plist = plistFor({ ...JOB, helper: '/Users/someone/R&D/habblaud/scripts/antigravity-usage.mjs' });
    expect(plist).toContain('<key>Label</key><string>com.habblaud.antigravity-usage</string>');
    expect(plist).toContain('<string>/opt/node 22/bin/node</string><string>/Users/someone/R&amp;D/habblaud/scripts/antigravity-usage.mjs</string><string>--agy</string><string>/Users/someone/.local/bin/agy</string>');
    expect(plist).toContain('<key>StartInterval</key><integer>300</integer>');
    expect(plist).toContain('<key>RunAtLoad</key><true/>');
    expect(plist).not.toContain('KeepAlive');
    expect(plist).toContain('<key>HOME</key><string>/Users/someone</string>');
    expect(plist).toContain('<key>StandardErrorPath</key><string>/Users/someone/.habblaud/logs/antigravity-usage.log</string>');
    expect(plist).not.toContain('HABBLAUD_USAGE_DIR');
  });

  it('Linux: a oneshot service and a timer, every path quoted', () => {
    const unit = systemdService({ ...JOB, usageDir: '/data/my usage' });
    expect(unit).toContain('Type=oneshot');
    expect(unit).toContain('ExecStart="/opt/node 22/bin/node" "/Users/someone/My Projects/habblaud/scripts/antigravity-usage.mjs" "--agy" "/Users/someone/.local/bin/agy"');
    expect(unit).toContain('Environment="HOME=/Users/someone"');
    expect(unit).toContain('Environment="HABBLAUD_USAGE_DIR=/data/my usage"');
    expect(unit).toContain('StandardOutput=append:/Users/someone/.habblaud/logs/antigravity-usage.log');
    expect(unit).not.toContain('Restart=');
    const timer = systemdTimer();
    expect(timer).toContain('OnUnitActiveSec=5min');
    // The first run counts from when the timer starts, not from boot.
    expect(timer).toContain('OnActiveSec=1min');
    expect(timer).not.toContain('OnBootSec');
    expect(timer).toContain('Unit=habblaud-antigravity-usage.service');
    expect(timer).toContain('WantedBy=timers.target');
    expect(systemdArg('/a "b"/50%/$HOME\\x')).toBe('"/a \\"b\\"/50%%/$$HOME\\\\x"');
  });

  it('Linux: the log path goes raw after append: (spaces kept, % doubled); paths systemd cannot take are refused', () => {
    const unit = systemdService({ ...JOB, home: '/home/my user', logFile: '/home/my user/.habblaud/logs/antigravity-usage.log' });
    expect(unit).toContain('\nStandardOutput=append:/home/my user/.habblaud/logs/antigravity-usage.log\n');
    expect(unit).toContain('\nStandardError=append:/home/my user/.habblaud/logs/antigravity-usage.log\n');
    expect(systemdLogPath('/home/50%/a.log')).toBe('/home/50%%/a.log');
    for (const bad of ['relative/a.log', ' /home/a.log', '/home/a.log ', '/home/a\\', '/home/a\n.log']) expect(() => systemdLogPath(bad), JSON.stringify(bad)).toThrow(/can't be written in a systemd unit/);
  });

  it('a line break, carriage return, NUL or other control character in any job value is refused, for both job files', () => {
    expect(unsafeJob(jobValues(JOB))).toBeUndefined();
    const cases: Partial<Job>[] = [
      { home: '/Users/some\none' },
      { usageDir: '/data/us\rage' },
      { agy: '/x/agy\u0000' },
      { node: '/opt/node\u0007' },
      { helper: '/repo\n<key>Evil</key>/scripts/antigravity-usage.mjs' },
      { logFile: '/Users/someone/log\u007f' },
    ];
    for (const c of cases) {
      const job = { ...JOB, ...c };
      expect(unsafeJob(jobValues(job)), JSON.stringify(c)).toMatch(/has a line break or another control character .*Nothing was changed\./);
      expect(() => plistFor(job)).toThrow(/control character/);
      expect(() => systemdService(job)).toThrow(/control character/);
    }
    expect(unsafeJob([['HOME', '/h'], ['HABBLAUD_USAGE_DIR', undefined]])).toBeUndefined();
  });

  it('the job file keeps the usage folder: read back from the plist and from the service', () => {
    const dir = '/data/R&D "usage" 50%\\x';
    expect(savedUsageDir(plistFor({ ...JOB, usageDir: dir }))).toBe(dir);
    expect(savedUsageDir(systemdService({ ...JOB, usageDir: dir }))).toBe(dir);
    expect(savedUsageDir(plistFor(JOB))).toBeUndefined();
    expect(savedUsageDir(systemdService(JOB))).toBeUndefined();
    expect(savedUsageDir('')).toBeUndefined();
  });

  it('the first run gets the job environment plus USER, TMPDIR, XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS when set', () => {
    const env = { USER: 'someone', TMPDIR: '/tmp/x', XDG_RUNTIME_DIR: '/run/user/1000', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', HOME: '/elsewhere', SECRET_TOKEN: 'nope', PATH: '/whatever' };
    const e = firstRunEnv({ ...JOB, usageDir: '/data/usage' }, env);
    expect(e).toEqual({
      USER: 'someone',
      TMPDIR: '/tmp/x',
      XDG_RUNTIME_DIR: '/run/user/1000',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      HOME: '/Users/someone',
      PATH: '/Users/someone/.local/bin:/opt/node 22/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      HABBLAUD_USAGE_DIR: '/data/usage',
    });
    expect(Object.keys(firstRunEnv(JOB, { PATH: '/x' })).sort()).toEqual(['HOME', 'PATH']);
  });

  it('files and commands per system; none on others', () => {
    expect(jobFiles('darwin', '/h')?.map((f) => f.path)).toEqual(['/h/Library/LaunchAgents/com.habblaud.antigravity-usage.plist']);
    expect(jobFiles('linux', '/h')?.map((f) => f.path)).toEqual(['/h/.config/systemd/user/habblaud-antigravity-usage.service', '/h/.config/systemd/user/habblaud-antigravity-usage.timer']);
    expect(jobFiles('win32', '/h')).toBeUndefined();
    expect(jobCommands('darwin', '/h', 501, 'start')).toEqual([
      ['launchctl', 'bootout', 'gui/501/com.habblaud.antigravity-usage'],
      ['launchctl', 'bootstrap', 'gui/501', '/h/Library/LaunchAgents/com.habblaud.antigravity-usage.plist'],
    ]);
    expect(jobCommands('linux', '/h', 1000, 'start')).toContainEqual(['systemctl', '--user', 'enable', '--now', 'habblaud-antigravity-usage.timer']);
    expect(jobCommands('freebsd', '/h', 1000, 'start')).toEqual([]);
  });

  it('finds agy: --agy, else PATH, else ~/.local/bin', () => {
    const exe = (set: string[]) => (p: string) => set.includes(p);
    expect(findAgy('/x/agy', {}, '/h', exe(['/x/agy']))).toBe('/x/agy');
    expect(findAgy('/x/agy', {}, '/h', exe([]))).toBeUndefined();
    expect(findAgy(undefined, { PATH: '/a:/b' }, '/h', exe(['/b/agy', '/h/.local/bin/agy']))).toBe('/b/agy');
    expect(findAgy(undefined, { PATH: '/a' }, '/h', exe(['/h/.local/bin/agy']))).toBe('/h/.local/bin/agy');
    expect(findAgy(undefined, { PATH: '/a' }, '/h', exe([]))).toBeUndefined();
  });

  it('the helper result in one line, by exit code', () => {
    expect(helperResult(0)).toMatch(/^✓ First fetch worked/);
    expect(helperResult(3)).toMatch(/^! agy needs signing in/);
    expect(helperResult(1)).toMatch(/^! The first fetch didn't work/);
    expect(helperResult(null)).toMatch(/^! The first fetch didn't work/);
  });

  it('parses the options', () => {
    expect(parseArgs(['install', '--dry-run', '--agy', '/x/agy'])).toEqual({ command: 'install', dryRun: true, agy: '/x/agy', node: undefined });
    expect(parseArgs(['--help'])).toBe('help');
    expect(() => parseArgs(['install', '--agy'])).toThrow();
    expect(() => parseArgs([])).toThrow();
  });
});

describe.skipIf(process.platform === 'win32')('antigravity-usage-install: run (fake HOME, no real job)', () => {
  let tmp: ReturnType<typeof tempDir>;
  let home: string;
  let lines: string[];
  let calls: { cmd: string; args: string[]; env?: NodeJS.ProcessEnv }[];
  let helperStatus: number | null;

  beforeEach(() => {
    tmp = tempDir('habblaud-agy-install-');
    home = join(tmp.dir, 'my home');
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    writeFileSync(join(home, '.local', 'bin', 'agy'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    lines = [];
    calls = [];
    helperStatus = 0;
  });
  afterEach(() => tmp.cleanup());

  function ctx(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = { PATH: '/usr/bin' }): RunContext {
    return {
      env,
      home,
      platform,
      uid: 501,
      user: 'someone',
      now: new Date(1_790_000_000_000),
      nodePath: process.execPath,
      helperPath: '/repo/scripts/antigravity-usage.mjs',
      out: (l) => lines.push(l),
      exec: (cmd, args, e): ExecResult => {
        calls.push({ cmd, args, env: e });
        return { status: cmd === process.execPath ? helperStatus : 0, stderr: '' };
      },
    };
  }
  const opts = (command: RunOptions['command'], dryRun = false): RunOptions => ({ command, dryRun });

  it('--dry-run shows the files and commands and changes nothing', () => {
    expect(run(opts('install', true), ctx('darwin'))).toBe(0);
    expect(calls).toEqual([]);
    expect(existsSync(join(home, 'Library'))).toBe(false);
    expect(existsSync(join(home, '.habblaud'))).toBe(false);
    expect(lines.join('\n')).toMatch(/dry run: nothing written/);
    expect(lines.join('\n')).toMatch(/would run: launchctl bootstrap gui\/501/);
  });

  it('macOS install: writes the plist, starts it, runs the helper once with the job environment', () => {
    expect(run(opts('install'), ctx('darwin', { PATH: '/usr/bin', HABBLAUD_USAGE_DIR: join(tmp.dir, 'usage') }))).toBe(0);
    const plist = readFileSync(join(home, 'Library', 'LaunchAgents', 'com.habblaud.antigravity-usage.plist'), 'utf8');
    expect(plist).toContain(`<string>${join(home, '.local', 'bin', 'agy')}</string>`);
    expect(plist).toContain(`<key>HABBLAUD_USAGE_DIR</key><string>${join(tmp.dir, 'usage')}</string>`);
    expect(calls.map((c) => c.cmd)).toEqual(['launchctl', 'launchctl', process.execPath]);
    const run1 = calls[2];
    expect(run1.args).toEqual(['/repo/scripts/antigravity-usage.mjs', '--agy', join(home, '.local', 'bin', 'agy')]);
    expect(run1.env).toMatchObject({ HOME: home, HABBLAUD_USAGE_DIR: join(tmp.dir, 'usage') });
    expect(lines.join('\n')).toMatch(/First fetch worked/);
    if (HAS_POSIX_MODES) expect(statSync(join(home, '.habblaud', 'logs')).mode & 0o777).toBe(0o700);
  });

  it('Linux install: service + timer enabled, says how to keep it running while logged out; sign-in result', () => {
    helperStatus = 3;
    expect(run(opts('install'), ctx('linux'))).toBe(0);
    expect(existsSync(join(home, '.config', 'systemd', 'user', 'habblaud-antigravity-usage.service'))).toBe(true);
    expect(existsSync(join(home, '.config', 'systemd', 'user', 'habblaud-antigravity-usage.timer'))).toBe(true);
    expect(calls.slice(0, 2).map((c) => c.args.join(' '))).toEqual(['--user daemon-reload', '--user enable --now habblaud-antigravity-usage.timer']);
    expect(lines.join('\n')).toMatch(/agy needs signing in/);
    expect(lines.join('\n')).toMatch(/loginctl enable-linger someone/);
  });

  it('log folder 700 even when it already existed; the log file is created 600 (an existing one is kept)', () => {
    const logs = join(home, '.habblaud', 'logs');
    mkdirSync(logs, { recursive: true, mode: 0o755 });
    chmodSync(logs, 0o755);
    expect(run(opts('install'), ctx('linux'))).toBe(0);
    const log = join(logs, 'antigravity-usage.log');
    expect(readFileSync(log, 'utf8')).toBe('');
    if (HAS_POSIX_MODES) {
      expect(statSync(logs).mode & 0o777).toBe(0o700);
      expect(statSync(log).mode & 0o777).toBe(0o600);
    }
    writeFileSync(log, 'earlier line\n');
    expect(run(opts('install'), ctx('darwin'))).toBe(0);
    expect(readFileSync(log, 'utf8')).toBe('earlier line\n');
  });

  it('a control character in HOME, HABBLAUD_USAGE_DIR, --agy, --node, the repo path or the agy found: refused, nothing changes', () => {
    const agy = join(home, '.local', 'bin', 'agy');
    const bad: Array<[RunOptions, Partial<RunContext>]> = [
      [opts('install'), { home: `${home}\nx` }],
      [opts('install'), { env: { PATH: '/usr/bin', HABBLAUD_USAGE_DIR: `${tmp.dir}/us\rage` } }],
      [{ ...opts('install'), agy: `${agy}\n` }, {}],
      [{ ...opts('install'), node: `${process.execPath}\u0000` }, {}],
      [opts('install'), { helperPath: '/repo\n/scripts/antigravity-usage.mjs' }],
      [opts('install', true), { helperPath: '/repo\t/scripts/antigravity-usage.mjs' }],
    ];
    for (const platform of ['darwin', 'linux'] as const) {
      for (const [o, over] of bad) {
        lines = [];
        expect(run(o, { ...ctx(platform), ...over }), JSON.stringify(over)).toBe(1);
        expect(lines.join('\n')).toMatch(/has a line break or another control character .*Nothing was changed\./);
      }
      // An agy found in a PATH folder whose name has a line break.
      const odd = join(tmp.dir, 'odd\nbin');
      mkdirSync(odd, { recursive: true });
      writeFileSync(join(odd, 'agy'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      lines = [];
      expect(run(opts('install'), ctx(platform, { PATH: odd }))).toBe(1);
      expect(lines.join('\n')).toMatch(/--agy has a line break/);
    }
    expect(calls).toEqual([]);
    expect(readdirSync(home)).toEqual(['.local']);
  });

  it('status and uninstall use the usage folder saved in the job, not the one of the current shell', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const saved = join(tmp.dir, `saved ${platform}`);
      const other = join(tmp.dir, `other ${platform}`);
      expect(run(opts('install'), ctx(platform, { PATH: '/usr/bin', HABBLAUD_USAGE_DIR: saved }))).toBe(0);
      expect(installedUsageFile(platform, home)).toBe(join(saved, 'antigravity-usage.json'));
      for (const d of [saved, other]) {
        mkdirSync(d, { recursive: true });
        writeFileSync(join(d, 'antigravity-usage.json'), JSON.stringify({ fetchedAt: 1_790_000_000_000 - 60_000, groups: [] }));
      }
      lines = [];
      run(opts('status'), ctx(platform, { PATH: '/usr/bin', HABBLAUD_USAGE_DIR: other }));
      // The real path, not a ~ form.
      expect(lines).toContain(`• ${join(saved, 'antigravity-usage.json')}: last numbers fetched 1 min ago`);
      expect(run(opts('uninstall'), ctx(platform, { PATH: '/usr/bin', HABBLAUD_USAGE_DIR: other }))).toBe(0);
      expect(existsSync(join(saved, 'antigravity-usage.json'))).toBe(false);
      expect(existsSync(join(other, 'antigravity-usage.json'))).toBe(true);
    }
    // No job installed: the default folder, whatever the shell says.
    expect(installedUsageFile('darwin', home)).toBe(join(home, '.habblaud', 'usage', 'antigravity-usage.json'));
    lines = [];
    run(opts('status'), ctx('darwin', { PATH: '/usr/bin', HABBLAUD_USAGE_DIR: join(tmp.dir, 'other darwin') }));
    expect(lines).toContain(`• ${join(home, '.habblaud', 'usage', 'antigravity-usage.json')}: no numbers yet`);
  });

  it('the first run passes on USER, TMPDIR, XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS from the installer', () => {
    expect(run(opts('install'), ctx('linux', { PATH: '/usr/bin', USER: 'someone', XDG_RUNTIME_DIR: '/run/user/1000', OTHER: 'x' }))).toBe(0);
    const first = calls.find((c) => c.cmd === process.execPath)!;
    expect(first.env).toEqual({ USER: 'someone', XDG_RUNTIME_DIR: '/run/user/1000', HOME: home, PATH: expect.any(String) });
  });

  it('unsupported system: says so and changes nothing', () => {
    expect(run(opts('install'), ctx('win32'))).toBe(1);
    expect(run(opts('uninstall'), ctx('freebsd'))).toBe(1);
    expect(calls).toEqual([]);
    expect(lines.every((l) => /aren't supported/.test(l))).toBe(true);
    expect(readdirSync(home)).toEqual(['.local']);
  });

  it('no agy: nothing changes', () => {
    expect(run({ ...opts('install'), agy: join(tmp.dir, 'nope') }, ctx('darwin'))).toBe(1);
    expect(calls).toEqual([]);
    expect(existsSync(join(home, 'Library'))).toBe(false);
  });

  it('status and uninstall: age of the last numbers, then the job and its usage file go away', () => {
    const env = { PATH: '/usr/bin', HABBLAUD_USAGE_DIR: join(tmp.dir, 'usage') };
    run(opts('status'), ctx('darwin', env));
    expect(lines.join('\n')).toMatch(/job: not installed/);
    expect(lines.join('\n')).toMatch(/no numbers yet/);
    run(opts('install'), ctx('darwin', env));
    mkdirSync(join(tmp.dir, 'usage'), { recursive: true });
    const usageFile = join(tmp.dir, 'usage', 'antigravity-usage.json');
    writeFileSync(
      usageFile,
      JSON.stringify({ fetchedAt: 1_790_000_000_000 - 4 * 60_000, groups: [{ name: 'Main Models', limits: [{ id: 'm', window: '5h', remaining_fraction: 0.885, reset_time: '2026-12-02T22:48:28Z' }] }] }),
    );
    lines = [];
    calls = [];
    run(opts('status'), ctx('darwin', env));
    expect(lines.join('\n')).toMatch(/job: installed and on/);
    expect(lines.join('\n')).toMatch(/last numbers fetched 4 min ago \(Main Models: 5h 12% · week —\)/);

    lines = [];
    calls = [];
    expect(run(opts('uninstall', true), ctx('darwin', env))).toBe(0);
    expect(existsSync(usageFile)).toBe(true);
    expect(run(opts('uninstall'), ctx('darwin', env))).toBe(0);
    expect(calls.map((c) => c.args[0])).toEqual(['bootout']);
    expect(existsSync(join(home, 'Library', 'LaunchAgents', 'com.habblaud.antigravity-usage.plist'))).toBe(false);
    expect(existsSync(usageFile)).toBe(false);
    lines = [];
    expect(run(opts('uninstall'), ctx('darwin', env))).toBe(0);
    expect(lines).toEqual(["= the Antigravity usage job wasn't installed"]);
  });

  it('lastNumbers ignores a broken file', () => {
    const f = join(tmp.dir, 'x.json');
    writeFileSync(f, '{nope');
    expect(lastNumbers(f, 0)).toBeUndefined();
  });
});
