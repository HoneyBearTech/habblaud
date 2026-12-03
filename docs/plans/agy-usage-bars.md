# Plan: Antigravity usage bars

## What Sean asked for

Add Antigravity 5-hour and weekly usage bars to Habblaud, like the usage bars the office's default agent tool already has.

## What we found

- The existing usage bars come from files in the usage folder (`HABBLAUD_USAGE_DIR`, by default `~/.habblaud/usage`). A small script on the host writes them; the server only reads them. Numbers older than 30 minutes are shown greyed out as "outdated", and Docker already mounts this folder read-only, so a new file there is seen in the container with no mount change.
- Antigravity's `agy usage --json` (version 1.5.22 and later) reports two model groups: the Gemini group and a group for other makers' models. Each has a 5-hour and a weekly limit, with the fraction left (0 to 1) and the reset time. A limit that hasn't been used yet has a reset time of 1 January 1970.
- The call needs the user's Antigravity sign-in and the network, and takes about 5 seconds. Habblaud itself must stay read-only, with no network calls and no credentials, so the server can't run it. A helper on the host has to.
- When `agy` isn't signed in it prints an error and exits with code 1, writing nothing useful.
- Habblaud already has code that installs a macOS background job (launchd) and a Linux one (systemd) for the remote-access helper, so there is a pattern to follow.
- The usage card today says Antigravity has no usage data and hides the "How to enable" button.

## What we'll change

1. **A small helper that fetches the numbers** (`scripts/antigravity-usage.mjs`, plain Node, nothing to install).
   - It runs `agy usage --json` directly (no shell), with a 30-second time limit. It never prints or saves what `agy` writes to its error stream; it only checks it for the "please sign in" message.
   - It accepts the output only if it says `"status": "SUCCESS"` for the `usage` command. It keeps only the groups and their limits: group name, limit id, window (5 hours or weekly), fraction left and reset time. Everything else `agy` prints is dropped, and the file records no folder or account name.
   - It checks every value and rejects output that is too big: at most 64 KB in, 8 groups, 8 limits per group, 100 characters per name. Unknown windows are skipped.
   - It writes `antigravity-usage.json` in the usage folder, with the time it was fetched. It writes a temporary file first and renames it, so Habblaud never reads half a file. The file is readable only by its owner, like the existing usage files.
   - If anything fails, it writes nothing, prints one fixed line and exits with an error: one exit code for "`agy` needs signing in", another for everything else (no network, time limit, old `agy` without `usage`, unexpected output). The old file then turns "outdated" after 30 minutes.
   - It can also take sample output piped into it instead of running `agy`, so the tests never need a real `agy`.
   - Checked by: tests with sample outputs (normal, unused limits, broken JSON, extra fields, too many groups) and a fake `agy` that fails, checking that only the expected fields are written and nothing is written on failure.
2. **Turning the helper on and off** (`scripts/antigravity-usage-install.ts`): `npm run antigravity-usage:install`, `antigravity-usage:uninstall` and `antigravity-usage:status`, like the existing `usage:*` commands, with a `--dry-run` option that shows what would change.
   - Install finds `agy` (an `--agy` path, else the PATH, else `~/.local/bin/agy`) and Node, and saves their full paths in the background job.
   - Background jobs start with an almost empty environment, so the job is given `HOME`, a `PATH` that includes the folders of `agy` and Node, and `HABBLAUD_USAGE_DIR` when it was set at install time.
   - On a Mac it adds a launchd job in `~/Library/LaunchAgents` that runs every 5 minutes and at login.
   - On Linux it adds a systemd user service (run once each time) and a timer that starts it every 5 minutes, in `~/.config/systemd/user`, with every path quoted so folders with spaces work. It also prints the one command that keeps it running while logged out (`loginctl enable-linger`).
   - On any other system it says background jobs aren't supported there and changes nothing.
   - It then runs the helper once and says whether that worked, that `agy` needs signing in, or that it failed for another reason. It never shows `agy`'s own output.
   - Uninstall stops and removes the job and its usage file. Status says whether the job is installed and how old the last numbers are.
   - The existing remote-access installer is not changed.
   - Wiring: the three `npm run` commands go in `package.json`, and the new script is added to the type checks (`server/tsconfig.json`). Its messages go through `tr()` with translations.
   - Checked by: tests of the job files and commands it would write (including paths with spaces), of `--dry-run`, and of the unsupported-system message, without touching the real system.
3. **The server reads the file.**
   - The server is given the usage folder for this (it isn't today). It reads `antigravity-usage.json` every few seconds, re-reading only when the file changes, and ignoring files that are too big or broken. When the file disappears, the numbers are cleared.
   - The reader for the existing usage files skips this file, so it isn't parsed again every 5 seconds.
   - The numbers go to the Antigravity account: the only one, or, with several, the one in Antigravity's standard folder. With several and none in the standard folder, none gets them. With no Antigravity account at all (Antigravity switched off, or never used on this machine) there is no Antigravity card, as today. This works even where Node is too old to read conversations.
   - Usage gets a new "antigravity" kind, carrying both groups' 5-hour and weekly numbers.
   - "Used" is 100% minus the fraction left. An unused limit (reset time in 1970) shows 0% with no reset time, instead of being mistaken for "just renewed".
   - A limit whose reset time has passed is dropped until the next reading and shows "—", exactly like the existing bars.
   - Numbers older than 30 minutes are shown as outdated, exactly like the existing bars.
   - The time-lapse view keeps the group numbers too, so replays show the same bars.
   - The server's startup summary shows whether Antigravity usage is up to date.
   - Habblaud World is not touched: usage is never sent there, and Antigravity stays out of World.
   - Checked by: tests for the mapping, unused limits, passed resets, the 30-minute outdated rule, broken or oversized files, and which account gets the numbers.
4. **The usage card.**
   - The cards in the top bar have a fixed height with room for two bars, so the Antigravity card keeps the same two bars as the other cards: **5h** and **Week**. Each bar shows the group closest to its limit, with a short group tag and its reset time. That is the limit that will stop work first.
   - Hovering the card shows both groups, each with its 5-hour and weekly bar, reset time and how old the numbers are.
   - Outdated numbers are greyed out with their age, as on the existing cards.
   - With no file yet, the card says there is no usage data yet and shows the "How to enable" button. That opens a new Antigravity part of the help with the install, status and uninstall commands (not the other tool's setup steps).
   - The old "Antigravity writes no usage-limit data" texts and their translations are removed.
   - Every new text goes through `tr()` with pt-BR, es and fr translations.
   - Checked by: client tests for each state (data, outdated, none, one group unused) and the updated existing Antigravity card test, `npm run i18n:check`, and a look at the card and its hover on a wide and a narrow screen.
5. **Docker.** Nothing new is mounted: the usage folder already is. `npm run docker:up` also reports whether the Antigravity usage is up to date, as it already does for two other kinds of account. Checked by: the docker-up tests.
6. **Docs.** The four READMEs and `server/README.md` get a section on turning the helper on and off, with the exact commands for a Mac and for a Linux machine where Habblaud runs in Docker (the helper runs on the host as the same user that runs Habblaud, not in the container). Every place that now says Antigravity has no usage bars is corrected (READMEs, `server/README.md`, code comments), and the usage-folder descriptions mention the new file. A `CHANGELOG.md` entry goes under Unreleased.
7. **Real check.** Before final approval, the helper is installed on this Mac from this branch. We check that the background job writes the file and that the Antigravity card shows both groups' bars, then that they turn outdated when the job is stopped. The result goes in the final report.

## Who's on it

Research (done), an Engineer, QA, a Security Officer, a second security reviewer (the helper runs a tool that holds a sign-in and installs background jobs) and an independent Auditor.

## Risks

- `agy usage` output isn't documented and may change. Unknown fields are ignored; output the helper can't read leaves the old numbers to turn outdated.
- `agy` might not find its sign-in when run as a background job (it worked from a stripped-down shell here, but not yet from launchd or systemd). Install runs the helper once and says so if it fails.
- On a Linux machine, the background timer stops at logout unless lingering is turned on; install says how.
- In Docker the container reads the usage file as its own user. This is the same limit the existing bars already have; nothing new.
- The usage is for the signed-in Antigravity user, not a folder. With several Antigravity folders, only the one in the standard folder gets bars.
- The card's two bars show the group closest to its limit, so the other group is only seen on hover.
- An unused limit has no reset time, so if the helper stops for more than 5 hours its 5-hour bar shows "—"; by then the card is already marked outdated.
- Habblaud only shows what the helper last wrote: up to 5 minutes old when it's running, marked outdated after 30.

## Out of scope

- The Habblaud server or container running `agy`, or any network call from Habblaud.
- Turning the helper on automatically (it's opt-in).
- Usage history charts, and sending Antigravity usage to Habblaud World.
- Changing the existing remote-access installer, or the file permission limit the existing bars already have in Docker.
