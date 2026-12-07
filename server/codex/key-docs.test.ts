// The hook key's notes in the docs: each of the four READMEs lists the key in "What Docker mounts and why", says what
// the key does NOT protect against (a program running as your own user can read it) and tells people with more than
// one copy of Habblaud how to check which hook Codex runs; server/README.md does the same and lists the setting.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');

/** Per README: the words that say "your own user can read it". */
const OWN_USER: Record<string, RegExp> = {
  'README.md': /can't read the key: any program running as your own\s+user can read it/,
  'README.pt-BR.md': /não conseguem ler a chave: qualquer programa rodando com o seu\s+próprio usuário consegue lê-la/,
  'README.es.md': /no pueden leer la clave: cualquier programa que se ejecute con tu propio usuario puede leerla/,
  'README.fr.md': /ne peuvent\s+pas lire la clé : tout programme qui tourne sous votre propre utilisateur peut la lire/,
};

describe('the hook key in the docs', () => {
  it.each(Object.keys(OWN_USER))('%s: the Docker mount row, the limit, and how to check which hook Codex runs', (file) => {
    const doc = read(file);
    expect(doc).toMatch(/^\| `~\/\.habblaud\/codex-hook\.key` \| `\/keys\/codex-hook\.key`/m);
    expect(doc).toMatch(OWN_USER[file]);
    expect(doc).toContain('`npm run codex:status`');
    expect(doc).toContain('`hooks.json`');
    // Group read only with local-files accounts; otherwise what to do (uid 1000 or outside Docker).
    expect(doc).toMatch(/`files`\/`compat`[^|]*uid 1000[^|]*\|$/m);
  });

  it('server/README.md: the limit, the multi-copy check, ACLs and HABBLAUD_CODEX_HOOK_KEY', () => {
    const doc = read('server/README.md');
    expect(doc).toContain("*that can't read the key*");
    expect(doc).toMatch(/own\s+user can read it/);
    expect(doc).toContain('`npm run codex:status`');
    expect(doc).toMatch(/^\| `HABBLAUD_CODEX_HOOK_KEY` \|/m);
    // ACLs are the user's own choice: Habblaud checks mode, owner and file type, not ACLs.
    expect(doc).toMatch(/Access-control lists \(ACLs\)\s+you put on `~\/\.habblaud`[^.]*are honoured as your choice/);
    expect(doc).toMatch(/not ACLs, so don't add read entries for other users there/);
    expect(doc).toMatch(/only\s+when your accounts live in the local files alone/);
    expect(doc).toMatch(/Codex hook events don't reach Habblaud in Docker/);
    expect(doc).toMatch(/run `docker:up` as a user with uid 1000[^.]*, or run Habblaud outside Docker \(`npm start`\)/);
  });
});
