import { describe, expect, it } from 'vitest';
import {
  describeCommand,
  describePrompt,
  describeShellJob,
  describeTool,
  describeWaitingFor,
  looksPortuguese,
  maskedCut,
  maskSecrets,
  scanHead,
  shellWords,
  SPECIAL,
  splitShell,
} from './activity';

describe('describeCommand', () => {
  it('only the first line decides (heredoc does not confuse it)', () => {
    expect(describeCommand("cat > /tmp/x/notes.md <<'EOF'\nrun vitest later\nEOF").text).toBe('Writing notes.md');
    expect(describeCommand("cat <<'EOF' > server/README.md\n# x\nEOF").text).toBe('Writing README.md');
    expect(describeCommand("python3 - <<'EOF'\nimport os\nEOF").text).toBe('Running a Python script');
    expect(describeCommand("node -e 'console.log(1)'").text).toBe('Running a Node script');
  });

  it('common commands', () => {
    expect(describeCommand('npx vitest run server').text).toBe('Running tests');
    expect(describeCommand('cd /x && git commit -m "feat"').text).toBe('Committing');
    expect(describeCommand('node scripts/shot.mjs http://x out.png').text).toBe('Running shot.mjs');
    expect(describeCommand('tail -n 20 server.log').text).toBe('Reading server.log');
    expect(describeCommand('tee -a log.txt').text).toBe('Writing log.txt');
  });
});

describe('describeCommand in words (real cases that fell into the raw English description)', () => {
  const t = (cmd: string, desc?: string) => describeCommand(cmd, desc).text;

  it('first line with a real command; prefixes and assignments do not count', () => {
    expect(t('S=/tmp/x\nnode scripts/shot.mjs x $S/a.png', 'Screenshot real-data UI on port 4763')).toBe('Running shot.mjs');
    expect(t('HABBLAUD_PORT=1 nohup npx tsx server/index.ts --dev > /tmp/s.log 2>&1 &', 'Start real-data server')).toBe('Running index.ts');
    expect(t('set -e\nexport A=1\n# comment\nnpm test')).toBe('Running tests');
    expect(t('sleep 5 && curl -s localhost:4771/')).toBe('Testing the local server (:4771/)');
    expect(t('(cd client && npm test)')).toBe('Running tests');
    expect(t('bash -c "npm run build"')).toBe('Building the project');
    // Command substitution is part of the assignment, not a command.
    expect(t('S=/tmp/x; NOW=$(date +%s); echo "{\\"a\\":$((NOW+1))}" | HOME=$S node scripts/statusline-tap.mjs; ls $S')).toBe('Running statusline-tap.mjs');
  });

  it('readers cut at the first |, ; or &&', () => {
    expect(t('sed -n 1,80p rug.ts', 'Read art rug implementation')).toBe('Reading rug.ts');
    expect(t("sed -n '140,700p' server/sources/transcript.ts")).toBe('Reading transcript.ts');
    expect(t('cat a.ts b.ts | head -700')).toBe('Reading a.ts and b.ts');
    expect(t('cat a.ts b.ts c.ts')).toBe('Reading a.ts and 2 more');
    expect(t('head -30 x.ts; ls | head')).toBe('Reading x.ts');
    expect(t("awk '{print $1}' data.csv")).toBe('Reading data.csv');
    expect(t('tail -f /tmp/server.log')).toBe('Following server.log');
    expect(t('wc -l server/*.ts shared/*.ts scripts/*')).toBe('Counting lines in 3 files');
    expect(t('echo "---"; tail -n 20 server.log')).toBe('Reading server.log');
  });

  it('processes, network, search and editing', () => {
    expect(t('pkill -f "vite.*4771"', 'Stop preview')).toBe('Stopping a process');
    expect(t('ps aux | grep vite')).toBe('Checking processes');
    expect(t('lsof -i :4771')).toBe("Checking who's using port 4771");
    expect(t('curl -s localhost:4763/api/snapshot | jq .rev')).toBe('Testing the local API (:4763/api/snapshot)');
    expect(t('curl http://127.0.0.1:4747/api/health')).toBe('Testing the local API (:4747/api/health)');
    expect(t('curl -o out.png -sS https://www.example.com/x.png')).toBe('Calling example.com');
    expect(t('grep "a\\|b" file.ts')).toBe('Searching for “a | b”');
    expect(t('sed -i "" "s/a/b/" src/x.ts')).toBe('Editing x.ts');
    expect(t('echo "hi" > output.txt')).toBe('Writing output.txt');
    expect(t('npx tsc --noEmit -p server/tsconfig.json')).toBe('Checking types (TypeScript)');
    expect(t('VITE_PORT=4771 nohup npx vite --config vite.config.ts --strictPort > x.log 2>&1 &')).toBe('Starting the dev server');
    expect(t('git -C /x status --short')).toBe('Checking git status');
    expect(t('npm run docker:up -- --no-build')).toBe('Running script docker:up');
  });

  it('loops: the body decides', () => {
    expect(t('for f in a.ts b.ts; do wc -l $f; done')).toBe('Counting lines');
    expect(t('for f in *.ts\ndo\n  cat $f\ndone')).toBe('Reading a file');
  });

  it('description only becomes the text when in Portuguese; otherwise, generic text and description in the detail', () => {
    expect(t('ffmpeg -i a.mp4 b.gif', 'Converte o vídeo para gif')).toBe('Converte o vídeo para gif');
    const en = describeCommand('ffmpeg -i a.mp4 b.gif', 'Convert video to gif');
    expect(en.text).toBe('Running ffmpeg');
    expect(en.detail).toBe('Convert video to gif — ffmpeg -i a.mp4 b.gif');
    expect(t('$(weird) | x')).toBe('Running a command in the terminal');
    expect(looksPortuguese('Count transcripts containing cost-state lines')).toBe(false);
    expect(looksPortuguese('Roda os testes do servidor')).toBe(true);
  });
});

describe('masked secrets', () => {
  it('commands with tokens, passwords and keys', () => {
    const d = describeCommand('curl -sS -H "Authorization: Bearer FAKE_TOKEN_123" https://api.example.com/v1');
    expect(d.text).toBe('Calling api.example.com');
    expect(d.detail).toBe('curl -sS -H "Authorization: ***" https://api.example.com/v1');
    expect(describeCommand('curl -u admin:s3cr3t https://x.com/api').detail).toBe('curl -u admin:*** https://x.com/api');
    expect(describeCommand('GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz123456 gh pr list').detail).toBe('GITHUB_TOKEN=*** gh pr list');
    expect(describeCommand('psql "postgres://user:pa55word@db.host:5432/app"').detail).toBe('psql "postgres://user:***@db.host:5432/app"');
    expect(maskSecrets('x sk-ant-api03-abcdefghijklmnop y')).toBe('x sk-*** y');
    expect(maskSecrets('Bearer abcdef123456')).toBe('Bearer ***');
    expect(maskSecrets('curl "https://x.com/?token=abc&x=1" --password hunter2')).toBe('curl "https://x.com/?token=***&x=1" --password ***');
    expect(maskSecrets('{"password": "x", "max_tokens": 100}')).toBe('{"password": "***", "max_tokens": 100}');
    expect(maskSecrets('AKIAABCDEFGHIJKLMNOP eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4f')).toBe('AKIA*** eyJ***');
    // User prompt with a pasted token.
    expect(describePrompt('use the key sk-proj-0123456789abcdef to test').detail).toBe('use the key sk-*** to test');
  });

  it('webhooks and npm_/hf_ tokens (the secret disappears, the host stays)', () => {
    // Built in parts: the whole URL in the source triggers GitHub's push protection.
    const slack = ['https://hooks.slack.com/services', 'T00000000', 'B00000000', 'X'.repeat(24)].join('/');
    expect(maskSecrets(`curl -X POST ${slack}`)).toBe(
      'curl -X POST https://hooks.slack.com/services/***',
    );
    expect(maskSecrets('https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz-_0123456789')).toBe(
      'https://discord.com/api/webhooks/***',
    );
    expect(maskSecrets('https://discordapp.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz-_0123456789')).toBe(
      'https://discordapp.com/api/webhooks/***',
    );
    expect(maskSecrets('curl https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawX/sendMessage')).toBe(
      'curl https://api.telegram.org/bot***/sendMessage',
    );
    expect(maskSecrets('uses npm_1234567890abcdef1234567890abcdef1234 in ci')).toBe('uses npm_*** in ci');
    expect(maskSecrets('key hf_abcdefghijklmnopqrstuvwxyz01234567 lying around')).toBe('key hf_*** lying around');
  });

  it('common text with npm or hf is not a secret', () => {
    const s = 'run npm test and npm run build; the hf model from huggingface uses npm_config_cache';
    expect(maskSecrets(s)).toBe(s);
  });

  it('masks before cutting: a token split at the old cut does not leak its beginning', () => {
    const tok = `ghp_${'A'.repeat(36)}`;
    const cases: Array<[{ text: string } | { label: string }, string]> = [
      [describeTool('Grep', { pattern: `password ${tok}` }), 'Searching for “password gh*_***”'],
      [describeTool('Glob', { pattern: `src/files/${tok}` }), 'Looking for src/files/gh*_***'],
      [describeTool('WebSearch', { query: `error with ${tok} in CI` }), 'Searching the web for “error with gh*_*** in…'],
      [describeTool('WebFetch', { url: `not-a-url ${tok}` }), 'Reading not-a-url gh*_***'],
      [describePrompt(`use the key ${tok} now`), 'New task: “use the key gh*_*** now”'],
      [describeCommand(`rg "password ${tok}"`), 'Searching for “password gh*_***”'],
      [describeCommand(`curl http://localhost:3000/api/${tok}`), 'Testing the local API (:3000/api/gh*_***)'],
      [describeShellJob('Monitor', { ws: { url: `no-scheme ${tok}` } }), 'Listening to no-scheme gh*_***'],
    ];
    for (const [d, text] of cases) {
      expect('label' in d ? d.label : d.text).toBe(text);
      expect(JSON.stringify(d)).not.toContain('ghp_A');
    }
    // A valid address whose subdomain is a token: the host is masked too.
    const ws = describeShellJob('Monitor', { ws: { url: `wss://${tok}.example.com/stream` } });
    expect(ws.label).toBe('Listening to gh*_***.example.com');
    expect(JSON.stringify(ws)).not.toMatch(/ghp_a/i);
    // URL lower-cases the host: an upper-case key in it is masked as written.
    const key = 'AKIA' + 'ABCDEFGHIJKLMNOP';
    const upper = describeShellJob('Monitor', { ws: { url: `wss://${key}.example.com/stream` } });
    expect(upper.label).toBe('Listening to AKIA***.example.com');
    expect(JSON.stringify(upper)).not.toMatch(/AKIAABCD|akiaabcd/i);
    expect(describeTool('WebFetch', { url: `https://user:pw@${key}.example.com:8080/x` }).text).toBe('Reading AKIA***.example.com');
    expect(describeShellJob('Monitor', { ws: { url: 'wss://WWW.Events.example.com/stream' } }).label).toBe('Listening to events.example.com');
    // The "waiting for" text was cut and never masked.
    expect(describeWaitingFor(`waiting on ${tok}`)).toBe('waiting on gh*_***');
  });

  it('masks before cutting even with plenty of blanks before the secret (the earlier cut does not split the token)', () => {
    const tok = `ghp_${'A'.repeat(36)}`;
    const results = [
      describePrompt(`Key:${' '.repeat(220)}${tok}`),
      describePrompt(`${' '.repeat(215)}DB_PASSWORD="hunter2hunter2hunter2"`),
      describeCommand(`echo start${' '.repeat(1180)}${tok}`),
      describeShellJob('Bash', { command: `echo${' '.repeat(1190)} ${tok}`, description: `${' '.repeat(370)}${tok}` }),
      describeTool('AskUserQuestion', { questions: [{ question: `${' '.repeat(1190)}${tok}`, options: [{ label: 'Yes' }] }] }),
      // The command heuristic reads only the first 8000 characters: a token across that point cannot show up split.
      describeCommand(`# ${'x'.repeat(7977)}\ngrep -r ${tok}`),
    ];
    for (const d of results) {
      expect(JSON.stringify(d)).not.toContain('ghp_A');
      expect(JSON.stringify(d)).not.toContain('hunter2');
    }
  });

  it('the command heuristic still reads the lines of a multi-line command', () => {
    expect(describeCommand('# comment\nnpm test').text).toBe('Running tests');
    expect(describeCommand('set -e\n# GITHUB_TOKEN=ghp_0123456789abcdefghij\nnpm test').text).toBe('Running tests');
  });

  it('16 KiB without a secret but full of dots and dashes is described quickly', () => {
    const text = Array.from({ length: 2000 }, (_, i) => `a.b-c.d-${i}`).join('.').slice(0, 16 * 1024);
    const start = performance.now();
    describeTool('Grep', { pattern: text });
    describeCommand(text);
    describePrompt(`a.-${'a.-'.repeat(5460)}`);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('masking twice gives the same text as masking once, keeping the closing marks', () => {
    const tok = `ghp_${'A'.repeat(36)}`;
    const samples = [
      'GITHUB_TOKEN=ghp_0123456789abcdefghij npm run build',
      `“token=abc” and (GITHUB_TOKEN=${tok}) and [api_key: abc]`,
      '"password": "x", "max_tokens": 100',
      'curl -u admin:s3cr3t -H "Authorization: Bearer abcdef123456" --password hunter2 https://u:p@x.com/?token=abc&x=1',
      `(sk-proj-0123456789abcdef) ${tok}`,
    ];
    for (const s of samples) expect(maskSecrets(maskSecrets(s))).toBe(maskSecrets(s));
    // A value masked where it was cut, then wrapped in quotes or brackets and masked again with the description.
    for (const s of ['“token=***”', '(GITHUB_TOKEN=***)', '[api_key: ***]', '“--token ***”', '(--password=***)', '“-u admin:***”', '“Authorization: ***”', '(cookie: ***)']) {
      expect(maskSecrets(s)).toBe(s);
    }
    expect(describeTool('Grep', { pattern: 'token=abc' }).text).toBe('Searching for “token=***”');
    expect(describeTool('WebSearch', { query: '--password hunter2' }).text).toBe('Searching the web for “--password ***”');
    expect(describePrompt('DB_PASSWORD=hunter2').text).toBe('New task: “DB_PASSWORD=***”');
    // A value that only starts with *** is still masked.
    expect(maskSecrets('token=***-realvalue')).toBe('token=***');
    expect(maskSecrets('password=***!@#$')).toBe('password=***');
    expect(maskSecrets('token=***ñandú')).toBe('token=***');
    expect(maskSecrets('Authorization: ***!x')).toBe('Authorization: ***');
    expect(maskSecrets('--token ***ñ')).toBe('--token ***');
    expect(maskSecrets('-u admin:***!x')).toBe('-u admin:***');
  });

  it('a header value stays on its line', () => {
    expect(describeCommand('# send the Authorization:\nnpm test').text).toBe('Running tests');
    expect(maskSecrets('Authorization: Bearer abcdef123456\nnext line')).toBe('Authorization: ***\nnext line');
  });

  it('a name, flag or scheme at the end of a line does not take its value from the next line', () => {
    expect(describeCommand('# set the token:\nterraform plan').text).toBe('Working in the cloud (terraform)');
    expect(describeCommand('# then pass --token\nterraform plan').text).toBe('Working in the cloud (terraform)');
    expect(describeCommand('# auth uses Bearer\nterraform plan').text).toBe('Working in the cloud (terraform)');
    expect(describeCommand('# api_key=\nnpm test').text).toBe('Running tests');
    expect(describeCommand('# login with -u admin:\nnpm test').text).toBe('Running tests');
    // On the same line they still mask.
    expect(describeCommand('terraform plan --token abc123def').detail).toBe('terraform plan --token ***');
    expect(describeCommand('API_TOKEN: abc123def terraform plan').detail).toBe('API_TOKEN: *** terraform plan');
    expect(describeCommand('curl -H "x: Bearer abc123def" https://api.example.com').detail).toBe('curl -H "x: Bearer ***" https://api.example.com');
    expect(maskSecrets('token =\tabc')).toBe('token =\t***');
  });

  it('a quoted value on the next line (JSON/YAML form) is still masked, and masking twice changes nothing', () => {
    const json = '{\n  "password":\n    "fake-pass-123"\n}';
    const yaml = "secret:\n\t'fake-value-456'";
    expect(maskSecrets(json)).toBe('{\n  "password":\n    "***"\n}');
    expect(maskSecrets(yaml)).toBe("secret:\n\t'***'");
    // Line breaks before the separator too (valid JSON), also with CRLF.
    const before = '{"password"\n:\n  "fake-pass-123"}';
    const crlf = '{\r\n  "password"\r\n  :\r\n  "fake-pass-123"\r\n}';
    expect(maskSecrets(before)).toBe('{"password"\n:\n  "***"}');
    expect(maskSecrets(crlf)).toBe('{\r\n  "password"\r\n  :\r\n  "***"\r\n}');
    for (const s of [json, yaml, before, crlf]) expect(maskSecrets(maskSecrets(s))).toBe(maskSecrets(s));
    // Unquoted, a line break before the separator still ends it.
    expect(maskSecrets('# the token\n= npm test')).toBe('# the token\n= npm test');
    expect(describeCommand('# the token\n= npm test').detail).toBe('# the token = npm test');
    // Unquoted, it stays on its own line.
    expect(maskSecrets('# set the token:\nterraform plan')).toBe('# set the token:\nterraform plan');
  });

  it('a header with a non-breaking space before its value is masked', () => {
    expect(maskSecrets('Cookie:\u00a0session=abc')).toBe('Cookie:\u00a0***');
    expect(maskSecrets('Cookie\u00a0:\u00a0session=abc')).toBe('Cookie\u00a0:\u00a0***');
  });

  it('a header followed by a long run of blanks is masked quickly', () => {
    const start = performance.now();
    expect(maskSecrets(`Authorization:${' \t'.repeat(8_000)}***`)).toBe(`Authorization:${' \t'.repeat(8_000)}***`);
    maskSecrets(`Authorization:${' '.repeat(16_000)}`);
    // A name followed by a long run of blanks and line breaks with no quoted value.
    maskSecrets(`"password":${'\n  '.repeat(5_400)}`);
    maskSecrets(`token:${' \n\t'.repeat(5_400)}x`);
    maskSecrets('token:\n '.repeat(2_300));
    // 16 KiB of line breaks between the name and its separator, with and without a quote at the end.
    maskSecrets(`"password"${'\n'.repeat(16_000)}:`);
    maskSecrets(`"password"${'\n'.repeat(16_000)}:"x"`);
    maskSecrets(`"password"${'\r\n'.repeat(8_000)}`);
    describeCommand(`curl -H "Authorization:${' \t'.repeat(8_000)}***"`);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('shell: words and segments', () => {
    expect(shellWords(`a 'b c' "d \\"e\\"" f\\ g ''`)).toEqual(['a', 'b c', 'd "e"', 'f g', '']);
    expect(splitShell('a && b | c; d & e 2>&1 || f "x|y" $(g; h)')).toEqual(['a', 'b', 'c', 'd', 'e 2>&1', 'f "x|y" $(g; h)']);
    expect(shellWords('X=$(date +%s) y `a b` z')).toEqual(['X=$(date +%s)', 'y', '`a b`', 'z']);
  });
});

describe('activities', () => {
  it('TodoWrite ignores items that are not objects and tolerates tasks without status', () => {
    expect(describeTool('TodoWrite', { todos: [null] })).toEqual({ kind: 'plan', icon: '🗒️', text: 'Updating the task list' });
    expect(describeTool('TodoWrite', {
      todos: [null, undefined, 'invalid', 42, false, { content: 'No status' }, { content: 'Done', status: 'completed' }, { content: 'Pending', status: 'pending' }],
    }).detail).toBe('1/3 done');
  });

  it('tools and specials as text', () => {
    expect(describeTool('Agent', { description: 'Review code', subagent_type: 'Explore' })).toMatchObject({ kind: 'delegate', text: 'Delegating: Review code' });
    expect(SPECIAL.rejected('Write').text).toBe('You denied: Write');
    expect(SPECIAL.cleared().kind).toBe('compact');
    expect(describeWaitingFor('worker request')).toBe("approve a worker's request");
    expect(describeWaitingFor(undefined)).toBe('answer in the terminal');
  });
});

describe('shells', () => {
  it('job label: description (masked) or command summary; masked command in the detail', () => {
    expect(describeShellJob('Bash', { command: 'vendor/bin/phpunit', description: 'Run the full suite in groups with phpunit' })).toEqual({
      label: 'Run the full suite in groups with phpunit',
      command: 'vendor/bin/phpunit',
      kind: 'shell',
    });
    expect(describeShellJob('Bash', { command: 'GITHUB_TOKEN=ghp_0123456789abcdefghij npm run build' })).toEqual({
      label: 'Building the project',
      command: 'GITHUB_TOKEN=*** npm run build',
      kind: 'shell',
    });
    expect(describeShellJob('Bash', { command: 'x', description: 'Deploy with --token abc123def456 to production of a very important service' }).label).toBe(
      'Deploy with --token *** to production of a ve…',
    );
    expect(describeShellJob('Monitor', { description: 'errors in deploy.log', command: 'tail -f deploy.log' })).toMatchObject({ label: 'errors in deploy.log', kind: 'monitor' });
    expect(describeShellJob('Monitor', { ws: { url: 'wss://events.example.com/stream' } })).toEqual({
      label: 'Listening to events.example.com',
      command: 'wss://events.example.com/stream',
      kind: 'monitor',
    });
  });

  it('waiting speech bubble and shell end (markers for the world), always within 46 characters with the whole duration', () => {
    expect(SPECIAL.waitingShell('Run the suite')).toMatchObject({ kind: 'wait', icon: '⏳', text: 'Waiting on shell: Run the suite', tool: 'ShellWait' });
    expect(SPECIAL.waitingShell('Build', 3).text).toBe('Waiting on 3 shells: Build');
    expect(SPECIAL.waitingShell(undefined).text).toBe('Waiting on shell');
    const ok = SPECIAL.shellDone('Run the full suite in groups with phpunit', 'ok', 482_000, 'vendor/bin/phpunit');
    expect(ok).toEqual({ kind: 'run', icon: '✅', text: 'Shell finished: Run the full suite… (8min 2s)', detail: 'vendor/bin/phpunit', tool: 'ShellDone' });
    expect(ok.text.length).toBeLessThanOrEqual(46);
    expect(SPECIAL.shellDone('Migration', 'failed')).toEqual({ kind: 'run', icon: '❌', text: 'Shell failed: Migration', tool: 'ShellDone', error: true });
    expect(SPECIAL.shellDone('Migration', 'killed')).toMatchObject({ icon: '🛑', text: 'Shell interrupted: Migration', error: true });
  });
});

describe('AskUserQuestion in the office', () => {
  it('carries the complete questions, with options, to the "Needs you" card', () => {
    const d = describeTool('AskUserQuestion', {
      questions: [
        {
          question: 'Which database to use?',
          header: 'Database',
          multiSelect: false,
          options: [
            { label: 'Postgres', description: 'Relational, already used in the project' },
            { label: 'SQLite' },
          ],
        },
        { question: 'Which tests to run?', multiSelect: true, options: [{ label: 'Unit' }, { label: 'E2E' }] },
      ],
    });
    expect(d).toMatchObject({ kind: 'ask', text: 'Asking you a question', detail: 'Which database to use?' });
    expect(d.questions).toEqual([
      {
        index: 0,
        question: 'Which database to use?',
        header: 'Database',
        options: [
          { index: 0, label: 'Postgres', description: 'Relational, already used in the project' },
          { index: 1, label: 'SQLite' },
        ],
      },
      { index: 1, question: 'Which tests to run?', multiSelect: true, options: [{ index: 0, label: 'Unit' }, { index: 1, label: 'E2E' }] },
    ]);
  });

  it('masks secrets and ignores invalid entries', () => {
    const d = describeTool('AskUserQuestion', {
      questions: [null, { question: '' }, { question: 'Use the key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789?', options: [{ label: '' }, { label: 'Yes' }] }],
    });
    expect(d.questions).toHaveLength(1);
    expect(d.questions![0]!.question).not.toContain('abcdefghijklmnop');
    // The positions are those of the original (the answer through the office comes back by them), with the invalid ones counted.
    expect(d.questions![0]!.index).toBe(2);
    expect(d.questions![0]!.options).toEqual([{ index: 1, label: 'Yes' }]);
  });

  it('without valid questions, does not create the field', () => {
    expect(describeTool('AskUserQuestion', {}).questions).toBeUndefined();
  });
});

describe('scanHead', () => {
  it('drops a final line or field cut through by the limit', () => {
    expect(scanHead('short', 10)).toBe('short');
    expect(scanHead('line one\nline two', 12)).toBe('line one');
    // The limit right after a whole line keeps it.
    expect(scanHead('line one\nline two', 8)).toBe('line one');
    expect(scanHead('one two three', 10)).toBe('one two');
    expect(scanHead('x'.repeat(20), 10)).toBe('');
  });
});

describe('maskedCut', () => {
  const tok = `ghp_${'A'.repeat(36)}`;

  it('short text: masked, then cut to the length given', () => {
    expect(maskedCut(`key ${tok} here`)).toBe('key gh*_*** here');
    expect(maskedCut(`key   ${tok}\n here`, 12)).toBe('key gh*_***…');
    expect(maskedCut('plain')).toBe('plain');
  });

  it('without a length keeps the line breaks', () => {
    expect(maskedCut(`# setup\nexport GITHUB_TOKEN=${tok}\nnpm test`)).toBe('# setup\nexport GITHUB_TOKEN=***\nnpm test');
  });

  it('over the ceiling, cuts at the last space before it', () => {
    const out = maskedCut(`${'x'.repeat(16_000)} ${tok}${'y'.repeat(1000)}`);
    expect(out).toBe('x'.repeat(16_000));
  });

  it('over the ceiling, cuts at a line break when it is the only whitespace', () => {
    const out = maskedCut(`${'x'.repeat(16_000)}\n${tok}${'y'.repeat(1000)}`);
    expect(out).toBe('x'.repeat(16_000));
    expect(out).not.toContain('ghp_');
  });

  it('over the ceiling with no whitespace before it, shows *** (the run may be a secret cut short)', () => {
    expect(maskedCut('x'.repeat(17_000))).toBe('***');
    expect(maskedCut('x'.repeat(17_000), 30)).toBe('***');
    // A URL whose password runs past the ceiling: cut there, it has lost its @ and would not be masked.
    const url = `https://user:${'p'.repeat(17_000)}@host`;
    expect(maskedCut(url)).toBe('***');
    expect(maskedCut(`see ${url}`)).toBe('see');
  });

  it('masking an already masked text changes nothing', () => {
    const once = maskedCut(`“token=abc” (GITHUB_TOKEN=${tok}) --password hunter2`);
    expect(maskedCut(once)).toBe(once);
  });
});
