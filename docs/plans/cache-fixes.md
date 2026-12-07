# Plan: cache-fixes

## What Sean asked for

"Start the cache fixes job": the second item in the roadmap's list of changes worth bringing over from the original
project (upstream commits `8a8ed0d` and `ebd37ae`).

## What we found

- **Delivery file cache can miscount.** When you open a delivered file (an image, a document) from the office, the
  server keeps recent files in memory, up to 80 MB, so a second click doesn't read the disk again
  (`server/deliveries/fetcher.ts`, `remember`). If the same file is read twice at the same time (two tabs, or the
  same image in two places), the second copy replaces the first in the cache but both sizes are added to the
  total. The total then drifts above the real size, so the cache throws out files it still had room for, and the
  same file is read from disk (or asked of the computer's helper) again on later clicks. Upstream `8a8ed0d` fixes
  the count: replacing an entry first takes the old one's size off. In this fork a cache hit doesn't add to the
  total (upstream's other trigger), so only the replacement case applies.
- **Drawing cache empties all at once.** The page keeps the pictures it draws (characters, furniture, floors, icons)
  in size-limited caches (`client/src/art/index.ts`, class `Cache`). When one fills up it is cleared completely,
  so the next frame redraws everything at once, which shows as a stutter in a busy office. Upstream `ebd37ae`
  moves the class to its own file and, when full, drops only the oldest quarter.
- Upstream's third commit for this item (`efcc278`) only reworded a changelog line about a feature this fork
  doesn't have, so it's left out.

## What we'll change

1. **Correct the delivery cache total** (`server/deliveries/fetcher.ts`): when two requests for the same file both
   start before either has finished reading it, both save it; from now on, saving a file that's already cached first
   removes the old copy and its size. Evicted entries keep taking their size off. So tests don't need 80 MB of data,
   the fetcher gets an optional cache limit (default unchanged, 80 MB) and a read-only view of the current total.
   *Check:* new tests in `server/deliveries/` (based on upstream's `fetcher-cache.test.ts`, in English), with a small
   test limit: two overlapping reads of the same file count it once; the total always equals the sum of what's
   stored; a file that fits isn't evicted early; a too-large replacement leaves the old copy and the total in step.
2. **Drop only the oldest quarter of a full drawing cache** (`client/src/art/core/cache.ts`, new; used by
   `client/src/art/index.ts`): same limits as today, but when a cache is full the quarter of items drawn longest ago
   (at least one) is removed before the new one is added, instead of everything. "Oldest" means first drawn, as
   upstream does: reading an item doesn't refresh it, which keeps every frame's lookups as cheap as today. The file
   uses no browser features, so its tests run like the rest.
   *Check:* new tests in `client/src/art/core/cache.test.ts`: the cache never grows past its limit; when full, the
   items drawn longest ago go first and the rest stay; a cached item is returned without redrawing.
3. **Changelog:** one entry for each fix under "Unreleased" › "Fixed", in English, in the existing style.
   *Check:* `npm run typecheck`, `npm test`, `npm run build`, `npm run i18n:check` (no new visible texts expected).

## Who's on it

Engineer, QA, security review, independent audit, plain-English read of the final report. No second security
review: nothing here touches access, network exposure or secrets.

## Risks

- Very low. Both changes only affect how much is kept in memory and when it's thrown away; what's shown is the
  same. The drawing caches keep their current size limits.
- A drawing cache that has filled up now stays between three quarters full and full, instead of dropping to empty
  and refilling. In a long session the page may hold a little more memory on average, but never more than today's
  limits allow.
- One older test (`server/sources/tail.test.ts`) sometimes fails at random, on `main` too.

## Out of scope

- The other upstream items (the remote-login brake, secret masking, the hook key) and the sign-out-list follow-up:
  later jobs.
- Upstream's drawing-speed work (a separate furniture layer): listed as "maybe later".
- No release in this job.
