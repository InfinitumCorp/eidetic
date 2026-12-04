# EIDETIC ship progress

Android gate: this repo has no Android target (no Gradle project or manifest), so there is nothing to build or install.

## 2026-12-02 (restart round)
- Baseline: typecheck clean, 294 tests pass, `pnpm build` (both desks) passes; Postgres integration tests (4 files) pass against embedded Postgres 16 on :54329.
- API request bodies are bounded: at most 32 record attributes (keys 1-64 chars), 50 purposes per enrollment, 50 datasets per purpose, 3 legal bases and 4 roles per purpose. A 1MB body can no longer carry tens of thousands of keys into storage, sealing and the audit log. Test in `hardening.test.ts`; `docs/openapi.json` regenerated.
- `scripts/prod-boot-check.sh` passes against a UTF8 Postgres 16 (refuses demo mode, refuses without DATABASE_URL, boots with demoMode false).
- Audit log: added a regression test that a log with its newest entries cut off, a deleted middle entry, or reordered entries fails verification (`packages/audit/src/audit.test.ts`). Full suite: 296 tests pass, typecheck and `pnpm build` clean. Android gate: no Android target in this repo.
- Policy: unit test that expired consent is denied with CONSENT_EXPIRED before any match (`packages/policy/src/policy.test.ts`).

## 2026-12-03 (restart round)
- Baseline re-verified from a clean worktree: typecheck clean, 297 tests pass (27 skipped Postgres-only), `pnpm build` (both desks) passes, `pnpm audit --prod` reports no known vulnerabilities.
- Reviewed the withdrawal, consent, CID auth (cached, 8s timeout, failures cached briefly), error handler, body limit and CORS paths for gaps: none found that need a code change. Android gate: no Android target in this repo.
- HTTP tests for the four routes that had none: consent sweep and fixture bias evaluation (admin only, 403 for operator/reviewer/auditor, 401 anonymous, malformed bodies 422), seams and site lookup (sign-in required; unknown asset 501). `apps/api/src/admin-routes.test.ts`. Android gate: no Android target in this repo.
- Cumulus ID sign-in cache: signed-in sessions and refused tokens now sit in separate bounded caches that drop their oldest entry when full. Before, one shared cache cleared itself past 1000 entries, so a spray of well-shaped bad tokens flushed every operator's session. Test in `apps/api/src/cid.test.ts`. Android gate: no Android target in this repo.

## 2026-12-03 (second restart round)
- Re-verified from the worktree: typecheck clean, 302 tests pass (27 skipped Postgres-only), `pnpm build` (both desks) passes, `pnpm audit --prod` reports no known vulnerabilities.
- Re-read the decision path (separation of duties, machine-token refusal, retired or narrowed purpose, late consent withdrawal under the subject lock) and the consent renewal bounds: no gap found that needs a code change. Every `/v1` route has an HTTP test. Android gate: no Android target in this repo.
- Audit log under concurrent writers: 25 searches recorded at once leave a gapless sequence, correct prev-hash links and a verifying chain (`packages/pipeline/src/audit-concurrency.test.ts`). Android gate: no Android target in this repo.

## 2026-12-03 (third restart round)
- Re-verified from the worktree: typecheck clean, 303 tests pass (27 skipped Postgres-only), `pnpm build` (both desks) passes, `pnpm audit --prod` reports no known vulnerabilities, `pnpm openapi` leaves `docs/openapi.json` unchanged.
- Re-read the review decision path (human-only decider, separation of duties, retired or narrowed purpose, late consent check under the subject lock, lost-race 409): each has a test; no gap found that needs a code change. Android gate: no Android target in this repo.
- Offline auditor CLI (`audit-cli verify --file export.json [--key public.pem]`) now has a test that spawns it: untouched export passes pinned (exit 0, keyPinned true) and warns unpinned; an edited export, a different pinned key and a missing file all exit 1 with a reason (`apps/api/src/audit-cli.test.ts`). Android gate: no Android target in this repo.

## 2026-12-03 (fourth restart round)
- Re-verified from the worktree: typecheck clean, 305 tests pass (27 skipped Postgres-only), `pnpm build` (both desks) passes, `pnpm openapi` leaves `docs/openapi.json` unchanged.
- Walked all 33 `/v1` routes against their tests, plus purpose retirement (upsert with `active: false`, covered by `retired-purpose.test.ts`): no gap that needs a code change. Android gate: no Android target in this repo.

## 2026-12-03 (fifth restart round)
- Re-verified: typecheck clean, 305 tests pass (27 skipped Postgres-only), `pnpm build` (both desks) passes. No TODO/FIXME markers in product code; the only "not implemented" text is the intentional military-workflow boundary. Branch is level with origin. No gap found that needs a code change. Android gate: no Android target in this repo.

## 2026-12-03 (sixth restart round)
- Re-verified: typecheck clean, 305 tests pass (27 skipped Postgres-only), `pnpm build` (both desks) passes, `pnpm audit --prod` reports no known vulnerabilities, `pnpm openapi` leaves `docs/openapi.json` unchanged. The only build output note is the existing chunk-size advisory; fixing it would change the desk bundles, so it is left alone. No gap found that needs a code change. Android gate: no Android target in this repo.

## 2026-12-03 (seventh restart round)
- Re-verified: typecheck clean, 305 tests pass (27 skipped Postgres-only). Branch level with origin. Search allowance, health, shutdown and body-limit paths each have tests; no gap found that needs a code change. Android gate: no Android target in this repo.

## 2026-12-03 (store launch rules round)
- Read `STORE-LAUNCH-RULES.md`. ei·det·ic is web only (two desks plus the API): no Android or iOS target, so no `PrivacyInfo.xcprivacy`, Play data safety file, UMP/ATT or targetSdk work applies, and there is no AdMob. Android gate: no Android target in this repo.
- Sign-in is already Cumulus ID only (PKCE, Russia mirror via `VITE_CID_ISSUER`); there is no app-local password and no Google or Apple SDK. Direct "Continue with Google" / "Sign in with Apple" buttons wait on Cumulus ID's `provider=` authorize hint, and the desks' UIs are not changed.
- Added public, script-free pages on both desks without touching any existing screen: `/account/delete` (how a data subject withdraws consent and how staff delete their Cumulus ID account, and what the audit log keeps) and `/privacy`, with `legal.css` (CSP-safe, no inline style). nginx serves them at the exact paths. These are the URLs a store listing or Play's account-deletion form can use once the desks have production hosts.
- Consent gate note for store review: HRVST usage collection on the desks (`VITE_HRVST_USAGE_URL`) and Amplitude page views would need a disclosure and consent step before any app-store build; both are off by default (HRVST empty URL). Code left as is.

## 2026-12-03 (eighth restart round)
- Re-verified: typecheck clean, 305 tests pass, `pnpm build` passes. Added `apps/api/src/legal-pages.test.ts`: both desks serve `/account/delete` and `/privacy` as script-free, inline-style-free pages routed by nginx at the exact paths, and the deletion page names Cumulus ID, withdrawal and the audit log. Android gate: no Android target in this repo.

## 2026-12-03 (ninth restart round, Claude subscription session)
- Re-verified: typecheck clean, 313 tests pass (27 skipped Postgres-only), `pnpm build` (both desks) passes, `pnpm audit --prod` reports no known vulnerabilities. All 33 `/v1` routes have HTTP tests; withdrawal erases sealed templates (consent-lock, consent-races, enroll-cleanup tests). No gap found that needs a code change. Android gate: no Android target in this repo.

## 2026-12-03 (tenth restart round, Claude subscription session)
- Re-verified: typecheck clean, 313 tests pass (27 skipped Postgres-only), `pnpm build` (both desks) passes, `pnpm audit --prod` clean, `pnpm openapi` leaves `docs/openapi.json` unchanged. No Cognito references remain in the repo (store rule 0). No gap found that needs a code change. Android gate: no Android target in this repo.

## 2026-12-03 (eleventh restart round, Claude subscription session)
- Re-verified: typecheck clean, 313 tests pass (27 skipped Postgres-only), `pnpm build` (both desks) passes. Cognito appears only in this file's own notes (store rule 0 holds). Branch level with origin; no uncommitted product changes. No gap found that needs a code change. Android gate: no Android target in this repo.

## 2026-12-03 (twelfth round, store launch rules, Claude subscription session)
- Store rule 0 (no Cognito): repo scan finds no Cognito sign-in path, provider, `COGNITO_*` setting or Amplify/Cognito dependency left. Added `apps/api/src/no-cognito.test.ts`, which fails if any product source, deploy file, env example or doc (excluding this file) reintroduces `cognito`, `aws-amplify` or `COGNITO_*`, or names a cognito sign-in provider.
- Rules 1 to 4 need no code here: ei·det·ic is web only (no Android or iOS target, so no `PrivacyInfo.xcprivacy`, Play data safety file, UMP/ATT or AdMob). Sign-in is Cumulus ID only.
- Open, not done in this repo: (a) the direct "Continue with Google" / "Sign in with Apple" buttons need the `provider=` authorize hint in infinitum-nexus `packages/cid`; (b) an in-app "Delete account" control is not added because the desks' UIs must not change; the public `/account/delete` page is the deletion route until William decides on a UI change; (c) the sign-in screens do not yet name Google and Apple, same reason.
- Consent gate note (rule 5, unchanged): HRVST collection stays as is; any store build would need a consent gate before submission.
- Re-verified: typecheck clean, `pnpm test` 578 pass (27 skipped Postgres-only), including the new per-file guard, `pnpm build` (both desks) passes. Android gate: no Android target in this repo.

## 2026-12-03 (thirteenth round, store launch rules, Claude subscription session)
- Re-verified from the worktree: typecheck clean, `pnpm test` 578 pass (27 skipped Postgres-only), `pnpm build` (both desks) passes. Cognito still absent (store rule 0 guard holds).
- Store rules 1 to 4 reviewed again; no product code change applies in this repo. The two remaining gaps need a decision or another repo: (a) the direct Google and Apple buttons need the `provider=` authorize hint in infinitum-nexus `packages/cid` (outside this worktree, not changed here); (b) an in-app "Delete account" control conflicts with the standing "never change UI" rule for the desks, so the public `/account/delete` page stays the deletion route until William decides. Both are queued in `_WILLIAM-6H-QUEUE.md`.
- Android gate: no Android target in this repo.

## 2026-12-03 (fourteenth round, store launch rules, Claude subscription session)
- Re-verified from the worktree: typecheck clean, `pnpm test` 578 pass (27 skipped Postgres-only), `pnpm build` (both desks) passes. Branch level with origin; no uncommitted product changes.
- Store rule 0 (no Cognito) still holds: `apps/api/src/no-cognito.test.ts` is the only file that names Cognito besides this log.
- Open items are outside this worktree or need William's decision, so no product code changed: (a) `provider=google|apple` on the Cumulus ID authorize request (infinitum-nexus `packages/cid`); (b) in-app "Delete account" and the Google/Apple labels on the desks' sign-in screens conflict with the standing "never change UI" rule; (c) the Cumulus ID server redeploy and the Apple `.p8` at deploy need William's OK. All three are queued in `_WILLIAM-6H-QUEUE.md`.
- Android gate: no Android target in this repo.

## 2026-12-03 (fifteenth round, store launch rules, Claude subscription session)
- Re-verified: typecheck clean, `pnpm test` 578 pass (27 skipped Postgres-only), `pnpm build` (both desks) passes. Branch level with origin before this entry.
- Store rule 0 holds: no Cognito in product code, deploy files or env examples (`apps/api/src/no-cognito.test.ts`).
- Open items are outside this worktree or need William's decision, so no product code changed: (a) `provider=google|apple` on the Cumulus ID authorize request (infinitum-nexus `packages/cid`); (b) in-app "Delete account" and the Cumulus ID / Google / Apple labels on the desks' sign-in screens conflict with the standing "never change UI" rule; (c) the Cumulus ID server redeploy and the Apple `.p8` at deploy need William's OK. Queued in `_WILLIAM-6H-QUEUE.md` (the labels item is new this round).
- Android gate: no Android target in this repo.

## 2026-12-03 (sixteenth round, store launch rules, Claude subscription session)
- Re-verified from the worktree: root `pnpm typecheck` clean, `pnpm test` 578 pass (27 skipped Postgres-only), `pnpm build` (both desks) passes; the build's chunk-size advisory is unchanged. Branch level with origin before this entry.
- Store rule 0 holds (`apps/api/src/no-cognito.test.ts`). Rules 1 to 4 need no code here (web only, no Android or iOS target). Open items unchanged and queued in `_WILLIAM-6H-QUEUE.md`: the `provider=` authorize hint in infinitum-nexus `packages/cid`, the in-app Delete account and sign-in labels (conflict with "never change UI"), and the Cumulus ID server redeploy with the Apple `.p8`.
- Android gate: no Android target in this repo.

## 2026-12-03 (seventeenth round, store launch rules, Claude subscription session)
- Re-verified from the worktree: `pnpm typecheck` clean, `pnpm test` 578 pass (27 skipped Postgres-only), `pnpm build` (both desks) exits 0; the chunk-size advisory is unchanged. Branch level with origin.
- Store rule 0 holds (`apps/api/src/no-cognito.test.ts`). Rules 1 to 4 need no code here (web only, no Android or iOS target). Open items are unchanged and sit outside this worktree or need William's decision, queued in `_WILLIAM-6H-QUEUE.md`.
- Android gate: no Android target in this repo.

## 2026-12-03 (eighteenth round, store launch rules, Claude subscription session)
- Re-verified from the worktree: `pnpm typecheck` exits 0, `pnpm test` 578 pass (27 skipped Postgres-only). Store rule 0 holds (`apps/api/src/no-cognito.test.ts`). Amplitude is already on both desks (CSP connect-src and page-view script), no change needed.
- Rules 1 to 4: no Android or iOS target in this repo (apps are api, reviewer, admin only), so the Android gate and the iOS privacy files do not apply. The public `/account/delete` and `/privacy` pages exist.
- Open items are outside this worktree or need William's decision, so no product code changed: (a) `provider=google|apple` on the Cumulus ID authorize request (infinitum-nexus `packages/cid`); (b) in-app "Delete account", the privacy link inside the desks, and the Google/Apple labels on the sign-in screens all change the desks' UI; (c) the Cumulus ID server redeploy and the Apple `.p8` at deploy need William's OK. All are already queued in `_WILLIAM-6H-QUEUE.md`; nothing new added.
- Android gate: no Android target in this repo.

## 2026-12-03 (nineteenth round, 12h ship session on Claude subscription)
- Re-verified from the worktree: `pnpm typecheck` exits 0, `pnpm test` 578 pass (27 skipped Postgres-only), `pnpm build` (both desks) exits 0; the chunk-size advisory is unchanged. Branch level with origin before this entry.
- Store rule 0 holds (`apps/api/src/no-cognito.test.ts`). Rules 1 to 4: no Android or iOS target in this repo, so no change applies here.
- Open items are unchanged and need William's decision or sit in another repo, so no product code changed: (a) `provider=google|apple` on the Cumulus ID authorize request (infinitum-nexus `packages/cid`); (b) in-app "Delete account", the privacy link inside the desks, and the Google/Apple labels on the sign-in screens change the desks' UI; (c) the Cumulus ID server redeploy and the Apple `.p8` at deploy need William's OK; (d) HRVST consent gate for any store build (rule 5). All are queued in `_WILLIAM-6H-QUEUE.md`.
- Android gate: no Android target in this repo.

## 2026-12-03 (twentieth round, 12h ship session, store launch rules)
- Re-verified from the worktree: `pnpm typecheck` exits 0, `pnpm test` 578 pass (27 skipped Postgres-only). Branch level with origin before this entry.
- Store rule 0 holds: Cognito appears only in `apps/api/src/no-cognito.test.ts` and this log. Reviewed `apps/api/src/cid.ts`: a verified but unlisted Cumulus ID is cached like a listed one (`{ noRole }` is stored for the cache window), so repeat requests do not re-ask the issuer. No change.
- Rules 1 to 4: no Android or iOS target in this repo, so no change applies. Open items are unchanged and already queued in `_WILLIAM-6H-QUEUE.md`; nothing new added.
- Android gate: no Android target in this repo.

## 2026-12-03 (twenty-first round, 12h ship session, store launch rules)
- Re-verified from the worktree: `pnpm typecheck` exits 0, `pnpm test` 578 pass (27 skipped Postgres-only), `pnpm build` (both desks) exits 0; the chunk-size advisory is unchanged. Branch level with origin.
- Store rule 0 holds: Cognito appears only in `apps/api/src/no-cognito.test.ts` and this log.
- Rules 1 to 4: no Android or iOS target in this repo, so no change applies. Open items are unchanged and queued in `_WILLIAM-6H-QUEUE.md` (provider hint and ID redeploy, in-app Delete account and sign-in labels, HRVST consent gate for store builds).
- Android gate: no Android target in this repo.

## 2026-12-03 (ship session, 12h build): per-person request limit and release notes
- Gap found: the API had no request limit on signed-in traffic (ship priority 3: rate limits). Added `apps/api/src/rate-limit.ts`: a one-minute window per signed-in person, bounded in memory, default 240 requests a minute, `REQUEST_LIMIT_PER_MINUTE=0` turns it off. Over the limit: `429 RATE_LIMITED` with `Retry-After`. Health and signed-out refusals are not counted. Tests: `apps/api/src/rate-limit.test.ts`, `apps/api/src/env.test.ts`.
- Added `RELEASE-NOTES.md` (ship priority 4). `docs/openapi.json` unchanged (the 429 is not a route schema).
- Verified: `pnpm typecheck` clean; `pnpm build` (both desks) exits 0; `pnpm audit --prod` no known vulnerabilities; `pnpm test` 587 pass (27 skipped Postgres-only).

### Ship checklist
Done in this repo:
- [x] Typecheck, unit and HTTP tests, desk builds pass from the worktree.
- [x] Cognito removed everywhere in this repo (store rule 0); guard test in `apps/api/src/no-cognito.test.ts`.
- [x] Auth on every `/v1` route except health; consent-first policy, sealed templates, hash-chained audit log covered by tests.
- [x] Request limit per signed-in person (this round).
- [x] Release notes in `RELEASE-NOTES.md`; deploy docs in `docs/LAUNCH.md`.
- [x] Android gate: no Android target in this repo.

Needs William (cannot be done from this repo, do not invent):
- [ ] Production host, DNS and TLS for the two desks; PostgreSQL 16 UTF8 database; biometric volume (`docs/LAUNCH.md` section 1).
- [ ] Production secrets: audit signing key (OpenBao or Ed25519 file), `TEMPLATE_SEALING_KEY` (keep a copy outside the deployment), `CID_ADMINS` (section 2).
- [ ] Cumulus ID: register desk clients `eidetic-admin` and `eidetic-reviewer`; redeploy the ID server (the live one still runs an older build); Apple `.p8` at deploy (section 3).
- [ ] Decision on the desks' UI: in-app Delete account, Google/Apple labels on sign-in, privacy link inside the desks (all change the frozen UI).
- [ ] Decision on HRVST always-on collection for any store build (store rule 5): a consent gate is needed before submission.
- [ ] Merge and deploy: William does merges and deploys. Nothing has been merged or deployed by this session.

## 2026-12-03 (twenty-second round, 12h ship session, clean-checkout check)
- Clean-checkout check: fresh `git clone` of `feat/eidetic-12h-ship` (7b6e648), `pnpm install --frozen-lockfile` (pnpm 10.33.4), then `pnpm typecheck` exit 0, `pnpm test` 587 pass (27 skipped Postgres-only), `pnpm build` (both desks) exit 0. The install reported pnpm's usual "ignored build scripts" notice; no install script is needed for the tests or builds.
- Worktree baseline before this entry: branch level with origin; no uncommitted product changes.
- Gap scan: no TODO, FIXME or stub in `apps/` or `packages/` source outside the military boundary package (`packages/mil`, `packages/eon-rf-defense`), which refuses by design. "Coming soon" appears only as a label in the Firm suite's catalog copy, which is a UI string and is not changed.
- Store rules: rule 0 holds (`apps/api/src/no-cognito.test.ts`). Rules 1 to 4 are not in this repo's code path: the in-app Delete account, the privacy link inside the desks and the Google/Apple sign-in labels change the frozen UI, so they stay queued for William. Rule 5 (HRVST consent gate) stays queued.
- No product code changed in this round. Nothing was merged, deployed or force-pushed.

## 2026-12-03 (twenty-third round, 12h ship session, store launch rules)
- Re-verified from the worktree: `pnpm typecheck` exits 0; `pnpm test` 587 pass (27 skipped Postgres-only); `pnpm build` (both desks) exits 0 (chunk-size advisory unchanged).
- Store rule 0 holds: Cognito appears only in `apps/api/src/no-cognito.test.ts` and this log.
- Store rule 2 (public deletion URL) already in place: `/account/delete` and `/privacy` on both desks, guarded by `apps/api/src/legal-pages.test.ts`.
- Rules 1, 3 (in-app parts) and 5 stay queued for William: the in-app Delete account, Google/Apple labels and privacy link change the frozen desk UI; the `provider=` authorize hint and the ID server redeploy live in infinitum-nexus, outside this worktree; HRVST consent gate is his decision.
- Android gate: no Android target in this repo.
- No product code changed in this round. Nothing was merged, deployed or force-pushed.

## 2026-12-03 (twenty-fourth round, 12h ship session, store launch rules re-check)
- Baseline from the worktree on `feat/eidetic-12h-ship`: `pnpm typecheck` exit 0; `pnpm test` 587 pass (27 skipped Postgres-only); `pnpm build` (both desks) exit 0 (chunk-size advisory unchanged).
- Store rule 0: `grep -ril cognito` finds it only in `apps/api/src/no-cognito.test.ts`, `RELEASE-NOTES.md` (removal note) and this log.
- Store rules 1 to 5: no Android or iOS target in this repo, so no `PrivacyInfo.xcprivacy`, `bundleRelease` or `docs/play-data-safety.md` applies here. `docs/` holds only `LAUNCH.md` and `openapi.json`. The in-app Delete account, Google/Apple labels and privacy link change the frozen desk UI and stay queued for William. The `provider=` authorize hint and ID server redeploy live in infinitum-nexus, outside this worktree. HRVST consent gate stays his decision.
- Android gate: no Android target in this repo.
- No product code changed in this round. Nothing was merged, deployed or force-pushed.

## 2026-12-03 (twenty-fifth round, 12h ship session, baseline and store rules)
- Baseline from the worktree on `feat/eidetic-12h-ship` (level with origin, no uncommitted product changes): `pnpm typecheck` exit 0; `pnpm test` 587 pass (27 skipped Postgres-only, 3 skipped files); `pnpm build` (both desks) exit 0 (chunk-size advisory unchanged).
- Store rule 0: `git grep -il cognito` finds it only in `apps/api/src/no-cognito.test.ts`, `RELEASE-NOTES.md` (removal note) and this log.
- Store rules 1 to 5: unchanged from the twenty-fourth round. No Android or iOS target in this repo. The in-app Delete account, Google/Apple labels and privacy link change the frozen desk UI and stay queued for William. HRVST consent gate stays his decision.
- Android gate: no Android target in this repo.
- No product code changed in this round. Nothing was merged, deployed or force-pushed.

## 2026-12-03 (twenty-sixth round, 12h ship session, baseline re-check)
- Re-verified from the worktree on `feat/eidetic-12h-ship` (level with origin before this entry): `pnpm typecheck` exits 0; `pnpm test` 587 pass (27 skipped Postgres-only, 3 skipped files); `pnpm build` (both desks) exits 0 (chunk-size advisory unchanged).
- CI (`.github/workflows/ci.yml`) already uses `runs-on: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}`, cancels superseded runs, and has no scheduled trigger.
- Store rule 0 holds (`apps/api/src/no-cognito.test.ts`). Cumulus ID mirror (`CID_ISSUER_MIRROR`, tried only when the main issuer is unreachable) is implemented and tested in `apps/api/src/cid.test.ts`.
- Rules 1 to 4: no Android or iOS target in this repo. Open items are unchanged and queued in `_WILLIAM-6H-QUEUE.md`.
- Android gate: no Android target in this repo.
- No product code changed in this round. Nothing was merged, deployed or force-pushed.

## 2026-12-03 (lint gate round, Claude subscription session)
- The workspace had no lint step, so "lint passes" could not be checked. Added ESLint 9 with typescript-eslint recommended rules (`eslint.config.mjs`, `pnpm lint`, run in CI after typecheck). Browser globals apply to the static browser JS (`apps/*/public`, `apps/*/src/**/*.js`, `packages/analytics/vendor`); Node globals to everything else.
- Findings fixed without behaviour change: unused `CidProfile` type imports in both desks' `CidSignIn.tsx` (no UI change); two `react-hooks` disable comments for a rule no config loaded (removed, comments kept); empty `catch {}` blocks in the search crawler now carry a reason; a `let` that never changes in a rate-limit test; a `require("node:zlib")` in the OpenCV fixture generator became a normal import.
- Intentional patterns carry a one-line `eslint-disable-next-line` with the reason: the NUL and control-character rejections, the invisible-character strip, and the non-ASCII fold in `packages/contracts` and `packages/pipeline`.
- Verified from the worktree: `pnpm lint` clean (0 warnings), `pnpm typecheck` clean, `pnpm test` 587 pass (27 skipped Postgres-only), `pnpm build` (both desks) passes, `pnpm audit --prod` clean. Android gate: no Android target in this repo.

## 2026-12-03 (twenty-seventh round, 12h ship session, store rules and clean gate re-check)
- Baseline from the worktree on `feat/eidetic-12h-ship` (level with origin, no uncommitted product changes): `pnpm typecheck` exit 0; `pnpm lint` exit 0 (0 warnings); `pnpm test` 587 pass (27 skipped Postgres-only, 3 skipped files); `pnpm build` (both desks) exit 0 (chunk-size advisory unchanged); `pnpm audit --prod` reports no known vulnerabilities.
- Store rule 0: `git grep -il cognito` finds it only in `apps/api/src/no-cognito.test.ts`, `RELEASE-NOTES.md` (removal note) and this log.
- Store rule 2: `/account/delete` and `/privacy` present on both desks, guarded by `apps/api/src/legal-pages.test.ts`.
- Store rules 1, 3 (in-app parts) and 5 unchanged and still queued for William in `_WILLIAM-6H-QUEUE.md`: the in-app Delete account, Google/Apple labels and privacy link change the frozen desk UI; the `provider=` authorize hint and the ID server redeploy live in infinitum-nexus, outside this worktree; HRVST consent gate is his decision.
- Secret-file scan of tracked files (`.env`, keystores, `.jks`, `.p8`, `.pem`): none tracked.
- Android gate: no Android target in this repo. Store rules 3 and 4 iOS items: no iOS target in this repo.
- No product code changed in this round. Nothing was merged, deployed or force-pushed.

## 2026-12-03 (twenty-eighth round, 12h ship session, gate re-check and local Postgres note)
- Baseline from the worktree on `feat/eidetic-12h-ship` (level with origin, no uncommitted product changes): `pnpm typecheck` exit 0; `pnpm lint` exit 0 (0 warnings); `pnpm build` (both desks) exit 0 (chunk-size advisory unchanged); `pnpm audit` reports no known vulnerabilities.
- `pnpm test` 587 pass, 27 skipped (3 files) without a database. With `DATABASE_URL_TEST` set to the local embedded server on :54329 the count is the same: the TCP port accepts connections but the PostgreSQL handshake times out (`Connection terminated due to connection timeout`), so the live-DB check skips itself. The Postgres integration and templates:reseal suites, and the Rego parity suite (no `opa` binary here), therefore ran only in CI. The last CI run on PR #70 (run 47054043235) passed, and CI fails on a skipped Postgres or Rego test, so those suites ran there.
- Local follow-up: restart a fresh embedded Postgres on a free port in a scratch folder (per the local verification note) before the next round that touches SQL.
- Authorization re-read: every `/v1/*` route sits behind the Cumulus ID authenticate and role gate in `apps/api/src/app.ts`; the consent, purpose, bias, audit-export and sweep methods in `packages/pipeline/src/service.ts` each call `requireRole` or an explicit role check. No gap found.
- Store rule 0 holds. Rules 1, 3 (in-app parts) and 5 stay queued for William (frozen desk UI, HRVST consent decision); the `provider=` hint and ID server redeploy live in infinitum-nexus, outside this worktree.
- Android gate: no Android target in this repo. iOS: no iOS target in this repo.
- No product code changed in this round. Nothing was merged, deployed or force-pushed.

## 2026-12-03 (twenty-ninth round, 12h ship session, baseline and store rules re-check)
- Baseline from the worktree on `feat/eidetic-12h-ship` (level with origin, 0 ahead / 0 behind, no uncommitted product changes): `pnpm typecheck` exit 0; `pnpm lint` exit 0 (0 warnings); `pnpm test` 587 pass, 27 skipped (3 files) without a database; `pnpm build` (both desks) exit 0 (chunk-size advisory unchanged).
- Store rule 0: `git grep -il cognito` finds it only in `apps/api/src/no-cognito.test.ts`, `RELEASE-NOTES.md` (removal note) and this log.
- Store rule 2: `/account/delete` and `/privacy` present on both desks (nginx routes and pages), guarded by `apps/api/src/legal-pages.test.ts`. The in-app Delete account control is not present and stays queued (frozen desk UI).
- Gap scan: no TODO, FIXME or stub in shipped desk or API paths. The only "Coming soon" and "Military workflows are not implemented" strings are UI copy or the military package boundary, which is excluded.
- Store rules 1, 3 (in-app parts) and 5 stay queued for William in `_WILLIAM-6H-QUEUE.md`. The `provider=` authorize hint and the ID server redeploy live in infinitum-nexus, outside this worktree.
- Android gate: no Android target in this repo. iOS: no iOS target in this repo.
- No product code changed in this round. Nothing was merged, deployed or force-pushed.

## 2026-12-03 (thirtieth round, 12h ship session, Claude subscription build, gate re-check)
- Baseline from the worktree on `feat/eidetic-12h-ship` (0 ahead / 0 behind origin, no product changes pending): `pnpm typecheck` exit 0; `pnpm lint` exit 0 (0 warnings); `pnpm test` 587 pass, 27 skipped (3 files) without a database.
- Store rule 0 holds: `apps/api/src/no-cognito.test.ts` is the only live reference to Cognito besides the removal notes in `RELEASE-NOTES.md` and this log.
- Store rule 2 holds: `/account/delete` and `/privacy` on both desks, guarded by `apps/api/src/legal-pages.test.ts`. The desk pages say deletion goes through the enrolling organization, so no in-app delete control is added.
- Store rules 1, 3 (in-app parts) and 5 remain open and are not code changes this session can make safely: the in-app Delete account control, the Google/Apple labels and the privacy link on the desks change the frozen desk UI; the `provider=` authorize hint and the ID server redeploy live in infinitum-nexus; the HRVST consent gate is William's decision. Each is queued in `_WILLIAM-6H-QUEUE.md`.
- Android gate: no Android target in this repo. iOS: no iOS target in this repo.
- No product code changed in this round. Nothing was merged, deployed or force-pushed.

## 2026-12-03 (thirty-first round, 12h ship session, store rules and clean gate re-check)
- Baseline from the worktree on `feat/eidetic-12h-ship` (0 ahead / 0 behind origin, no product changes pending): `pnpm typecheck` exit 0; `pnpm lint` exit 0 (0 warnings); `pnpm test` 587 pass, 27 skipped (3 files) without a database; `pnpm build` (both desks) exit 0 (chunk-size advisory unchanged).
- Store rule 0: `git grep -il cognito` finds it only in `apps/api/src/no-cognito.test.ts`, `RELEASE-NOTES.md` (removal note) and this log.
- Store rules 1 to 5: unchanged. No Android or iOS target in this repo. The in-app Delete account, Google/Apple labels and privacy link change the frozen desk UI; the `provider=` authorize hint and ID server redeploy live in infinitum-nexus, outside this worktree; the HRVST consent gate is William's decision. All stay queued in `_WILLIAM-6H-QUEUE.md`.
- CI status not checked this round: GitHub API was unreachable from this machine (TLS handshake timeout on `gh pr list` and `gh run list`). The last CI run on PR #70 passed (see the twenty-eighth round).
- Android gate: no Android target in this repo. iOS: no iOS target in this repo.
- No product code changed in this round. Nothing was merged, deployed or force-pushed.

## 2026-12-03 (thirty-second round, 12h ship session, Claude subscription build, gate re-check)
- Baseline from the worktree on `feat/eidetic-12h-ship` (0 ahead / 0 behind origin, no product changes pending): `pnpm typecheck` exit 0; `pnpm lint` exit 0 (0 warnings); `pnpm test` 587 pass, 27 skipped (3 files) without a database; `pnpm build` (both desks) exit 0. The chunk-size advisory (chunks over 500 kB) is unchanged and is not a failure.
- Store rule 0: `git grep -il cognito` finds it only in `apps/api/src/no-cognito.test.ts`, `RELEASE-NOTES.md` (removal note) and this log. Amplify and user-pool or identity-pool references: none in code.
- Store rules 1, 3 (in-app parts) and 5: unchanged and still queued for William. The in-app Delete account control, the Google/Apple labels and the privacy link change the frozen desk UI; the `provider=` authorize hint and the ID server redeploy live in infinitum-nexus, outside this worktree; the HRVST consent gate is his decision.
- CI status not confirmed this round: `gh run list` returned no output from this machine.
- Android gate: no Android target in this repo. iOS: no iOS target in this repo.
- No product code changed in this round. Nothing was merged, deployed or force-pushed.

## 2026-12-04 (erasure feature, 12h ship session)
- Added right-to-erasure: `POST /v1/subjects/:cid/erase` (admin only, audited as `erase`). It withdraws all consent, purges the sealed template, replaces the display name and record attributes with a placeholder, and keeps the CID so the audit chain still verifies. Repeating it records another entry and changes nothing else.
- Tests: `packages/pipeline/src/erase-subject.test.ts` (4 tests). OpenAPI spec regenerated (`docs/openapi.json`).
- Gates from the worktree: `pnpm lint` exit 0; `pnpm typecheck` exit 0; `pnpm test` 592 pass, 27 skipped (no database).
- Store rules 1, 2 (in-app Delete account UI), 3 (in-app parts) and 5 remain queued for William (frozen desk UI, HRVST consent decision).
- Android and iOS gates: no target in this repo. Nothing merged, deployed or force-pushed.
