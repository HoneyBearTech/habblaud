# Decisions log

## 2026-12-28: Antigravity limits with no reset time ([PR #46](https://github.com/HoneyBearTech/habblaud/pull/46))

**Missing is accepted, malformed is not.** A limit that hasn't been used used to come with a 1970 reset time; now it comes with no `reset_time`, and the helper refused the whole reading. Such a limit is kept without the key. A `reset_time` that is there but isn't a valid date (`null` included) still refuses the reading. The server already handled a missing one, and still handles 1970.

**Left alone (owner's choice).** The helper's failure messages and exit codes.

## 2026-12-07: Release 0.1.1 ([PR #30](https://github.com/HoneyBearTech/habblaud/pull/30))

**Patch number.** Everything since 0.1.0 is security fixes and bug fixes (#25 to #29), so the last number goes up. The original project never used 0.1.1, so no old changelog link clashes.

**Notes kept as written.** The release notes are the Unreleased entries, unchanged. Two sentences mention limits that remain (one sign-in brake per Docker setup; hiding looks at the first 16 KiB of a text); kept because they help people running Habblaud.

**Rejected.** Removing the agent tool names from the notes and the plan: Habblaud's docs, changelog and release notes may name the tools it shows (the owner's decision). **Noted:** if the release script fails after pushing the tag, the manual finish passes the 0.1.1 notes with `--notes-file`.

## 2026-12-07: Secret key between Habblaud and the Codex hook ([PR #29](https://github.com/HoneyBearTech/habblaud/pull/29))

**Following the original project, adapted.** Its key, one-time numbers and signed answers were ported by hand (the fork's files differ). Stricter than upstream: in Docker every call needs the proof, even one from inside the container; the key is loaded or created only when Codex is on; an owned key whose mode was wrong is repaired before reading.

**Only the Codex hook.** The other local helpers have the same gap and the original project doesn't protect them; the owner decides later (roadmap).

**From review, three rounds (the third approved by the owner):** the key file is trusted only if it is a regular 32-byte file owned by you with the expected mode; a new key is published atomically (with a fallback where hard links aren't supported) and a temporary file never stays behind; the hook opens the key without blocking, checks it before and after opening, and refuses redirects; whether a wait needs the proof comes from the request's own record, not a separate list that could forget it; `docker:up` decides group read from the file's real group and only when local account files prove it private, and takes the Codex switch from Compose's own resolved configuration, leaving Codex out when it can't tell.

**Rejected.** The hook refusing a group-readable (0640) key: only `docker:up` sets that mode, after proving the group private, and refusing it would break that setup. Checking access-control lists: ones you add to `~/.habblaud` are your choice (documented). Signing the whole answer instead of its one-time number: the original project doesn't, and a fake server on the port never sees the real server's answers.

## 2026-12-07: Secrets hidden before text is shortened ([PR #28](https://github.com/HoneyBearTech/habblaud/pull/28))

**One helper.** From the original project: `maskedCut` hides secrets in at most 16 KiB (cut at the last blank) and only then shortens. Beyond upstream: when there is no blank before the ceiling the whole run shows as `***` (it may be a cut-off secret); the fork's third and fourth agent readers, sub-agent roles, branch names, office session names and permission rules use it too.

**Patterns changed.** Masking 16 KiB instead of a few hundred characters exposed slow (quadratic) patterns, so six were rewritten. They now skip a value already shown as `***` (so masking twice keeps a closing quote or bracket) and an unquoted value doesn't come from the next line (a comment ending in `token:` no longer hides the next command); a quoted value may still be on the next line (JSON or YAML style). Checked against main's patterns on about 1,000 inputs, and on 720 quoted-value cases after the last fix: nothing main hid is shown, apart from the rejected case below.

**Extra round (owner's choice).** The line-aware change first stopped hiding a quoted value on the line after its name; the owner chose to fix that before anything was published.

**Reverted.** Cutting the hook scripts' long arguments at a blank broke matching approval cards to the terminal and could drop a whole argument, so the hooks are unchanged from main.

**Rejected.** A password that literally starts with `***` followed only by closing brackets (too unlikely; needed so masking twice keeps closing marks). Naming the agent tools in the changelog and plan (allowed for this product).

## 2026-12-07: Remote login brake per address ([PR #27](https://github.com/HoneyBearTech/habblaud/pull/27))

**Per-address brake.** From the original project's `4dac45a`, with its numbers: wrong passwords counted per sending address (IPv6 per /64, written one way so spellings match), an overall ceiling of 60 per 5 minutes, 4 checks at once and one per address, 1024 remembered addresses. Before, one shared brake let anyone keep the owner locked out. Accepted trade-off: guesses from about 60 addresses can still pause everyone's sign-in for up to 5 minutes. Added beyond upstream: a correct password only takes its try off the overall count if it was counted in the current window.

**Trusted proxy.** `HABBLAUD_REMOTE_TRUST_PROXY` lets a reverse proxy pass the visitor's address and HTTPS. Beyond upstream: ignored in Docker (every visitor arrives from Docker's gateway, so trusting it trusts everyone); a proxy can add `Secure` to the cookie but never remove it; zones are accepted only on IPv6 and only as an interface name; zoned and link-local addresses (fe80::/10, 169.254.x.x) can't be trusted proxies, since the same link-local address can repeat on different networks. The READMEs say what the proxy must do with the headers.

**Review findings.** Fixed: the Docker setting test and Docker handling, one check per address, reading the sender before the body, `Secure` never dropped, warnings while remote access is on (plan review); zone and link-local handling over two rounds, proxy header duties in the docs (audit); a Portuguese wording slip (QA). Rejected: pruning idle addresses during normal use (memory is capped at 1024 small entries, and a full list drops the oldest idle ones first). Noted, not changed: other IPv4-inside-IPv6 forms (`::1.2.3.4`, `64:ff9b::/96`) count as separate addresses, which only gives an attacker a few more, still under the overall ceiling.

## 2026-12-07: Cache fixes ([PR #26](https://github.com/HoneyBearTech/habblaud/pull/26))

**Delivery cache.** From the original project's `8a8ed0d`: storing a file that's already cached first removes the old copy and its size, so the total always equals what's stored. In this fork a cache hit never added to the total (upstream's other trigger), so only overlapping reads through the computer's helper could double-count. A replacement too large to cache leaves the old copy and total as they were. An optional limit and a read-only total were added so tests don't need 80 MB.

**Drawing caches.** From `ebd37ae`: a full cache drops the oldest quarter (by insertion order, at least one) before adding, instead of clearing everything, which caused a redraw-everything stutter. Reads don't refresh an item, as upstream, to keep each frame's lookups cheap. Rejected: least-recently-used order (an extra delete and insert on every hit, every frame). Upstream's `efcc278` only reworded a changelog line for a feature this fork doesn't have, so it was left out.

**Review findings.** Fixed: the plan's test approach and the meaning of "oldest" (plan review); a test that wouldn't catch rounding the quarter down (audit). Noted: a full drawing cache now stays between three quarters full and full, so a long session may hold a little more memory on average, within the same limits.

## 2026-12-07: Local request security fixes ([PR #25](https://github.com/HoneyBearTech/habblaud/pull/25))

**Same page only for requests that change the office.** The original project's fix (`c7eb086`) refuses state-changing requests from another port of the same computer. Adapted here, the same-origin test compares the lowercased name exactly (a trailing dot is a different name) and the effective port. Other local ports pass only in development mode, which the remote listener shares because both use one guard. Rejected: adding `localhost` to `HABBLAUD_ALLOWED_HOSTS` as the fix for a blocked tool (names there ignore the port, so it would undo the fix).

**The scheme isn't compared, and a Host without a port takes the Origin's default port.** Behind a reverse proxy that ends TLS, the browser's Origin is https while the request reaches Habblaud as plain http, and some proxies forward a bare IP as Host. Comparing schemes, or taking the missing port from the listener, would break those setups, which worked before. The cost: a page on the same name at port 443 passes for a server on port 80. Accepted, since every local port passed before this change.

**A damaged signed-out list fails closed, and remembers it.** Cookies record only their expiry, so "signed in before start-up" means an expiry before start-up plus 30 days. Any damage (unreadable, bad JSON, not an object, a malformed entry, a cut-off that isn't a whole positive number or is in the future) sets the cut-off to now, logs a translated warning without quoting the file (it holds token parts), and saves the cut-off in the same file under `notBefore`, so a later sign-out or restart doesn't forget it. It is dropped after 30 days. A future cut-off keeps the well-formed sign-outs.

**Review findings.**
- Fixed: missing `notBefore` persistence, non-object JSON and the docs (plan review); the README privacy wording; malformed entries, impossible and future cut-offs, default ports from proxies, untranslated reasons, a future cut-off dropping sign-outs, fractional and negative times, trailing dots (audit, two rounds).
- *Declined:* deriving a missing Host port from the listener (would break TLS-ending proxies reached by IP); one changelog bullet instead of two (two fixes read more clearly as two bullets).
- *Left open (roadmap):* a malformed entry stops loading, so later valid sign-outs are dropped on rewrite; this only matters if the clock was also moved backwards.

## 2026-12-07: First release of this fork, 0.1.0 ([PR #24](https://github.com/HoneyBearTech/habblaud/pull/24))

**Why deployed copies said "New version".** The check asks GitHub for the latest release of the repository in `package.json`'s `repository` field, which still named the original project (it published 1.0.4 to 1.0.7 in early December). Pointing the field at this fork fixes it; a result saved for another repository is already thrown away on start-up. Rejected: turning the check off (it's useful once this fork publishes releases).

**Numbering restarts at 0.1.0** (owner's choice: this fork's own releases). The plugins and marketplace follow, since a test and the plugin installer require the same number as the app. The original project's changelog sections stay as history below a marker line, and the release script ignores everything from that marker on, so a future 0.2.0 can never publish the original's 0.2.0 notes. Rejected: 1.1.0 (would have kept counting on from the original project's numbers).

**Release notes may name the agent tools the app shows.** They are the product's subject, and the changelog section becomes both the GitHub release notes and the in-app "See what changed" text; the owner allowed this for this repo's code, docs, changelog and release notes on 2026-12-07. Commits and PR text stay anonymous.

**Issues are off on this fork**, so the contributing guide now asks for bugs, ideas and questions in a (draft) pull request instead of linking an issues page.

**Review findings.**
- Fixed: the guide pointed at the disabled issue tracker; old 0.x headings could be picked as a future release's notes; the update pop-up remembered only the number, so the original project's 1.0.7 would have hidden this fork's own 1.0.7 later. From plan review: the plugins' versions, the three translated READMEs, and a check that could only run on `main`.
- *Rejected (pre-existing, recovery is simple):* `npm run release` pushes the tag before creating the release, so a failed creation leaves a tag without a release; finish with `gh release create <tag> --verify-tag`.
- *Noted:* the `tail.test.ts` rotation test is flaky on `main` too; installed plugins at 1.0.3 may need `npm run mod:uninstall` then `mod:install` if the plugin manager won't go down to 0.1.0.

## 2026-12-03: Antigravity usage bars ([PR #19](https://github.com/HoneyBearTech/habblaud/pull/19))

**A host helper fetches the numbers; Habblaud only reads a file.** `agy usage --json` (version 1.5.22 and later) needs the user's sign-in and the network, and Habblaud must stay read-only with no network calls or credentials. So an opt-in helper on the host runs it every 5 minutes and writes `antigravity-usage.json` to the usage folder, the same way the existing usage bars get their numbers. Docker already mounts that folder, so nothing new is mounted. Rejected: the server or container running `agy` (sign-in and network inside Habblaud); triggering it from another tool's hooks (bars would freeze whenever no session is open); a README-only cron line (no install, status or uninstall, and failures go unseen).

**The file keeps only the numbers.** Per group: its name, and per limit the id, window, fraction left and reset time. No folder, account name, `agy` text or error output is stored or printed. Output over 64 KB, more than 8 groups or 8 limits, or names over 100 characters is refused. The helper only reports "needs signing in" when `agy` failed and its error says so.

**Which account gets it.** `agy usage` is per signed-in user, not per folder. The numbers go to the only Antigravity account, or with several, the one in the standard folder; otherwise none.

**Unused limits and resets.** A limit that hasn't been used comes with a 1970 reset time: it shows 0% with no reset time instead of "just renewed". A passed reset drops that window until the next reading, as for the existing bars. When every window has reset, the card stays "outdated" with its age instead of falling back to "turn on the helper".

**Two bars on the card, both groups on hover.** The top-bar cards have a fixed height with room for two bars, so each bar shows the group closest to that limit (the one that will stop work first). Rejected: four bars (would not fit the fixed top bar on any screen size).

**The background job.** macOS: a launchd agent with `StartInterval` 300 and `RunAtLoad`. Linux: a one-shot systemd user service and a timer (`OnActiveSec=1min`, `OnUnitActiveSec=5min`), with `loginctl enable-linger` for logged-out runs. Both get absolute `agy` and Node paths, `HOME`, a `PATH` with their folders and `HABBLAUD_USAGE_DIR` if set. Paths with control characters are refused. Uninstall and status use the folder saved in the job, not the current shell's. The existing remote-access installer was not changed.

**Review findings.**
- Fixed in the review round: control characters in job paths (both security reviews), a guessable temp-file name (both), log folder and file modes, uninstall/status using the wrong folder, timer start, the first run's environment, too broad sign-in detection, the card falling back to "no data" after every window reset, and a percent lost when a reset time is unreadable.
- *Rejected:* when the group closest to a limit passes its reset, the card bar shows the other group's number rather than "—". That number is still current and true, and the hover shows both groups.
- *Not fixed (nits):* the log is never trimmed; `StandardOutput=append:` needs systemd 240 or newer; uninstall on Linux removes unit files even if `systemctl` fails; a write that fails part-way can leave one owner-only temp file; the install runs the helper alongside the job's own first run.
- *Checked, not a problem:* the systemd timer firing on install (now `OnActiveSec`); load-related test timeouts seen once when the machine was busy or asleep (the full suite passes on this branch and on `main`).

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
