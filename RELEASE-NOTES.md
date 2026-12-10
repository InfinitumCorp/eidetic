# Release notes

## Unreleased (ship candidate)

Product: ei·det·ic™, civilian and business editions. Military workflows are not part of this release.

### Added
- **Per-person request limit on the API.** Each signed-in person may make `REQUEST_LIMIT_PER_MINUTE` requests a minute (default 240; `0` turns it off). Over the limit the API answers `429 RATE_LIMITED` with a `Retry-After` header. Health checks and signed-out refusals are not counted. Limits are kept in memory per process. Test: `apps/api/src/rate-limit.test.ts`.
- Config: `REQUEST_LIMIT_PER_MINUTE` is in `.env.example` and `deploy/production.env.example`.

### Fixed
- **Desk replies.** On the admin and review desks, a refusal whose message is not text (a proxy page, a faulty reply) now shows the plain "Request failed (status)" line instead of "[object Object]", and a success that is not a JSON object (JSON `null`, a list) is "Request failed (502)" instead of a script error. The admin usage card shows the same line for a reply missing any of its figures, instead of the whole desk going blank. On the operator search form, a purposes reply without a list shows that line too, malformed purposes are not offered, an allowance hint with figures that are not whole numbers is not shown, and a search that ran but whose reply is short of a field still opens the review queue instead of reporting a failure for a search that ran. On the review desk, queue entries the desk cannot show are left out, a review whose fields or candidates are malformed and a sign-in check without a usable actor are "Request failed (502)" (the sign-in is kept), and a saved decision whose reply lacks the message or audit hash is no longer reported as a failure. On the admin billing card, a billing reply without a products list, an entitlement whose plan or status is not text, or a success that is not a JSON object is "Billing request failed (502)" instead of a script error (or a card crash, or showing no plan, which could lead someone to buy twice); a refused or malformed plan catalog is "Plans could not be loaded." and malformed plans are not listed. No new copy; these are existing translated messages.
- **@search engine replies.** A SearXNG or Brave reply that is not a JSON object (a block page, `null`, a list), or whose results are not a list, and Yandex `rawData` that is not base64 text, are now that engine's own failure, so the next engine is tried; entries without a text URL are dropped and non-text titles or snippets are left empty. Brave and Yandex calls (which carry an API key) no longer follow redirects. Bodies of refused replies are released. Test: `apps/api/src/search.test.ts`.
- **Sign-in outage.** When the Cumulus ID issuer and its mirror cannot be reached (or throttle), the API answers `503 SIGN_IN_UNAVAILABLE` with `Retry-After` instead of `401`. A throttled issuer answer is no longer cached as a refused token. Desks keep the person signed in and show the error. Test: `apps/api/src/cid.test.ts`.
- **Sign-in behind a block page.** A `403`/`400` page that is not the issuer's JSON error (a firewall or block page), a `404`, or any other non-`401` answer now tries `CID_ISSUER_MIRROR` and, if nothing answers, is `503 SIGN_IN_UNAVAILABLE`; before, it signed everyone out for 30 s and the mirror was never tried. Requests that arrive together with the same new token share one issuer call.
- **Machine tokens (Keycloak).** Outside demo mode the API refuses to start with only one of `KEYCLOAK_ISSUER` / `KEYCLOAK_AUDIENCE`, or with an `http://` issuer or JWKS address. A trailing `/` on `KEYCLOAK_ISSUER` no longer fails every machine token. `bearer` is accepted in any case.
- **Sign-in profile.** Only the issuer's `cid`, `username`, `email`, `name` and `handle` are kept, each as a plain string up to 256 characters with no control characters; anything else is dropped. A number or object in `username` can no longer become a person's display name, and a reply without a usable `cid` is a refused sign-in. Test: `apps/api/src/cid.test.ts`.
- **Sign-in cache.** Refused tokens have their own cache, so bad tokens cannot push real sessions out, and an expired session entry no longer hides a cached refusal.
- **Request limit.** When the limiter is full it drops the stalest window, not a busy caller's count.
- **Desks.** A late `401` for a token the desk has since replaced is ignored. When a different person signs in on the same desk, the previous person's queue, open review, notes, lists and half-filled forms are cleared before anything loads, so a refused load cannot leave them on screen. No layout or wording changes.
- **Audit paging.** `?before=` past the largest exact integer is a `422`, not a `500`.
- **Synthetic-only gate.** With operator captures off, the OpenCV paths accept only an image exactly as `syntheticPortraitPng` makes it. A photograph with the marker text pasted into a comment was accepted before.
- **Python sidecars.** A sidecar that exits before reading the image no longer crashes the API (unhandled `EPIPE`). The OpenCV Zoo child also has a 30 s timeout and an output cap.
- **OpenBao audit signer.** Reads the Ed25519 public key in the raw base64 form transit returns, checks every transit signature before a checkpoint is written, and an RSA or EC `AUDIT_ED25519_PRIVATE_KEY` is refused at start.
- **Audit CLI.** Wrong production settings and unknown commands are refused before the database is opened or migrated (the consent sweep CLI too). `--sign-legacy` verifies the log first and signs nothing if anything else is wrong.
- **Settings.** A blank `MATCHER_MODE`, `CAPTURE_PROVIDER`, `MIGRATIONS_DIR`, `BIOMETRIC_STORE_PATH`, `OPENCV_ZOO_MODEL_DIR`, `OPENCV_MEDIAPIPE_MODEL_PATH`, `GEO_DATA_DIR` or `GEO_SETTINGS_PATH` means the default (an empty store path used to put sealed templates in the working directory). Geo datasets that failed to load are tried again a minute later, so fetching them no longer needs a restart.
- **Redaction.** Review notes also have payment card numbers (Luhn-checked) and IP addresses redacted before they enter the audit log.
- **Analytics.** Event properties are an allowlist (desk name, language, page counter); IP, place, group and advertising-id fields are dropped.
- **Geo.** IPv4 clients seen as `::ffff:a.b.c.d` get their IPv4 country. The request limiter starts a new window if the clock steps backwards.
- **Search and sweep.** A search reply reads candidate names after the match, so someone erased while it ran is not shown by their old name. The consent sweep records each purge at the time it happens.
- **Billing.** The admin desk follows only an `https` checkout address from the billing reply.
- **Fides consent export.** When `FIDES_URL` cannot be reached, times out or answers with a redirect, the enrollment or renewal is refused with `502 CONSENT_REQUIRED` (the same refusal as Fides turning the receipt down) instead of `500 INTERNAL`; redirects are not followed, so the receipt is only sent to the configured address. Test: `packages/consent/src/consent.test.ts`.
- **Outbound redirects.** Calls to OpenBao (audit signing), OPA and the biometric sidecars no longer follow redirects. fetch keeps custom headers such as `X-Vault-Token` when it follows a redirect to another host; a redirect now fails the call (OPA: `POLICY_UNAVAILABLE`, the search fails closed). Tests: `packages/audit/src/signer.test.ts`, `packages/policy/src/policy.test.ts`, `packages/matcher/src/sidecar-gallery.test.ts`.
- **Sidecar and OPA replies.** A biometric sidecar reply that is not a JSON object (an HTML error page, `null`, an array) is the sidecar's own `502` refusal (`BIOMETRIC_PAYLOAD_REFUSED` / `CAPTURE_REJECTED`) instead of `500 INTERNAL`. An InsightFace enrollment quality outside [0, 1] is refused and no template is stored. The capture gate does not accept a capture on an out-of-range score, and keeps at most 8 text reasons of up to 300 characters each. An OPA reply of `null` or another non-object fails closed as `POLICY_UNAVAILABLE` instead of throwing; an empty denial message, or one over 500 characters, is replaced by the standard refusal. Refused reply bodies are released. Tests: `packages/matcher/src/sidecar-gallery.test.ts`, `packages/policy/src/policy.test.ts`.
- **Cumulus ID issuer replies.** A reply the sign-in check does not read (an issuer outage, throttle, block page, wrong path or refusal) has its body released, so a run of failing or refused sign-ins does not hold connections to the issuer or its mirror. Test: `apps/api/src/cid.test.ts`.
- **OpenBao transit key name and replies.** `OPENBAO_TRANSIT_KEY` may use only letters, digits, `-`, `_` and `.` (not leading); a name with `/`, `..`, `?` or `#` stops the start instead of sending the token to another OpenBao path. A `latest_version` that is not a positive whole number, a reply that is not a JSON object, or a signature that is not a string is refused with an OpenBao error (the checkpoint is not written); refused replies are released. Tests: `packages/audit/src/signer.test.ts`, `apps/api/src/env.test.ts`.
- **`@search` page fetching.** Special-purpose IPv4 blocks (`192.0.0.0/24`, the documentation nets, `198.18.0.0/15`) and IPv6 forms that carry an IPv4 address inside (6to4 `2002::/16`, Teredo `2001:0::/32`) or are documentation-only (`2001:db8::/32`) are refused, by URL and by what a name resolves to. Test: `apps/api/src/search.test.ts`.
- **Postgres.** Two parallel first requests from a new Cumulus ID user no longer fail with a `500`. Migration `011` indexes the audit page's action filter. A failed migration reports its own error even if the rollback fails.
- **API process.** A database connection lost while a request holds it no longer crashes the process (the request fails and its transaction rolls back). A second `SIGTERM` during a graceful stop joins it instead of killing the process mid-commit.
- **Captures.** The Python helpers refuse to decode an image over 25 megapixels, so a small PNG that declares a huge canvas cannot exhaust memory.
- **Enrollment race.** Enrollment re-reads the person's grants under their lock. If another API instance withdrew one of the requested purposes meanwhile, the enrollment answers `409` instead of replying that the purpose is still covered.
- **Purpose retired during a confirmation.** A confirmation reads the search's purpose again inside its transaction and holds it (`FOR SHARE`) until it commits. A purpose retired, or narrowed off the search's dataset or legal basis, on another API instance just before the decision was written used to let the confirmation through; it is now refused and audited like the earlier check. Test: `packages/pipeline/src/consent-lock.test.ts`.
- **Geo datasets.** The protobuf reader refuses a field key wider than 32 bits instead of reading it as a low field number. Test: `packages/geo/src/protobuf.test.ts`.
- **Purged template, live pointer.** If a withdrawal or sweep removed a sealed template and then failed to commit, the person stayed "enrolled" but could never match. Re-enrolling now notices the template is gone, captures a new one and retires the old pointer; renewing consent for such a person is `409 TEMPLATE_MISSING`. Stores that cannot tell behave as before. Tests: `packages/pipeline/src/stale-template.test.ts`, `packages/matcher/src/sealed-store.test.ts`.
- **Audit coverage.** Turning geo routing on or off is recorded in the audit log (`settings_change`, with who and the new value); the settings file is replaced atomically; a failed save, or a change that cannot be recorded (the previous value is then put back), is a `503` with nothing changed. Bias evaluation entries carry `reportHash`, the SHA-256 of the stored report, so a report replaced under the same release id shows in the log. A sealed template that could not be removed after a failed enrollment is logged as an error with its opaque store key.
- **Model downloads.** `fetch-opencv-zoo-models` takes YuNet and SFace from a pinned opencv_zoo commit and checks each file's SHA-256 before writing it. Every download script and the post-deploy smoke test time out instead of hanging.
- **Docker Compose demo.** Every published port is bound to `127.0.0.1`, so the demo database password and dev tokens are not reachable from other hosts. Outside Compose, a demo-mode API listens on `127.0.0.1` unless `API_BIND_ADDRESS` is set; production (`DEMO_MODE=false`) still listens on `0.0.0.0`.
- **Sign-in settings.** Outside demo mode the API refuses to start when `CID_ISSUER` or `CID_ISSUER_MIRROR` is not an `https://` address, because every sign-in token is sent there.
- **Audit CLI.** `verify --key` without `--file` is refused instead of checking the database with the key ignored.

### Security and privacy (already in this branch)
- Sign-in is Cumulus ID only (PKCE). No app-local passwords or PINs. Amazon Cognito is removed from the code, config and docs; `apps/api/src/no-cognito.test.ts` fails if it comes back.
- Consent-first policy, sealed biometric templates (AES-256 at rest, key required at start), hash-chained audit log with signed checkpoints, and an offline auditor CLI that verifies exports.
- Every `/v1` route requires a Cumulus ID sign-in except `/v1/health`; a Cumulus ID with no role gets 403.
- Request bodies are capped at 1 MB and validated with zod; record attributes and purposes have size caps.
- Security headers on every response; API responses are `no-store`.

### Verified for this release
- `pnpm typecheck`: clean.
- `pnpm test`: all tests pass; Postgres and Rego parity tests run in CI (they skip locally without a database or `opa`).
- `pnpm build`: reviewer and admin desks build.
- `pnpm audit --prod`: no known vulnerabilities.
- Android: no Android target in this repo. iOS: none. Store-only items (privacy manifest, Play data safety, UMP/ATT, AdMob) do not apply to this web product.

### Known limits (see `docs/LAUNCH.md` section 6)
- Matching runs on the mock matcher until a real model license decision is made.
- Desk translations have not had a native-speaker review.
- The desks' sign-in screens do not yet name Google or Apple, and there is no in-app "Delete account" control. Both change the desk UI, which is frozen until William decides. Until then an admin erases a person's data with `POST /v1/subjects/:cid/erase`.
- Direct "Continue with Google" / "Sign in with Apple" buttons need a `provider=` hint on the Cumulus ID authorize request (infinitum-nexus `packages/cid`, outside this repo).

### Upgrade notes
- New optional variable: `REQUEST_LIMIT_PER_MINUTE`. Unset means 240. Set `0` only for a test environment.
- One database migration: `011` adds an index on the audit log's action column. It runs on start, adds nothing else, and the previous API version runs on the new schema.
- Rollback: redeploy the previous image tags (see `docs/LAUNCH.md`).

### Right to erasure
- New admin endpoint `POST /v1/subjects/:cid/erase` erases one person's personal data: consents withdrawn, sealed template purged, name and attributes removed. The audit chain keeps the pseudonymous CID only.
