# Roadmap

## Done

- **GitHub Copilot CLI in the office** (2026-11-15, [PR #6](https://github.com/HoneyBearTech/habblaud/pull/6)): a read-only Copilot source, a COPILOT tag and account chip, Docker mounts, and texts in four languages.
- **Copilot AI-credit usage** (2026-11-15, [PR #11](https://github.com/HoneyBearTech/habblaud/pull/11)): AI credits used this month and today, counted from the session files, with a bar against `HABBLAUD_COPILOT_CREDIT_LIMIT`.
- **Copilot AI-credit scale confirmed** (2026-11-15): 1 unit (`totalNanoAiu` / 1e9) is 1 AI credit. GitHub's billing page showed 254 credits for the CLI, and the count from the session files was 253.7.

- **Antigravity CLI in the office** (2026-12-02, [PR #17](https://github.com/HoneyBearTech/habblaud/pull/17)): a read-only Antigravity source that reads copies of `conversations/<id>.db`, an ANTIGRAVITY tag and hexagon account chip, live activity, and one-shot runs started by another session's shell command shown as that session's coworker. Left out of World; Docker mounts only `conversations/`, read-only.

- **Antigravity usage bars** (2026-12-03, [PR #19](https://github.com/HoneyBearTech/habblaud/pull/19)): an opt-in host helper (`npm run antigravity-usage:install`, a launchd job on macOS or a systemd timer on Linux) saves only the numbers from `agy usage --json` to the usage folder every 5 minutes. The Antigravity card shows 5h and Week bars for the model group closest to each limit, both groups on hover, and greys out numbers older than 30 minutes. No new Docker mount.

## Open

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
