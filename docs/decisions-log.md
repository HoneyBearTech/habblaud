# Decisions log

## 2026-12-02: Antigravity CLI source ([PR #17](https://github.com/HoneyBearTech/habblaud/pull/17))

**Read copies, never the files in place.** Antigravity's conversation databases use SQLite's write-ahead log. Opening one in place, even read-only, created `-wal` and `-shm` side files next to it (seen while checking the format). The reader copies the `.db` and its `-wal` into a private 0700 temp folder, reads the copy and deletes it. Files over 48 MB are skipped (Docker's `/tmp` is a 64 MB tmpfs), only the first prompt and the latest 400 steps are read, and a failed read is not retried until the files change. Rejected: the summaries database and `last_conversations.json` (each conversation already holds its working folder, and single-file Docker mounts miss later `-wal` files); the `sqlite3` CLI (not in the Docker image).

**Only `conversations/` is opened.** Both `conversations/` and each file must resolve strictly inside the Antigravity folder, and each file must keep its exact `<uuid>.db` / `.db-wal` name. The Docker mount uses the same strict rule. Sign-in, settings, logs and the rest of the folder are never opened or mounted.

**`node:sqlite`, loaded at runtime.** It keeps the server free of runtime dependencies. It is loaded only when an Antigravity folder exists (no warning for others), and on Node 22.12, where it needs a flag, the reader turns itself off with one log line.

**Nested runs come from the parent's shell commands.** A conversation becomes a coworker when a session of the default tool (or one of its subagents) is running a shell command, the conversation started no earlier than 5 s before it, and its folder is the session's own folder or appears in the command text. The link is keyed on the stable tool_use id (not the published job id, which changes when a command goes to the background) and on account and session (not the publishing agent, which changes when a subagent hands a background shell to its main). A new conversation waits 3 s for a parent; a running one shown on its own is moved under a parent that appears later (after a restart) without a leave notice. A command that runs `agy` with no readable conversation gets a placeholder coworker. Rejected: matching by process tree (doesn't work in Docker or on Windows), and by folder and time alone (two runs in one folder would be mislabelled).

**Not in this job.** Terminal view, playback and deliveries for Antigravity (no text transcript); nesting under Codex and Copilot sessions (they don't track shell commands); a usage bar (no quota data); tokens (unconfirmed fields); World (the world server accepts only two tools). All are on the roadmap.

**Review findings.** All were fixed except these:
- *Rejected:* the plan check's "per-session subagent count sent to World" is not a field that exists, so the plan claim was removed instead.
- *Deferred:* Copilot's Docker mount and reader have the same weaker containment rule that was fixed here for Antigravity. That is out of this job's scope and is on the roadmap.

## 2026-11-20: Renovate merges its own pull requests

Job `renovate-automerge` (#13).

**Decision.** Renovate merges its pull requests itself once every check passes,
majors included; new versions wait 3 days, security fixes and image rebuilds
don't, on the model homelab-atlas already uses. Kept manual: Node.js and
`@types/node` majors stay manual; the stale `dependabot.yml` is gone.
`platformAutomerge` is false: no branch rules or required checks.

**Why.** The owner asked for every repo with Renovate to merge its updates
automatically (2026-11-20) and chose this model, majors included, over keeping
majors manual.

**Not done.** Repository settings and branch rules (owner only) and workflows
are unchanged. A group merges automatically only when every update in it may, so
each manual exception gets its own pull request.

**Review findings.** Fixed: stale docs that still promised a manual review or
named Dependabot, and (where it applied) exceptions that sat inside the update
group. None declined.

## 2026-11-15: GitHub Copilot CLI source ([PR #6](https://github.com/HoneyBearTech/habblaud/pull/6))

**Copy and adapt the Codex reader instead of generalising it.** This keeps the working Codex code and its tests untouched. Rejected: a shared base for both readers, which means a larger, riskier diff for no visible gain.

**The events file decides presence. `open-sessions-state.json` is only a hint.** The file still lists sessions after `session.shutdown`, and in Docker a single-file mount can go stale. Rules:
- A session is shown while it has no shutdown event and is either listed as open or was written in the last 30 minutes.
- A waiting state with no write for one hour drops to idle.
- A working state with no write for 30 minutes drops to idle.
- `refreshedAt` counts as activity only when it is newer than the file.

**When a reply is finished.** `assistant.turn_start` / `turn_end` wrap every model call. A reply is done only when an `assistant.message` has no tool requests, no tool call is still open, and `turn_end` follows.

**Copilot is left out of Habblaud World, agents and tokens both.** The world server's schema only accepts the two existing tool values. Reporting Copilot under one of them would be untrue, so it is left out until the server accepts `copilot`. Rejected: changing the World schema or protocol in this repo alone, because the world server would reject the packets.

**No usage bar, hooks, messaging or approvals for Copilot.** Copilot writes no quota data to its files. Live hooks would need an installer. The office has no channel to send messages or approve prompts for Copilot. Token counts come from `session.usage_record`.

**A small built-in `workspace.yaml` reader** for top-level `key: value` lines, because the server has no runtime dependencies. Indented lines are ignored, and quoted values keep ` #`.

**Docker mounts only `session-state/` and `open-sessions-state.json`**, read-only and never creating host paths. A mount source that a symlink takes outside the Copilot home is skipped.

**Test fix outside the feature:** `server/world/uplink.test.ts` "changed theme sends again" failed every year from 1 Nov to 26 Dec, because the automatic theme was already the one the test set. The test now starts from a fixed theme. Nothing else in `server/world/` changed.

**Review findings rejected:**
- *Tokens may always be 0 because `session.usage_record` is missing.* Current Copilot versions do write `session.usage_record` with `data.usage.inputTokens` and `outputTokens`. The two sessions the reviewer had locally were from an old and an aborted run.
- *The replay buffer can grow while background reads queue up.* It is capped at 8 MB of text per session and drains on its own.
- *Time-of-check/time-of-use gap between the realpath check and the open.* This needs a local attacker racing file swaps inside the user's own Copilot home. That is acceptable for a read-only local viewer.
- *Filesystem error messages in the log can contain session file paths.* This matches the Codex reader. No session content reaches the logs.

## 2026-11-15: Copilot AI-credit usage ([PR #11](https://github.com/HoneyBearTech/habblaud/pull/11))

**Count AI credits, not premium requests.** Copilot Pro bills in AI credits: 1,500 a month, $0.01 each, charged by model and tokens. The per-prompt premium-request count (`cost` with `initiator: "user"`) comes to 1 per session, so it can't show use against that allowance. The first version of the plan counted premium requests. It was revised before any code landed.

**Source of the number.** Each session's running `totalNanoAiu` on `session.usage_checkpoint` and `session.shutdown` is followed, and every rise counts at that event's time. The running total is divided by 1e9 and taken as AI credits. That 1 unit = 1 credit was confirmed on 2026-11-15 against GitHub's billing page: 254 credits for the CLI there, 253.7 from the session files. Editor (VS Code) use shows on the billing page but never in these files.
- A checkpoint and its shutdown with the same total count once.
- A drop that follows a new `session.start` or `session.resume` is a new counter and counts in full. Any other drop only resets the baseline.
- Neither kind of drop has been seen in real data yet.

**The allowance is a setting.** Copilot's files have no allowance, reset date or remaining figure, so the allowance comes from `HABBLAUD_COPILOT_CREDIT_LIMIT` or `creditLimit` per account. It takes plain decimal numbers only. An invalid per-account value falls back to the env value. Credits are taken to reset on the 1st, UTC, and "today" is the UTC day, shown as such on the card.

**States.**
- While the files are first read, the card says "counting" instead of claiming zero.
- With an allowance, the card always shows the bar, even at 0.
- With no allowance and no credits this month, Copilot usage stays off.

**One read budget per poll** (16 MiB, shared by every account), so a large first pass can't block the server.

**Review findings rejected:**
- *Memory can grow with the number of session folders, up to the 8 MiB partial-line cap each.* This needs someone writing hostile files into the user's own Copilot home. Normal session files end every line.
- *Credits refresh only every 10 s (the rescan).* That is fine for a monthly allowance.
