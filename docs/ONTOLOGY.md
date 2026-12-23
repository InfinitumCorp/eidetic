# Eidetic Ontology

Eidetic has an ontology layer in the style of Databricks Unity Catalog: it records, in one place, what each business object is, how objects connect, how each metric is calculated and which actions may change them. Agents read this definition instead of guessing where data lives or how to compute a number.

The code is in the workspace package `@eidetic/ontology` (`packages/ontology/src`). Its tests run as part of `pnpm test`.

## Model

| Piece | File | What it holds |
| --- | --- | --- |
| Object types | `registry.ts` | PascalCase name, primary key (a required string or integer), typed properties (`string`, `number`, `integer`, `boolean`, `datetime`, `json`, `string[]`), description, tags, metadata, schema version with change history, deprecation |
| Link types | `registry.ts` | snake_case name, source type, target type, cardinality (`one-to-one`, `one-to-many`, `many-to-one`, `many-to-many`) |
| Metrics | `registry.ts` | One canonical definition per name: `count`, `sum`, `avg`, `min`, `max` over a property (optionally `age_days` for datetimes), or `ratio` = sum(numerator) / sum(denominator), with an optional filter |
| Instances, search, traversal, aggregation | `engine.ts` | Validated objects and links, filtered search, neighbours, breadth-first traversal, multi-hop paths, group-by metrics |
| Lineage | `lineage.ts` | Object- and field-level edges, impact analysis (downstream) and provenance (upstream) |
| Actions and policies | `actions.ts` | Typed parameters, RBAC/ABAC policy, column-level protection, preconditions, dry-run, audit |
| Persistence | `store.ts` | `MemoryOntologyStore`, and `JsonFileOntologyStore`, which writes atomically with mode 0600 |
| Eidetic seed | `domain.ts` | The product's own types, links, metrics, actions and lineage |

### Registration rules

- Every definition is validated when it is registered. Bad names, unknown types, a missing or optional primary key, link endpoints that are not registered, and non-numeric metric properties are all rejected with `OntologyValidationError`.
- If you register an object type again with the same definition, nothing changes. A changed definition raises `schemaVersion` by one and adds a history entry (`added x`, `removed y`, `changed z`). A primary key can never change.
- A link type or metric name can only have one definition. To get a different computation, register a metric under a new name.
- A deprecated type keeps its existing objects, but new objects of that type are refused.

### Writes

Every write goes through `engine.applyChanges(changes)`. A change is `create`, `update`, `link` or `unlink`. The whole batch is checked on a working copy and is only committed if every change passes, so a batch either fully succeeds or changes nothing. These checks run on each write:

- property types, required properties, and that no unknown properties are present;
- primary keys stay the same, and required properties cannot be cleared;
- link source and target types match the link type;
- cardinality: in `one-to-many`, each target has at most one source; in `many-to-one`, each source has at most one target; `one-to-one` applies both rules.

`engine.planChanges(changes)` runs the same validation without committing anything.

### Queries

- `search({ type, where, orderBy, limit, offset })`: a `where` value is either an exact value or a condition `{ eq, ne, gt, gte, lt, lte, in, contains }`. `contains` ignores case for strings and checks membership for arrays.
- `neighbours(ref, { linkType, direction })`: `direction` is `out`, `in` or `both`.
- `traverse(ref, { linkTypes, direction, maxDepth })`: a breadth-first walk that reports each object once, at its shortest depth. The depth is capped at 8.
- `paths(from, to, { linkTypes, maxDepth })`: all simple paths, shortest first, capped at 100.
- `aggregate(metric, { where, groupBy })`: `groupBy` is `{ property }` or `{ linkType }`. Grouping by link type groups objects by the object they link to, for example "recall hit rate per tag".

Object references are written as `Type:id`, for example `Memory:m1`.

## Lineage

Node ids follow a convention: `Memory:m1` (an object), `Memory.content` (a field), `Memory` (a type), `metric:recall_hit_rate`, `agent:recall`, `source:upload`. Edges are frozen and timestamped, and an edge that already exists is ignored.

- `impact(node)` lists everything downstream that depends on the node, nearest first.
- `provenance(node)` lists everything upstream that the node comes from.

Each committed action adds an edge `agent:<actor> -> Type:id` labelled `action:<name>`.

## Actions and policies

An `ActionType` is bound to one object type. It names the parameter that holds the target's id, declares typed parameters, and has a `policy`:

- `anyRole`: any of these roles may run the action (RBAC).
- `ownerProperty`: the actor whose id equals this property of the target may also run it (ABAC, row level).
- `requireAttributes`: each listed actor attribute must equal the given value, or the target's property when the value is `$property`.
- `protectedProperties`: these properties may only be changed by the listed roles (column level).

An action with neither `anyRole` nor `ownerProperty` is refused at registration.

`actions.run(name, { actor, params, dryRun })` checks, in order: the parameters (unknown parameters are rejected), that the target exists, the row policy, the preconditions, the planned changes, the column policy, and finally the batch validation. It returns one of these statuses: `committed`, `dry_run`, `denied`, `invalid` or `precondition_failed`.

- A dry run returns the exact changes it would make and changes nothing.
- A committed run appends an audit entry. A denied run that is not a dry run is audited too.

### Read policy (column masking)

Reads are governed as well as writes. A property can declare `readRoles`: only actors holding one of those roles see it. With `ownerReadable: true` and an `ownerProperty` on the object type, an object's owner can also read the property on their own objects. The registry rejects an empty `readRoles` list, a restricted primary key or owner property, and `ownerReadable` on a type with no `ownerProperty`. Changing a read policy bumps the schema version.

`OntologyReader` (in `policy.ts`) wraps the engine's reads for one actor at a time:

- `getObject`, `search`, `neighbours` and `traverse` remove masked properties from every object they return and list the removed names in `masked`.
- `search` refuses to filter or sort on a property the actor cannot read, and `aggregate` refuses to filter or group on one. Both throw `OntologyAccessError`. This applies to owners too, because a filter covers other people's rows; without the refusal, a `contains` filter could recover a masked value one guess at a time.
- Governed metrics still compute over masked properties, because a metric returns an approved aggregate, never a row value. `paths` returns only object references.

The Eidetic seed restricts `Memory.content` to `admin`, `curator` and the memory's owner, `Memory.forgetReason` to those plus `auditor`, and `Chunk.text` to `admin` and `curator`. Every API and agent-tool read goes through `OntologyReader`. A refused query returns 403 `FORBIDDEN` with a fixed message that never contains a property value.

### Audit log

Each audit entry records `seq`, `recordedAt`, `actorId`, `action`, `outcome`, `target`, `payloadHash` (SHA-256 of the canonical parameters), `changes`, `reason`, `prevHash` and `hash`. The hash is computed as `sha256(prevHash + "\n" + canonicalJson(body))`, the same construction used by `@eidetic/audit`, and the chain starts from 64 zeros.

Entries are frozen, and `auditLog()` returns a copy. `verifyAudit()` recomputes the whole chain. The engine refuses to open a snapshot whose chain does not verify.

`actions.describe()` returns MCP-style tool descriptors (`ontology.action.<name>`, JSON Schema input) that agents can use to discover the actions.

## Ingest

`ingestBatch(engine, { actor, batch, dryRun? })` (`packages/ontology/src/ingest.ts`) is the pipeline's write path into the ontology. A batch holds one `source`, an optional `document` with `chunks` (each with the `entities` it mentions), and `memories` (each with an `owner`, optional `chunkIds` it was extracted from, and `tags`).

- **Governed:** only `admin` and `curator` may ingest. Denials are audited (not on a dry run). A dry run returns the planned `changes` and `lineage` and writes nothing.
- **All-or-nothing:** shape limits (`INGEST_LIMITS`: 1000 chunks, 100 entities per chunk, 1000 memories, 50 tags per memory), batch checks and the engine's schema and cardinality checks all run before anything is written.
- **Idempotent:** objects and links that already match are skipped. Changed ingest fields (memory content, chunk text, document title) are updated. `createdAt` and `Source.ingestedAt` are set only the first time. Existing entities and tags are linked to, never renamed.
- **Respects curation:** a forgotten memory is never revived (it is listed under `skipped`). A mention of a merged entity is recorded on the entity it was merged into. A chunk cannot move to another document, a memory cannot change owner, and a memory cannot change source.
- **Instance lineage:** every commit records `Source:s -> Document:d` (ingest), `Document:d -> Chunk:c` (chunking), `Chunk:c -> Entity:e` (entity_extraction), and `Source:s` / `Chunk:c -> Memory:m` (memory_extraction), plus `agent:<actor> -> Source:s` (action:ingest). Impact and provenance therefore work for individual objects, for example "which memories and entities came from Source:s2?"
- **Audit:** one `ingest` entry per batch. Its `changes` list refs and field names only, never values, because memory content and chunk text are column-restricted and auditors read the trail. `payloadHash` binds the full batch.

## Integrity check

The engine validates every write, but it loads a stored snapshot as it is. After a schema change, such as a property becoming required, a type being deprecated or a cardinality being tightened, or after someone edits the file by hand, stored data can stop matching the registry. `checkIntegrity(engine)` (in `packages/ontology/src/integrity.ts`) re-checks the loaded state against the current registry. It only reads and never repairs anything.

| Kind | Severity | Meaning |
|---|---|---|
| `object_unknown_type` | error | The object's type is not registered |
| `object_key_mismatch` | error | The object id differs from its primary key property |
| `object_schema` | error | The object fails current validation (missing required, wrong type, unknown property) |
| `object_deprecated_type` | warning | The object's type is deprecated |
| `link_unknown_type` | error | The link type is not registered |
| `link_dangling` | error | The source or target object does not exist |
| `link_type_mismatch` | error | An end has the wrong object type for the link type |
| `link_cardinality` | error | An object has more links of a single-valued link type than its cardinality allows |
| `lineage_dangling_object` | warning | A lineage node `Type:id` names a registered type, but no such object exists |
| `lineage_unknown_field` | warning | A lineage node `Type.field` names a property the type no longer has |
| `lineage_unknown_metric` | warning | A lineage node `metric:name` names an unregistered metric |
| `audit_chain` | error | The hash chain does not verify |

The report contains `ok` (true when there are no errors), `checkedAt`, counts and `issues`. Each issue has a `kind`, `severity`, `subject` and `detail`. A detail names refs, types and property names only and never includes a property value, so auditors who cannot read masked columns can safely see it. The check does not look at lineage nodes outside the ontology, such as `source:`, `agent:` or consumer names.

## Repair

Most integrity issues need a person: schema drift, a wrong primary key, a cardinality breach or a broken audit chain cannot be fixed without deciding what the data should say. Two link problems are unambiguous, because the link cannot be reached through the query engine at all:

- `link_unknown_type`: the link's type is no longer registered;
- `link_dangling`: the link's source or target object does not exist.

`planRepair(engine)` (in `packages/ontology/src/repair.ts`) derives the list of `unlink` steps from the integrity report and returns every other issue under `manual`. `repairOntology(engine, { actor, dryRun })` applies the plan:

- **Admin only.** Any other actor gets `status: "denied"` and no change. A denied real run (not a dry run) is audited with `outcome: "denied"`.
- **Dry run** returns the plan (`status: "dry_run"`, `steps`, `manual`) without changing the snapshot or appending an audit entry.
- **Commit** prunes the planned links through `engine.pruneLinks(ids)` (the only write that bypasses schema validation, since a dangling link cannot pass `applyChanges`), persists the snapshot and appends a `repair_ontology` audit entry whose `changes` list the removed links. A run with nothing to repair commits zero changes. Running it twice is a no-op.
- **Readable data is never touched:** valid links, objects, lineage and the audit trail are left alone. Lineage warnings and link type mismatches stay in `manual`.

The result is `{ action: "repair_ontology", status, errors, steps, manual, audit? }`.

### Repair: dangling lineage

Repair also removes lineage edges whose ontology-object endpoint no longer exists (`lineage_dangling_object`). They appear as `lineageSteps` in the plan and result; a commit records one `unlink_lineage` change per edge in the audit entry. Other lineage warnings (unknown field or metric) stay in `manual`.

## Export

`exportOntology(engine, { actor })` (in `packages/ontology/src/export.ts`) returns `{ manifest, snapshot }`. The snapshot is the full stored state (objects, links, lineage, audit trail), so it contains property values and **only admins** may export it; anyone else gets `status: "denied"` and no bundle. The manifest has `format`, `version`, `exportedAt`, `exportedBy`, per-collection `counts`, `digest` (SHA-256 of the canonical snapshot JSON) and `auditHead` (hash of the last audit entry). `verifyExport(bundle)` re-derives counts, digest and audit head and lists every mismatch, so a stored copy can be checked for edits or truncation. Export is read-only and writes no audit entry.

## Restore

`restoreOntology(engine, { actor, bundle, dryRun? })` (in `packages/ontology/src/restore.ts`) loads a bundle made by `exportOntology`. Only **admins** may run it. Checks, in order: `verifyExport` passes (counts, digest, audit head); the bundle's audit chain verifies; history is never rewritten (the target's audit trail must be empty or a prefix of the bundle's, and a target that holds objects or links without such a trail is refused); and the restored state passes `checkIntegrity` against the current registry. A target whose trail holds only refused attempts (outcome `denied`) may be restored, and those entries are carried into the restore entry as `replacedDeniedEntries`. A dry run reports `dry_run` with the counts and changes nothing. A commit replaces objects, links, lineage and audit, persists, and appends a hash-chained `restore_ontology` entry holding the bundle digest. Refused real runs by non-admins are audited; refused bundles return `status: "invalid"` with the reasons.

## Eidetic seed

- **Objects:** `Memory`, `Document`, `Chunk`, `Entity`, `Source`, `Tag`.
- **Links:** `Memory -derived_from-> Source` (many-to-one), `Document -has_chunk-> Chunk` (one-to-many), `Chunk -mentions-> Entity` (many-to-many), `Memory -tagged-> Tag` (many-to-many).
- **Metrics:**
  - `recall_hit_rate` = sum(recallHits) / sum(recallQueries);
  - `memory_freshness` = the average number of days since `lastAccessedAt`.

  Both metrics exclude forgotten memories.
- **Actions:**
  - `pin_memory`: curator, admin or the owner. It refuses a forgotten memory.
  - `forget_memory`: a soft delete with a required reason, run by admin or the owner. It refuses a pinned or already forgotten memory.
  - `merge_entities`: curator or admin. It moves the duplicate's mentions to the surviving entity without creating duplicate links, and marks the duplicate with `mergedInto`.

To create the whole set up, call `createEideticOntology({ store: new JsonFileOntologyStore(path) })`.

## Extending

1. Register the object type in `registerEideticTypes` (or in your own registry). Use a new property for new data; a changed type raises its version automatically.
2. Add link types and metrics next to it. Each metric needs one canonical definition and a lineage edge from its input fields to `metric:<name>`.
3. Add actions with an explicit policy and preconditions. `plan()` must only return changes; the engine applies them.
4. Add tests next to the code in `packages/ontology/src/*.test.ts`.

## API and agent surface

The API serves the ontology under `/v1/ontology` (`apps/api/src/ontology-routes.ts`). Every route needs a signed-in actor, like the rest of `/v1`. `main.ts` loads the ontology from `ONTOLOGY_STORE_PATH` (default `data/ontology.json`) through `JsonFileOntologyStore`. If no ontology is passed to `createApp`, these routes answer 503 `ONTOLOGY_UNAVAILABLE`.

| Method and path | What it does |
| --- | --- |
| `GET /schema` | Object types, link types and metrics, with versions and deprecations |
| `GET /objects/:Type:id` | One object, or 404 |
| `POST /search` | `{ type, where?, orderBy?, limit? (max 500), offset? }` |
| `POST /neighbours` | `{ ref, linkType?, direction? }` |
| `POST /traverse` | `{ start, linkTypes?, direction?, maxDepth? (max 8) }` |
| `POST /paths` | `{ from, to, linkTypes?, maxDepth? }` |
| `POST /metrics` | `{ metric, where?, groupBy?: { property } or { linkType, direction? } }` |
| `POST /lineage/impact`, `POST /lineage/provenance` | `{ node, maxDepth? }`: downstream or upstream of an object, field (`Type.field`) or `metric:<name>` |
| `GET /actions` | Action tool descriptors |
| `POST /actions/:name` | `{ params, dryRun? }`. 200 for committed or dry run, 403 denied, 409 precondition failed, 422 invalid, 404 unknown action |
| `POST /ingest` | `{ source, document?, memories?, dryRun? }` (see Ingest). 200 for committed or dry run, 403 denied, 422 invalid |
| `GET /audit` | Admins and auditors only: the hash-chained ontology audit trail and its verification result |
| `GET /export` | Admins only: the export bundle (see Export); 403 with `status: "denied"` otherwise |
| `POST /restore` | `{ bundle, dryRun? }`. Admins only: restore a verified export bundle (see Restore). 200 committed or dry run, 403 denied, 422 invalid bundle |
| `GET /integrity` | Admins and auditors only: the read-only integrity report (see Integrity check) |
| `POST /repair` | `{ dryRun? }`. Admins only: prune dangling links and links with an unregistered type (see Repair). 200 for committed or dry run, 403 denied, 422 invalid |
| `GET /tools` | MCP-style tool list: read tools (`ontology.schema`, `ontology.search`, `ontology.neighbours`, `ontology.traverse`, `ontology.paths`, `ontology.metric`, `ontology.impact`, `ontology.provenance`, `ontology.integrity`), `ontology.ingest`, `ontology.repair`, `ontology.export`, `ontology.restore`, plus `ontology.action.<name>` |
| `POST /tools/call` | `{ name, arguments }`. Reads validate the same way as the HTTP routes. Actions take `dryRun` inside `arguments`. Returns `{ tool, isError, content }` |

Request bodies are strict: unknown fields are refused with 422.

ei·det·ic roles map onto ontology roles (`ONTOLOGY_ROLES`): `admin` becomes `admin`, `operator` becomes `curator`, and `reviewer` and `auditor` become `reader`. No action policy grants `reader`, so reviewers and auditors can only read, unless the owner rule (`ownerProperty`) applies to them. The ontology actor id is the ei·det·ic actor id.

## Not built yet

- Calling `ingestBatch` automatically from a document-processing pipeline. ei·det·ic's own pipeline handles consented biometric search and has no documents, so callers use `POST /v1/ontology/ingest` or the `ontology.ingest` tool.
