# Plan: secret-masking

## What Sean asked for

"Start the secret masking job": the fourth item in the roadmap's list of changes worth bringing over from the
original project (upstream commits `1e070c6`, `cf4f16e`, `973a3b7` and the matching Codex reader commits `180499f`,
`49c0256`, `d520e59`).

## What we found

- **Hidden secrets can leak half-way.** Habblaud hides secrets (tokens, keys, passwords) in what it shows, with
  `maskSecrets` in `shared/activity.ts`. But in many places the text is cut to a shorter length *before* the secret is
  hidden. A token cut in half no longer looks like a token, so its first part shows in the office, the activity feed
  and the terminal titles. Example: a search for `ghp_...` cut at 26 characters shows the token's beginning.
- **Some text is never hidden at all:** Claude's task titles, the session title and sub-agent titles, Codex's
  sub-agent name and role, and the fallback "waiting for" text. Others (error lines, sub-agent descriptions) are
  hidden, but only after being cut.
- **Upstream's fix** is one helper, `maskedCut(text, max?)`: hide secrets first, on at most 16 KiB of text (cut at the
  last space before that, so no token is left half at the end), then cut to the length shown. A cut proportional to
  the shown length (×4, ×8) wasn't enough: hiding a long token shrinks it to `***`, so what ends up visible comes from
  far further along than the shown length. Every place that shows agent text uses it.
- **This fork differs:** its Codex reader is one file (`server/sources/codex/rollout.ts`, not upstream's split), and it
  also reads Copilot and Antigravity, which upstream doesn't have. Those need the same treatment. The list of secret
  patterns is already up to date with upstream.

## What we'll change

1. **The helper and the shared descriptions** (`shared/activity.ts`): add `maskedCut` as upstream has it. It hides
   secrets in at most the first 16 KiB of text, cut at the last whitespace (space, tab or line break) before that
   point, or at 16 KiB exactly if there is none. Then, only if a length is given, it tidies spaces and cuts to that
   length; with no length it keeps line breaks. Use it in the one function every description passes through (`make`),
   and in each place there that cuts a piece of text before passing it on:
   - the questions an agent asks you (`askQuestions`);
   - the fallback when a web address can't be read (`domainOf`);
   - the local server and local API path (`describeHttp`);
   - the `grep` shell command's pattern, and the Glob and Grep tools' patterns;
   - web searches, prompts and background shell jobs;
   - the fallback "waiting for" text (`describeWaitingFor`), which isn't hidden today;
   - the command reader (`describeCommand`): it reads the command with secrets hidden but its lines kept (no length
     given), then takes its existing first 8000 characters, so comments, setup lines and loops are still recognised.
   In `server/permissions/registry.ts` the permission rule text also goes through `maskedCut` (it is hidden today, but
   with no size limit).
   *Check:* tests in `shared/activity.test.ts`:
   - `maskedCut` itself: short text; over the ceiling with a space, with only a line break, and with no whitespace;
     no length given keeps line breaks;
   - a token placed right where each old cut fell is fully hidden for a command, the grep pattern, a Glob, a Grep, a
     web search, a prompt, a background shell job, a question, an unreadable web address, the local API path and a
     "waiting for" text;
   - a multi-line command (`# comment` then `npm test`) is still described as before;
   - 16 KiB of text with no secret but many dots and dashes is described in well under a second (the patterns don't
     slow down badly);
   - hiding twice gives the same text as hiding once, including a hidden value inside quotes or brackets;
   - existing tests still pass.
2. **Claude's transcript** (`server/sources/transcript.ts`, `server/sources/watcher.ts`): task titles and their
   "doing now" text (TodoWrite, TaskCreate, TaskUpdate), the tool error line, the last prompt, and the session title
   go through `maskedCut`. The session title is hidden where it is chosen (`titleOf`), so a title from the
   `custom-title.json` file is covered too. Sub-agent titles (from the sub-agent's description or its run label in
   `watcher.ts`), which aren't hidden today, go through it as well.
   *Check:* tests with a token in: a task title and its "doing now" text, an error line, the last prompt, a session
   title from the transcript and from `custom-title.json`, and a sub-agent title.
3. **Codex's reader** (`server/sources/codex/rollout.ts`): the places that cut first or don't hide go through
   `maskedCut`: the prompt, plan steps, the sub-agent prompt, the error line, the session title, and the sub-agent's
   nickname and role (`parseSessionMeta`, not hidden today). Commands, web searches, questions and replies are passed
   on whole and are covered by step 1, so they don't change here.
   *Check:* tests in `server/sources/codex/rollout.test.ts` with a token at each old cut point and in a nickname and
   role.
4. **Messages, GitHub, answers and Codex approval cards:** each cut-then-hide becomes `maskedCut` in:
   - `shared/messages.ts`: messages you send to an agent from the office;
   - `shared/github.ts`: the GitHub room's banners, notices and activities;
   - `shared/answers.ts`: your typed answers to an agent's questions;
   - `server/permissions/codex.ts`: Codex approval cards, including keys sent to a running command (`write_stdin`),
     which are hidden before their control characters are made visible and before the 2000-character cut.
   *Check:* a new `shared/messages.test.ts`, and new cases in the answers, GitHub and Codex permission tests (a token
   across the old cut in a network or patch card, and in sent keys, including one with quotes and line breaks).
5. **Copilot and Antigravity** (fork-only; `server/sources/copilot/events.ts`, `server/sources/antigravity/steps.ts`):
   the same for Copilot's prompt, sub-agent description, permission detail, title, error line and replies.
   Antigravity's prompt helper (`maskedPrompt`) hides secrets with `maskedCut` first (lines kept), then tidies spaces
   as it does now, so its output still reads as one line; its 8000-character cut goes.
   *Check:* new cases in the Copilot and Antigravity tests; their existing masking tests still pass.
6. **Changelog and notes:** one entry under "Unreleased" › "Security"; the out-of-scope items below go on the
   roadmap.
   *Check:* `npm run typecheck`, `npm test`, `npm run build`, `npm run i18n:check` (no new visible texts expected).

## Who's on it

Engineer, QA, security review (two, since this is about secrets), independent audit, plain-English read of the
final report.

## Risks

- **A little more work per description:** hiding secrets now looks at up to 16 KiB instead of a few hundred
  characters. Upstream accepted this; the ceiling keeps it bounded.
- **Slightly different text:** secrets are now hidden before spaces and line breaks are tidied, so a few labels may
  read a little differently (e.g. a very long command's description is read from the masked text). Existing tests
  will show any change.
- **Over-cautious hiding:** none expected; the patterns are unchanged.
- **Hiding twice:** many texts are now hidden once by `maskedCut` and again when the description is built. That must
  give the same result as hiding once; a test checks it, including a hidden value inside quotes or brackets, which
  shouldn't lose its closing mark.
- **Slow patterns on long text:** a few patterns could slow down on 16 KiB of unusual text (many dots or dashes); a
  test checks it stays fast.

## Out of scope

- Error texts from sending messages (`server/messages/`) and final answers in deliveries, which aren't hidden today
  either and upstream doesn't hide: added to the roadmap for a separate decision.
- The terminal view, which already hides secrets safely in its own way.
- The hook proof key (next upstream item) and a release.
