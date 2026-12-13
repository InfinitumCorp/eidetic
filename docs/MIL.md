# ei·det·ic MIL™

Authorized personnel identity checks and controlled record reconciliation. This is the MIL edition of ei·det·ic™. It is off unless `MIL_ENABLED=true`.

## What it runs

Two purposes, seeded with the rest of the catalog:

| Code | What it is |
| --- | --- |
| `personnel_identity_check` | Confirm an enrolled person who consented, against `personnel_roster`. Legal basis: consent. |
| `personnel_record_reconciliation` | Reconcile a personnel record the subject consented to share, against `personnel_records`. Legal basis: consent or contract. |

Both require an operator to run the search and a different person to confirm, reject, or mark it inconclusive. Confidence is not a decision. The matcher is the same sealed store as the civilian and business editions. Templates do not enter the audit log, process logs, or ODIN.

While the flag is off, a MIL search is `MIL_NOT_ENABLED` and the matcher is not called. Any other MIL purpose is `MIL_NOT_IMPLEMENTED`. Words such as watchlist, surveillance, and targeting are still `FORBIDDEN`.

`@conjure`, `@scalvs`, and `@search` stay off on a MIL deployment. They are not a side door for subject data.

## ODIN

ODIN is the personnel-record notice. The default port stays in this process. It receives a purpose code, a dataset id, and a SHA-256 consent-receipt hash. A directed search may also name the subject's CID and a badge or `record_ref` that already passes the record-attribute rules. It does not receive an image, a template, or an embedding, and it does not return candidates.

Set `ODIN_URL` only when a sidecar you operate speaks that contract. The URL must be `https`, or `http` on `127.0.0.1` or `localhost`, with no credentials. The sidecar may reply `{ "accepted": true, "ticket": "odin_<32 hex>" }` and nothing else. A reply that carries an embedding, a candidate, or any other field fails the search before the matcher runs. An unreachable sidecar fails closed (`ODIN_UNAVAILABLE`).

The ticket is stored on the search's audit entry as `odinTicket`. It is not a biometric.

## Run

Civilian demo, MIL off (the default):

```bash
docker compose up --build
```

Local MIL demo, still bound to loopback:

```bash
docker compose -f docker-compose.yml -f docker-compose.mil.yml up --build
```

Production starts from `deploy/production.env.example` with `DEMO_MODE=false` and `MIL_ENABLED=true`. `GET /v1/health` then reports `milEnabled: true`. `GET /v1/edition` reports `workflows: "personnel_identity"`, `humanReview: true`, and `biometricProcessing: "sealed_store"`.

The civilian launch check (`scripts/smoke.mjs`, `scripts/prod-boot-check.sh`) expects MIL off. That is the civilian deployment. Do not point those checks at a MIL host.

## Database

Migration `013_mil_purpose_edition.sql` allows `edition = 'mil'` on purposes. Earlier databases reject that value.

## License

The ODIN client and the MIL purposes are first-party code in this repository. No new third-party component is added for this edition.
