# Plan: first-fork-release

## What Sean asked for

"Look at why my deployed fork is giving me a notice of a newer version release from the upstream repo. Finally I'd
like to get a release cut of my own fork." Numbering: "go with 0.1.0 since I'm starting my own releases".

## What we found

- Habblaud checks for a new version by asking GitHub for the latest release of the repository named in the
  `repository` field of `package.json` (`server/updates/checker.ts`, `parseGithubRepo`). That field still says
  `marmottajr/habblaud`, the original project. The original project published 1.0.4 to 1.0.7 between 4 and 7
  December, and this copy says 1.0.3, so every deployed copy of this fork shows "New version".
- This fork has never published a release or a tag, so nothing on GitHub tells a deployed copy which version is
  current.
- The repo already has a release script (`npm run release`): it checks that `CHANGELOG.md` has a section for the
  version in `package.json`, creates the `vX.Y.Z` tag and publishes a GitHub release with that section as its notes.
  Habblaud shows those notes under Settings › About › See what changed. It only runs on an up-to-date `main`.
- The bundled plugins (the add-ons Habblaud installs into the agent tool, under `mod/`) and their catalogue file
  must carry the same version as the app: a test checks this, and the plugin installer compares the numbers.
- Several links still send people to the original project: the four READMEs (English, Portuguese, Spanish,
  French: clone command, releases link, and the privacy note that says which address the version check calls),
  `CONTRIBUTING.md` (where to file issues), the changelog's intro and its comparison links, and the `homepage` and
  `repository` fields of the three plugins.

## What we'll change

1. **Point the version check at this fork.** `package.json`: `repository` and `homepage` become
   `HoneyBearTech/habblaud`.
   *Check:* a new test in `server/updates/checker.test.ts` reads `package.json` and expects the check to use
   `HoneyBearTech/habblaud`; the existing update-check tests still pass. The check result saved on disk is thrown
   away automatically when the repository changes, so a redeployed copy stops showing the old notice at once.
2. **Point the project's links at this fork.** All four READMEs: the clone command, the releases link and the
   privacy note's address (it must name the address the check really calls). `CONTRIBUTING.md`: the issues link.
   The three plugins: `homepage` and `repository`. The original author stays credited as author everywhere, and
   each README's historical note about the original project's rename stays as it is.
   *Check:* a search for `marmottajr/habblaud` finds only author credit, history notes, the changelog's older
   sections and sample values inside tests.
3. **Set the version to 0.1.0** in `package.json`, `package-lock.json`, the plugin catalogue and the three plugins.
   *Check:* type check (`npm run typecheck`), all automated tests (`npm test`, including the one that keeps the
   plugin versions in step) and a full build (`npm run build`) pass; the app shows 0.1.0 in the top bar.
4. **Write the 0.1.0 changelog section.** The current "Unreleased" text becomes `## [0.1.0] - 2026-12-07` (the day
   the work is built), with a new empty "Unreleased" above it. It gains one entry for this change: the version
   check and the project's links now point at this fork. One line under the intro says this fork's own releases
   start at 0.1.0 and that the sections below it are the original project's history. The changelog's release link
   and comparison links point at this fork.
   *Check:* the existing test that requires a changelog section for the current version passes; the notes are
   previewed with the release script's own formatting functions (the full `--dry-run` only works on `main`).
5. **Publish the release, after Sean approves and merges this PR.** From an up-to-date `main`: first
   `npm run release -- --dry-run` (checks and prints the notes, publishes nothing), then `npm run release`, which
   creates the `v0.1.0` tag and the GitHub release "Habblaud v0.1.0" with the changelog section as its notes.
   *Check:* the release page exists and GitHub's "latest release" for this fork answers `v0.1.0`.

No visible text in the app changes, so no new translations are needed.

## Who's on it

Engineer (steps 1-4), QA, security review, independent audit, plain-English read of the final report. The CEO
publishes the release (step 5) only after Sean has merged.

## Risks

- **The version number goes down** from 1.0.3 to 0.1.0. That's fine for the update check: from now on it only
  compares with this fork's own releases. The plugin installer (`npm run mod:install`) treats any different number
  as an update, so it will move installed plugins to 0.1.0. If the agent tool's own plugin manager refuses to go
  from 1.0.3 down to 0.1.0, `npm run mod:uninstall` then `npm run mod:install` fixes it.
- **Habblaud World** (the online building, run by the original project) receives the app's version when you connect.
  It will now see 0.1.0. If that server refuses versions it considers too old, only the World building stops
  connecting; the office itself is unaffected. This can't be tested without your World account. If it happens, the
  fix is a higher version number; the version sent must stay the real one.
- **Deployed copies** only stop showing the notice once they run the new build. Until then, setting
  `HABBLAUD_UPDATE_CHECK=0` where Habblaud is deployed turns the check off.
- **Changelog date:** it says the day the work was built, even if the release goes out a day or two later.
- The release notes name the tools the office shows (they're the product's subject); the owner allowed that for
  this repo's changelog and release notes.

## Out of scope

- Bringing over fixes and features from the original project. That's covered by a separate report and later PRs,
  one per change.
- Docker images or other release files: this repo's releases are a tag and notes only.
- Any change to CI workflows or repository settings.
