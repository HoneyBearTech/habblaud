# Plan: release-0-1-1

## What Sean asked for

"cut 0.1.1"

## What we found

- Since 0.1.0, five changes have been merged and are listed under "Unreleased" in `CHANGELOG.md`:
  - local request checks (#25);
  - cache fixes (#26);
  - the remote login brake (#27);
  - secret masking (#28);
  - the secret key between Habblaud and the Codex hook (#29).
- They are all security fixes and bug fixes, with no new features. The changelog's own rule says that bumps the last
  number, so 0.1.1 is the right number. The original project never used 0.1.1, so no old link at the bottom of the
  changelog clashes with it.
- The app, its lockfile, the plugin catalogue (`.claude-plugin/marketplace.json`) and the three Claude Code plugins
  under `mod/` must all carry the same number. A test (`server/test/mod.test.ts`) checks this.
- `npm run release` publishes the version in `package.json`. It checks that `CHANGELOG.md` has a section for that
  version, then creates the `v0.1.1` tag and a GitHub release with that section as its notes. Deployed copies then
  see the new version and show those notes under Settings › About › See what changed. It only runs on an
  up-to-date `main`, after this PR is merged.

## What we'll change

1. **The number.** Set 0.1.1 in `package.json`, `package-lock.json` (both places), `.claude-plugin/marketplace.json`
   and the three `mod/*/.claude-plugin/plugin.json` files.
   *Check:* `npm test`, including the test that all the numbers match.
2. **The changelog.**
   - The "Unreleased" section becomes `## [0.1.1] - <merge date>`, with a new empty "Unreleased" section above it.
   - The links at the bottom: "Unreleased" compares `v0.1.1...HEAD`, and a new `[0.1.1]` link points at the
     `v0.1.1` release.
   - The entries' text is kept as it is.
   *Check:* `npm run release -- --dry-run` finds the 0.1.1 section and shows the notes, without publishing anything.
3. **After you merge:** run `npm run release` on an up-to-date `main`, then confirm that the release and its notes
   are on GitHub.

The usual checks also run: `npm run typecheck`, `npm test`, `npm run build` and `npm run i18n:check`.

## Who's on it

Engineer, Security Officer, Auditor. This is a small job, so there's no Researcher, no plan check and no QA; the
Auditor and the CEO run the tests and the dry run.

## Risks

- **The changelog date** is set when the work is done. If the merge happens on a later day, the CEO corrects the
  date before you give your final approval.
- **The release is public and can't be quietly undone.** Deployed copies will offer the update as soon as it's
  published.
- **If creating the release fails after the tag is pushed** (a known issue in the release script), it is finished
  by hand with `gh release create v0.1.1 --verify-tag`.

## Out of scope

- Any change to the code or to the entries' wording.
- Fixing the release script's order (tag before release).
