# Plan: hook-proof-key

## What Sean asked for

"Keep going": the fifth and last item in the roadmap's list of changes worth bringing over from the original project,
the hook proof key (upstream commits `4e482e4`, `438f4c8`, `1b12ce9`, `2842cdc`, `2d58137`, `fc38249`).

## What we found

- **The Codex hook trusts whoever answers.** Codex's hook (`mod/habblaud-codex/hook.mjs`) sends Habblaud each event
  and, for an approval, waits for Habblaud's answer. Neither side proves who it is:
  - **Fake approvals while Habblaud is stopped.** Another program on this computer can take Habblaud's port and
    answer "allow", silently approving a command.
  - **Fake events from the network in Docker.** With Habblaud in Docker on an open network address, anyone on the
    network can send fake Codex events: invent agents, or end sessions. Docker hides the sender's address, so
    Habblaud can't tell who sent them.
- **Upstream's fix:**
  - **A secret key.** A random key lives in a file only you can read (mode 0600): `~/.habblaud/codex-hook.key`,
    32 bytes. Habblaud creates it on start, or `docker:up` creates it and lends it to the container, read-only.
  - **Proof on every call.** The hook adds a one-time number and a signature made with the key. Habblaud signs its
    answers the same way.
  - **Events.** In Docker, Habblaud accepts an event only with a valid signature. Outside Docker it still accepts
    events from this computer, with or without one, so an older hook keeps working. (Upstream also lets an unsigned
    call from inside the container through; this fork asks for the signature on every call in Docker, since the hook
    always runs outside the container.)
  - **Approvals.** The hook accepts "allow" or "deny" only with Habblaud's signature; anything else leaves the
    approval in the terminal, as if Habblaud weren't running.
  - **Native Linux Docker.** On Linux without Docker Desktop, the container's user may not be able to read the key.
    `docker:up` then lets the key's own group read it (mode 0640), only if that group is private to you; otherwise it
    keeps the key private and warns.
- **This fork has none of it,** and its files have moved on: English texts, extra agent tools, the phone login, and
  one `docker-up.ts` file where upstream split it in two. So the code is ported by hand, not copied.
- Other local helpers (the Claude permission hook, the messages plugin, the host helper) have no such proof either,
  and upstream doesn't add one. That is a separate decision (see Out of scope).

## What we'll change

1. **The key** (new `server/codex/key.ts`): create or read the key (32 random bytes; the file readable only by you,
   mode 0600, in a folder only you can open, 0700), make one-time numbers and signatures, and check them.
   - Never overwrite a file of the wrong size; say clearly in the log that it must be deleted.
   - When the key file is ours, put its mode back to the one asked for (0600, or 0640 for Docker), also when it
     couldn't be read because its mode was wrong (e.g. 0000), and then read it.
   - A one-time number older or newer than 60 seconds, reused, or badly formed fails. Only numbers with a valid
     signature are remembered, so strangers can't fill memory.
   *Check:* `server/codex/key.test.ts` (from upstream, in English): creating; refusing a wrong-size file; reading a
   key made by another process; fixing the mode to 0600 and to 0640, including from an unreadable 0000; leaving a
   file owned by someone else alone; signatures; one-time use; age in both directions; bad format.
2. **Events need proof in Docker** (`server/codex/http.ts`, `server/http/app.ts`, `server/index.ts`): the Codex
   events route accepts a call with a valid signature (and signs its answer), or, outside Docker only, a call from
   this computer without one. In Docker every call needs the signature. Anything else is refused (403) before the
   body is read. The phone-login port still refuses the route as today. `app.ts` keeps its own "this computer" check
   for the host helper routes (`/api/host/*`), which don't change.
   At start, only when Codex is enabled, Habblaud loads the key (or creates it, outside Docker) and logs a warning if
   it can't; in Docker the warning says to run `npm run docker:up` again.
   *Check:* `server/codex/http.test.ts`: in Docker, without proof: refused; with proof: accepted and signed; a reused
   number: refused; a call from inside the container without proof: refused; no key in Docker: refused; outside
   Docker from another computer: refused even with proof; from this computer without proof: accepted (older hook);
   a number used on the events route is refused on the permission routes. With Codex off, no key is created and
   nothing is logged.
3. **Approvals need proof both ways** (`server/permissions/http.ts`, `server/http/app.ts`,
   `mod/habblaud-codex/hook.mjs`): `app.ts` passes the same checker to the permission routes. Codex approval
   requests and their waits follow the same rule as events, and Habblaud signs its answers, including the final
   decision. The
   hook signs every call, and acts on an answer only if it carries Habblaud's signature. With no key, a wrong key,
   or an unsigned answer, it decides nothing and the approval stays in the terminal. Claude's permission hook is
   left exactly as it is.
   *Check:* `server/test/codex-hook.test.ts`: the hook against a test server that signs, doesn't sign, or pretends
   to be Habblaud; no key; wrong-size key. The existing approval tests write a test key in their temporary home
   folder; the test server helper (`server/test/permission-server.ts`) learns the key, Docker mode and a test
   sender address. The permission routes in Docker without proof: refused (403); with proof: works.
   `server/test/permission-hook.test.ts` still passes unchanged.
4. **Docker** (`scripts/docker-up.ts`, `docker-compose.yml`): when Codex is set up, `docker:up` creates the key on
   your computer (after the old-folder move it already does) and lends only that file to the container, read-only,
   at `/keys/codex-hook.key`. `docker:up` learns to tell native Linux Docker from Docker Desktop (it asks Docker
   which system it runs on). On native Linux Docker, when your user id isn't the container's (1000) and the key's
   group is private to you, the key becomes readable by that group (0640) and the container joins it; otherwise the
   key stays 0600 and `docker:up` warns that the container can't read it. The generated settings keep everything
   they have today (phone login, the other agent tools). `docker-up.ts` stays one file.
   *Check:* `server/test/docker-up.test.ts`: only the key file is lent, read-only, with its setting; nothing without
   Codex; the group case on Linux only with a private group; the warning otherwise.
5. **Texts and docs:** new messages through `tr()` with Portuguese, Spanish and French.
   - The four READMEs: a Codex key row in "What Docker mounts and why", and the Codex security notes (which today
     list only the Codex folders and `codex-hook.json`).
   - `server/README.md`: the Codex hook section (today it says events only need a local address), the key, its one
     limit (Habblaud's signature covers the one-time number, not the whole answer), and `HABBLAUD_CODEX_HOOK_KEY`
     in the settings list.
   - One entry under "Unreleased" › "Security" describing both fixes in plain words, and saying to restart Habblaud
     after updating and to run `npm run docker:up` again in Docker.
   *Check:* `npm run typecheck`, `npm test`, `npm run build`, `npm run i18n:check`.

## Who's on it

Engineer, QA, security review (two, since this is about who may approve commands), independent audit, plain-English
read of the final report. QA also runs `docker:up` against a temporary home folder, without starting containers, to
check the key file, its mode and the generated settings.

## Risks

- **After updating, approvals stay in the terminal until Habblaud restarts once.** The hook updates with the
  repository, but the key only exists after Habblaud has started with the new code. The changelog says so.
- **Docker users must run `npm run docker:up` again.** Without the key in the container, Codex events are refused
  and Codex approvals stay in the terminal; the log says what to do. The changelog says so. The same happens in
  Docker if Codex's settings still point at an older copy of Habblaud's hook.
- **Two copies of Habblaud with the same home folder on native Linux:** a copy started outside Docker puts the key
  back to "only you" (0600), so the Docker copy can't read it after its next restart until `npm run docker:up` runs
  again. Noted in `server/README.md`.
- **Linux group reading.** Loosening the key to 0640 is safe only if no one else is in its group; the check reads
  the system's group list and keeps 0600 when in doubt.
- **Not checked for real here:** running Docker and Codex end to end. The tests and the dry `docker:up` run cover
  the parts; the first real run after merging should confirm the events arrive.

## Out of scope

- The same proof for the other local helpers (the Claude permission hook, the messages plugin, the host helper);
  upstream doesn't have it. Added to the roadmap as a decision for Sean.
- Splitting `docker-up.ts` into two files.
- A release.
