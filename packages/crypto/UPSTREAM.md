# Vendored: inf512-v1 reference library

- Upstream repository: `InfinitumCorp/infinitum-crypto`, branch `feat/inf512-v1`
- Upstream commit: `6d7b7751354059ee594cf3635e9cdf07780da371`
- Vendored: 2026-12-05
- Package here: `@eidetic/crypto` (workspace package so the monorepo resolves it directly; there is no npm publish)

## What was copied, byte-identical

| Upstream | Here |
| --- | --- |
| `src/format.ts` | `src/format.ts` |
| `src/node.ts` | `src/node.ts` |
| `src/web.ts` | `src/web.ts` |
| `src/index.ts` | `src/index.ts` |
| `vectors/inf512-v1.json` | `vectors/inf512-v1.json` |

`README.md` and `SECURITY-ENCRYPTION.md` are copied from upstream as reference
documentation for this directory; ei·det·ic™'s own scope statement lives in the
repository root `SECURITY-ENCRYPTION.md`.

## Rules

The library is **unmodified**. The envelope format is frozen and the vectors in
`vectors/inf512-v1.json` are the contract. Do not edit anything under `src/`;
change the upstream repo, bump the commit recorded above, and re-copy. All
integration glue lives outside this package:

- master-key loading: `apps/api/src/crypto/master-key.ts`
- field cipher (record columns): `apps/api/src/pg/cipher.ts`
- template sealing: `packages/matcher/src/sealed-store.ts`
