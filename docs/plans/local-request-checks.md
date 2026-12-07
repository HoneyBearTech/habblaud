# Plan: local-request-checks

## What Sean asked for

"Start the local request security fixes job": the first item in the roadmap's list of changes worth bringing over
from the original project (upstream commits `c7eb086`, `d4c6c12` and `ca64437`).

## What we found

- **Another local page can change the office.** Habblaud refuses requests that change something (messages, new
  agents, permission answers) unless they come from its own page. But `originAllowed` in `server/http/guard.ts`
  also accepts any page on `localhost` or `127.0.0.1`, whatever its port. So a page served on another port of the
  same computer (a dev server, a local tool, a page opened by a malicious package) can post to Habblaud on port 4747.
  Upstream fixed this in `c7eb086`: only the page's own address and port, or a name in `HABBLAUD_ALLOWED_HOSTS`,
  passes; other local ports pass only in development mode.
- **Port numbers aren't range-checked.** `hostnameOf` in the same file accepts any 1-5 digit port, including 0 and
  numbers above 65535. Upstream `d4c6c12` refuses them. Minor hardening.
- **Signed-out remote sessions can come back.** With remote access on, "Sign out" adds the session to a saved list,
  so a copied cookie stops working. If that file can't be read at start-up (damaged, wrong permissions),
  `loadRevoked` in `server/http/remote.ts` silently treats it as empty, so every signed-out session works again.
  Upstream `ca64437` makes it fail closed: sessions signed in before that start-up must sign in again, with a
  warning in the log. A missing file still means "nobody signed out yet".
- All three are small, but none applies cleanly: this fork's texts, comments and tests are in English, upstream's
  in Portuguese.

## What we'll change

1. **Requests that change the office must come from Habblaud's own page** (`server/http/guard.ts`,
   `server/index.ts`). A browser request is accepted only when it comes from the same address and port as the
   server it's sent to, or from a name in `HABBLAUD_ALLOWED_HOSTS`. A page on another port of this computer is
   accepted only in development mode (`npm run dev`, `config.dev`). Requests with no browser origin (curl, scripts,
   hooks, plugins) are unchanged. The code comments in `guard.ts` and the rule in `server/README.md` are updated
   to match.
   *Check:* tests in `server/http/http.test.ts`: a page on `localhost:8080` posting to `localhost:4747` is refused
   (403); the same passes in dev mode; same origin and allowed names still pass. The existing test that expects
   `localhost:5173` to pass without dev mode is changed to expect a refusal.
2. **Port range in the Host header** (`server/http/guard.ts`): ports 0 and above 65535 make the Host invalid.
   *Check:* tests for `:0`, `:65536` and `:99999` refused, `:1` and `:65535` accepted, for names and IPv6.
3. **A damaged signed-out list fails closed** (`server/http/remote.ts`). Sign-in cookies record only when they
   expire (30 days after sign-in), so "signed in before this start-up" means an expiry earlier than start-up time
   plus 30 days.
   - If the file exists but can't be read, or isn't a list of signed-out sessions (for example `[]`, a number or
     broken JSON), sessions signed in before this start-up stop working and a warning is logged. New sign-ins work,
     including one in the same millisecond as start-up.
   - That cut-off is saved in the same file (one extra field), so a later sign-out that rewrites the file, or the
     next restart, doesn't forget it. It's dropped once 30 days have passed, when every older session has expired
     anyway.
   - A failed save is logged too. Warnings use the server's normal log (`server/log.ts`).
   *Check:* tests in `server/http/remote.test.ts` with a fixed clock: a damaged file (broken JSON, `[]`, a number)
   makes an earlier session invalid and a new one valid; the cut-off survives a sign-out and a second restart; a
   missing file changes nothing; both warnings are logged.
4. **Texts and notes.** The two new log warnings go through `tr()` with Portuguese, Spanish and French
   translations (`npm run i18n:check`). One entry under "Unreleased" in `CHANGELOG.md`, in the style the changelog
   already uses for security fixes.
   *Check:* `npm run typecheck`, `npm test`, `npm run build`, `npm run i18n:check`.

## Who's on it

Engineer, QA, security review (two, since this is about who may send requests), independent audit, plain-English
read of the final report.

## Risks

- **Something that relied on the loose rule stops working.** A page on a different local port that posts to
  Habblaud, outside development mode, now gets "Origin not allowed". The browser page, Docker, the terminal, remote
  access, hooks and plugins, the separate Vite dev server (`npm run dev:client`, same address in the browser) and
  reverse proxies on their own name are unaffected. Don't fix a blocked local tool by adding `localhost` or
  `127.0.0.1` to `HABBLAUD_ALLOWED_HOSTS`: names there ignore the port, so that would undo this fix. A tool should
  call the server without a browser, or a proxy should use its own name.
- **Development mode loosens the remote listener too:** both listeners share one guard, so with `--dev` the remote
  listener also accepts other local ports. Development mode isn't for normal use, so this is accepted.
- **Remote sign-in:** after a start-up with a damaged signed-out list, everyone signed in remotely must sign in
  again. That's the safe direction, and the log says why. If the computer's clock is moved backwards across a
  restart, older sessions might not be cut off; this is a limit of cookies that record only their expiry.

## Out of scope

- The other upstream items (cache fixes, the remote-login brake, secret masking, the hook key): later jobs.
- No release in this job; it goes out with the next version.
