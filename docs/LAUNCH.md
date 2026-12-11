# Launch checklist

What has to be true before ei·det·ic takes real people. Each item says who does it.

## 1. Infrastructure (William)

- [ ] Pick the host for three containers: `api`, `reviewer`, `admin`. Build each from its Dockerfile.
- [ ] Provision PostgreSQL 16 with a UTF8 database (`createdb -E UTF8 -T template0 ...`; the official Docker image already is). The API runs its migrations at startup, and outside demo mode it refuses to start on any other encoding: names and notes in Arabic, Chinese or with emoji could not be stored.
- [ ] Create a private volume for `BIOMETRIC_STORE_PATH`. Only the API container mounts it. The API runs as the unprivileged `node` user (uid 1000): a named Docker volume picks up that owner on first use, a bind-mounted host directory must be writable by uid 1000.
- [ ] Give the API container at least 10 seconds to stop (the Docker default). On `docker stop` it finishes in-flight requests, so their audit entries commit, then closes its database connections.
- [ ] Set up DNS and TLS for the two desk hostnames. The desks proxy `/v1/` to the API, so the API needs no public hostname.
- [ ] Allow the purpose desk's production origin on the revenue worker (`VITE_REVENUE_URL`) for CORS. Until it does, **Plan and billing** shows "Plans could not be loaded." The rest of the desk works without it.

## 2. Secrets and settings (William)

Start from `deploy/production.env.example`. Never commit real values.

- [ ] `DEMO_MODE=false`. The image sets `NODE_ENV=production` and refuses to start in demo mode.
- [ ] Audit signing: OpenBao Transit (`AUDIT_SIGNER=openbao`, plus `OPENBAO_ADDR`, `OPENBAO_TOKEN` and `OPENBAO_TRANSIT_KEY`), or an Ed25519 key file (`openssl genpkey -algorithm ed25519`). The API refuses to start without one. Do not rotate the OpenBao Transit key once the log has entries: the log verifies against one key version (`OPENBAO_TRANSIT_KEY_VERSION` pins it). With OpenBao set, `pnpm audit:public-key` must print a PEM key before go-live; it is the first live check that the API can read the Transit key.
- [ ] Template sealing: `TEMPLATE_SEALING_KEY` (`openssl rand -base64 32`), or `TEMPLATE_SEALING_KEY_PATH` pointing at a mounted secret holding it. Biometric templates are encrypted at rest with it. The API refuses to start without one. Keep a copy outside the deployment: without the key no stored template can be read again, and every person would have to re-enroll.
- [ ] After the signing key is set, run `pnpm audit:public-key` and keep the printed public key somewhere separate from the deployment. Auditors verify exports against it with `pnpm audit:verify -- --file <export.json> --key <public.pem>`.
- [ ] Keep `CONSENT_SWEEP_INTERVAL_HOURS`, `AUDIT_VERIFY_INTERVAL_HOURS` and `TEMPLATE_CHECK_INTERVAL_HOURS` set (24 in the example file), and alert on `"level":"error"` lines in the API log: `AUDIT CHAIN FAILED VERIFICATION`, `TEMPLATE STORE DOES NOT MATCH THE DATABASE`, `consent sweep failed`. Keep the logs off the database host: each good verification logs an anchor an auditor can pass to `pnpm audit:verify -- --anchor`.
- [ ] `CID_ADMINS` holds at least one Cumulus ID. Add `CID_REVIEWERS`, `CID_OPERATORS` and `CID_AUDITORS` as people join.
- [ ] `DATABASE_URL` points at the production database. Outside demo mode the API refuses to start without it, before it touches any database.
- [ ] After restoring a backup or moving the template volume, run `pnpm templates:check` with the API's settings. It reports live templates that are missing or do not open, and biometric files the database no longer calls live.
- [ ] To run a maintenance command inside the API container, call it with `node`; it already has the API's settings and needs no pnpm download: `docker exec <api> node --import tsx src/templates-check-cli.ts`. The others are `src/consent-cli.ts`, `src/templates-cli.ts` (reseal) and `src/audit-cli.ts verify`.

## 3. Sign-in (William, in Cumulus ID)

- [ ] Register the desk clients `eidetic-admin` and `eidetic-reviewer` with their production redirect URLs.
- [ ] For people in Russia, build the desks with `--build-arg VITE_CID_ISSUER=<mirror>` and set `CID_ISSUER_MIRROR` on the API. Confirm sign-in works there without a VPN.

## 4. Desk build arguments

| Argument | Desk | Default |
| --- | --- | --- |
| `VITE_CID_ISSUER` | both | `https://id.cumuluscloud.app` |
| `VITE_REVENUE_URL` | purpose desk | the Infinitum revenue worker |
| `VITE_AMPLITUDE_API_KEY` | both | the bundled public key |

The purpose desk's CSP allows the origin of `VITE_REVENUE_URL` and no other revenue host. The image build writes it in, so the two always match.

Each desk container also reads one setting when it starts:

| Variable | Default | What it is |
| --- | --- | --- |
| `EIDETIC_API_UPSTREAM` | `api:43110` | Where the desk sends `/v1/`, as `host:port`. Set it when the API container is not reachable as `api`. |

## 5. Smoke test after deploy

Run the automated part first. It checks that each desk loads, proxies `/v1/health`, sends the security headers and that the API is up, out of demo mode and with MIL off:

```bash
node scripts/smoke.mjs https://<review-desk> https://<purpose-desk>
```

Then by hand:

- [ ] An admin signs in with Cumulus ID, publishes a purpose and enrolls a synthetic subject.
- [ ] A reviewer signs in. An operator search runs, and the reviewer records a decision. The person who ran the search cannot decide it.
- [ ] The audit chain verifies in the purpose desk, and the signed export downloads.
- [ ] Switch the language to Russian and Arabic. A refusal (for example, a search without a purpose) shows translated.
- [ ] The browser console shows no CSP violations.

## 6. Known limits at launch

- Matching runs on the mock matcher (`MATCHER_MODE=mock`). A real model needs its own license decision.
- Desk translations have not had a native-speaker review.
- Right-to-erasure requests have no desk control yet. An admin sends `POST /v1/subjects/:cid/erase` with their Cumulus ID bearer token; it withdraws every consent, purges the template, and replaces the name and record attributes. The ledger shows it as an `erase` entry (the desk's action filter does not list it yet; it appears under all actions).
- `REQUEST_LIMIT_PER_MINUTE` (default 240 per signed-in person) answers `429 RATE_LIMITED` past the limit. If the Cumulus ID issuer and mirror are both down, the API answers `503 SIGN_IN_UNAVAILABLE`, and people stay signed in on the desks until it is back.
- `packages/eon-rf-defense` (an E(O)N defense package) sits in this repo. ei·det·ic is positioned as civilian and business only. Decide whether it belongs here before launch.

## Rollback

Redeploy the previous image tags. Migrations only add tables, columns and indexes (or tighten guards), so the previous API version runs on the newer schema. Check this for each release that adds a migration.
