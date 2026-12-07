# Roadmap

## Done

- **GitHub Copilot CLI in the office** (2026-11-15, [PR #6](https://github.com/HoneyBearTech/habblaud/pull/6)): a read-only Copilot source, a COPILOT tag and account chip, Docker mounts, and texts in four languages.
- **Copilot AI-credit usage** (2026-11-15, [PR #11](https://github.com/HoneyBearTech/habblaud/pull/11)): AI credits used this month and today, counted from the session files, with a bar against `HABBLAUD_COPILOT_CREDIT_LIMIT`.
- **Copilot AI-credit scale confirmed** (2026-11-15): 1 unit (`totalNanoAiu` / 1e9) is 1 AI credit. GitHub's billing page showed 254 credits for the CLI, and the count from the session files was 253.7.

- **Antigravity CLI in the office** (2026-12-02, [PR #17](https://github.com/HoneyBearTech/habblaud/pull/17)): a read-only Antigravity source that reads copies of `conversations/<id>.db`, an ANTIGRAVITY tag and hexagon account chip, live activity, and one-shot runs started by another session's shell command shown as that session's coworker. Left out of World; Docker mounts only `conversations/`, read-only.

- **Antigravity usage bars** (2026-12-03, [PR #19](https://github.com/HoneyBearTech/habblaud/pull/19)): an opt-in host helper (`npm run antigravity-usage:install`, a launchd job on macOS or a systemd timer on Linux) saves only the numbers from `agy usage --json` to the usage folder every 5 minutes. The Antigravity card shows 5h and Week bars for the model group closest to each limit, both groups on hover, and greys out numbers older than 30 minutes. No new Docker mount.

- **First release of this fork, 0.1.0** (2026-12-07, [PR #24](https://github.com/HoneyBearTech/habblaud/pull/24)): the new-version check, the project's links and the plugins point at HoneyBearTech/habblaud instead of the original project; version 0.1.0; release notes are never taken from the original project's history; the update pop-up remembers the repository as well as the number. Published as `v0.1.0` with `npm run release` after merge.

- **Local request security fixes** (2026-12-07, [PR #25](https://github.com/HoneyBearTech/habblaud/pull/25)): requests that change the office must come from Habblaud's own page (same name and port) or a name in `HABBLAUD_ALLOWED_HOSTS`, other local ports only in development mode; Host ports must be 1-65535; a damaged signed-out list for remote access fails closed, with its cut-off saved. Adapted from the original project's `c7eb086`, `d4c6c12` and `ca64437`, with extra checks from review.

- **Cache fixes** (2026-12-07, [PR #26](https://github.com/HoneyBearTech/habblaud/pull/26)): the delivery file cache counts a replaced file once, so its total matches what it holds; a full drawing cache drops its oldest quarter instead of everything. From the original project's `8a8ed0d` and `ebd37ae`.

- **Remote login brake per address** (2026-12-07, [PR #27](https://github.com/HoneyBearTech/habblaud/pull/27)): wrong passwords on the phone login are counted per sending address (IPv6 per /64), with an overall ceiling and at most 4 checks at once, so a stranger can't keep the owner locked out; new Node-only setting `HABBLAUD_REMOTE_TRUST_PROXY` for a reverse proxy. From the original project's `4dac45a`.

- **Secrets hidden before text is shortened** (2026-12-07, [PR #28](https://github.com/HoneyBearTech/habblaud/pull/28)): one helper (`maskedCut`) hides secrets in at most 16 KiB and only then shortens, used for every agent tool's displayed text; task, session and sub-agent titles, roles and branch names are now hidden too. From the original project's `1e070c6`, `cf4f16e`, `973a3b7` and the Codex reader commits.

- **Secret key between Habblaud and the Codex hook** (2026-12-07, [PR #29](https://github.com/HoneyBearTech/habblaud/pull/29)): a 32-byte key in `~/.habblaud/codex-hook.key`, readable only by your account (in one Linux Docker setup, also your private group); the Codex hook and Habblaud sign every call and answer with it, so a program holding Habblaud's port can't approve Codex commands and, in Docker, nobody on the network can post Codex events or approval requests. `docker:up` lends only the key file to the container, read-only. From the original project's `4e482e4`, `438f4c8`, `1b12ce9`, `2842cdc`, `2d58137` and `fc38249`, with stricter checks from review.

- **Release 0.1.1** (2026-12-07, [PR #30](https://github.com/HoneyBearTech/habblaud/pull/30)): the five fixes above (#25 to #29) published as `v0.1.1`; version 0.1.1 in the app, lockfile, plugin catalogue and plugins. Published with `npm run release` after merge.

## Open

- **Changes worth bringing over from the original project** (review of 2026-12-07; one PR each, in this order):
  1. ~~Local request checks~~: done 2026-12-07 in [PR #25](https://github.com/HoneyBearTech/habblaud/pull/25).
  2. ~~Cache fixes~~: done 2026-12-07 in [PR #26](https://github.com/HoneyBearTech/habblaud/pull/26).
  3. ~~Remote login brake per client address~~: done 2026-12-07 in [PR #27](https://github.com/HoneyBearTech/habblaud/pull/27).
  4. ~~Mask secrets before cutting text~~: done 2026-12-07 in [PR #28](https://github.com/HoneyBearTech/habblaud/pull/28) (follow-ups under Open).
  5. ~~Hook proof key~~: done 2026-12-07 in [PR #29](https://github.com/HoneyBearTech/habblaud/pull/29) (follow-ups under Open).
  - Maybe later: web push, plain-language permission cards, replying from the office, Windows and WSL support, the service installer, drawing performance work.
  - Skip: the original project's new agent sources (they clash with this fork's own) and its Windows CI leg (workflows aren't changed by jobs).
  - Almost every change needs adapting by hand: this fork translated the texts and comments to English, so 212 files differ on both sides.
- **Release follow-ups:**
  - When this fork reaches a number the original project also used (0.2.0 to 1.0.3), its new link ref at the bottom of `CHANGELOG.md` must replace the original's.
  - `npm run release` pushes the tag before creating the release; if creating it fails, finish by hand with `gh release create <tag> --verify-tag --title "Habblaud <tag>" --notes-file <that version's notes>` (from `npm run release -- --dry-run`).
  - Not yet known whether the Habblaud World server accepts version 0.1.0.
- **Local request checks, left open:**
  - A malformed entry in the signed-out list stops loading, so valid entries listed after it are dropped when the file is rewritten. The cut-off covers them unless the clock was also moved backwards. Fix: keep reading the valid entries before saving.
  - When the Host header has no port, the Origin check assumes the Origin scheme's default port. This keeps reverse proxies that end TLS working (including ones reached by IP), but a page on the same name at port 443 passes for a server on port 80.
- **Flaky test:** `server/sources/tail.test.ts` "detects a replaced file (rotation) even when larger" fails often, on `main` too.

- **Antigravity follow-ups:**
  - Usage helper on Linux: the systemd timer and `agy` finding its sign-in from a background job are covered by tests but not yet tried on a real Linux host.
  - Usage file in Docker: the file is owner-only (600), like the other usage files, so the container reads it only when the host user's id matches the container's. Same limit as the existing usage bars.
  - Usage card: the short group tag shows only the first word of a group's name; the full name is in the hover.
  - Usage log: `~/.habblaud/logs/antigravity-usage.log` grows by one line per failed run and is never trimmed.
  - Terminal view, conversation playback and deliveries: they need a reader for Antigravity's binary format instead of text lines.
  - Nesting under Codex and Copilot sessions: those sources don't track their shell commands yet. The same matching could then link Copilot and Codex runs to their parent too.
  - Token counts: step records carry numbers that may be usage, but what they count isn't confirmed.
  - `docker:up --help` doesn't list `HABBLAUD_ANTIGRAVITY` and `HABBLAUD_ANTIGRAVITY_DIRS` yet (the README and `server/README.md` do).
  - A nested run that already finished before a restart may come back as a separate character for up to 30 minutes (coworker links are kept in memory only).
  - Not yet tried in a real Docker run; the mount plan is covered by tests.
- **Copilot mount and reader containment:** the Copilot Docker mount accepts a `session-state` link that resolves to the Copilot folder itself, and the Copilot reader only checks that files stay inside the Copilot folder, not inside `session-state/`. Antigravity got the stricter checks; Copilot should get them too.

- **Copilot in Habblaud World:** Copilot agents and their tokens are left out of World until the world server accepts a `copilot` tool value in its schema.
- **Copilot live status through hooks** (`~/.copilot/hooks/*.json`): optional. The events file is already read every second.
- **Copilot AI credits, still to confirm:**
  - Check whether credits reset on the 1st (UTC) or on the billing date.
  - Check what a resumed session's running total does. Restart and continue are both handled, but neither has been seen in real data yet.
- **Copilot credits from other places:** editor and website use isn't in the CLI session files, so the count covers this computer's CLI sessions only.
- **Copilot subagents** as separate characters: their events live inside the main session's file, and the layout isn't confirmed yet.
- **Docker single-file mount:** check whether Copilot replaces `open-sessions-state.json` (new inode) or rewrites it in place. If it replaces it, the container's copy goes stale. The source already treats the file as a hint.
- **Hook key follow-ups** (from PR #29):
  - Decide whether the other local helpers (the permission hook of the first agent tool, the messages plugin and the host helper) should get the same kind of key. The original project doesn't protect them either.
  - First real Docker run after merging: check that Codex events and office approvals arrive, and what `docker:up` prints.
  - Native Linux with a user id other than 1000: group read is given only when every account source is the local files, so most current distributions (which also list `systemd`) keep the key private and Codex in Docker gets no events there. Running Habblaud outside Docker, or as user id 1000, avoids it.
  - Compose reading `COMPOSE_FILE` from the `.env` file (not only the shell) isn't followed by `docker:up`'s file list yet.
  - On a filesystem without hard links, a second Habblaud starting in the same instant may still see a half-written key and warn until restart.
- **Secret masking follow-ups** (from PR #28's review; small, for a later job):
  - The hook scripts cut a very long argument at 8000 characters before the server can hide anything; cutting at a blank there broke card matching, so it was left as it was.
  - A GitHub release link right at the 200,000-character scan limit is skipped rather than half-read.
  - The listened-to host is checked outside the 16 KiB ceiling.
  - A few rarer secret forms aren't recognised yet (as before this change).
  - Not hidden today, and not in the original project either: error texts from sending messages (`server/messages/`) and final answers in deliveries. Needs a decision.
