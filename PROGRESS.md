# EIDETIC ship progress

Android gate: this repo has no Android target (no Gradle project or manifest), so there is nothing to build or install.

## 2026-12-02 (restart round)
- Baseline: typecheck clean, 294 tests pass, `pnpm build` (both desks) passes; Postgres integration tests (4 files) pass against embedded Postgres 16 on :54329.
- API request bodies are bounded: at most 32 record attributes (keys 1-64 chars), 50 purposes per enrollment, 50 datasets per purpose, 3 legal bases and 4 roles per purpose. A 1MB body can no longer carry tens of thousands of keys into storage, sealing and the audit log. Test in `hardening.test.ts`; `docs/openapi.json` regenerated.
- `scripts/prod-boot-check.sh` passes against a UTF8 Postgres 16 (refuses demo mode, refuses without DATABASE_URL, boots with demoMode false).
- Audit log: added a regression test that a log with its newest entries cut off, a deleted middle entry, or reordered entries fails verification (`packages/audit/src/audit.test.ts`). Full suite: 296 tests pass, typecheck and `pnpm build` clean. Android gate: no Android target in this repo.
- Policy: unit test that expired consent is denied with CONSENT_EXPIRED before any match (`packages/policy/src/policy.test.ts`).
