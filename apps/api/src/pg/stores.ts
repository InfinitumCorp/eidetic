// В© Infinitum CorporationВ®. All rights reserved.

import type { Pool, PoolClient } from "pg";
import {
  AuditLog,
  MerkleAccumulator,
  AUDIT_ACTIONS,
  type AuditEntry,
  type AuditRepository,
  type CheckpointSigner,
  type MerkleCheckpoint,
  type MerkleFrontier,
} from "@eidetic/audit";
import type { FairnessReport } from "@eidetic/bias";
import type {
  Actor,
  ConsentGrant,
  Edition,
  EvidenceItem,
  LegalBasis,
  PurposeDefinition,
  ReviewRecord,
  Role,
  SearchRecord,
  StoredCandidate,
  SubjectRecord,
  TemplatePointer,
} from "@eidetic/contracts";
import { EDITIONS, LEGAL_BASES, ROLES } from "@eidetic/contracts";
import type { Repositories } from "@eidetic/pipeline";
import { RecordFieldCipher } from "./cipher.js";
import { asSql, type Sql } from "./pool.js";

/**
 * Text columns sealed at rest with inf512-v1 (AES-256-GCM under a 64-byte master). Each is bound to its
 * row id in the info string. See SECURITY-ENCRYPTION.md for the covered/not-covered list.
 */
const SEALED_COLUMNS = {
  reviewsNotes: "reviews.notes",
  subjectsAttributes: "subjects.record_attributes",
} as const;

export function createRepositories(
  sql: Sql,
  signer: CheckpointSigner,
  cipher: RecordFieldCipher = new RecordFieldCipher({ current: new Uint8Array(64), previous: [] }),
): Repositories {
  const audit: AuditRepository = {
    async append(build) {
      await sql.query("SELECT id FROM audit_lock WHERE id = 1 FOR UPDATE");
      // The next entry needs the head and the Merkle frontier stored with the head's checkpoint. Only when that
      // frontier is missing (a log written before migration 009) is every leaf hash read, once.
      const head = await sql.query("SELECT seq, hash FROM audit_entries ORDER BY seq DESC LIMIT 1");
      const last = head.rows[0] ? { seq: numberValue(head.rows[0].seq), hash: text(head.rows[0], "hash") } : null;
      const tip = await sql.query("SELECT through_seq, frontier FROM audit_checkpoints ORDER BY through_seq DESC LIMIT 1");
      const stored = tip.rows[0];
      const candidate =
        last && stored && numberValue(stored.through_seq) === last.seq && stored.frontier != null ? jsonValue(stored.frontier) : null;
      // A frontier that does not parse, or does not cover exactly the entries so far, is ignored.
      const frontier = candidate && MerkleAccumulator.fromFrontier(candidate)?.size === last?.seq ? (candidate as MerkleFrontier) : null;
      let hashes: string[] | undefined;
      if (last && !frontier) {
        const listed = await sql.query("SELECT hash FROM audit_entries ORDER BY seq ASC");
        hashes = listed.rows.map((row: Record<string, unknown>) => text(row, "hash"));
      }
      const built = await build({
        last,
        nextSeq: (last?.seq ?? 0) + 1,
        frontier: hashes ? null : frontier,
        ...(hashes ? { hashes } : last ? {} : { hashes: [] }),
      });
      await sql.query(
        `INSERT INTO audit_entries (seq, recorded_at, actor_id, action, attestation, payload_hash, prev_hash, hash)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`,
        [
          built.entry.seq,
          built.entry.recordedAt,
          built.entry.actorId,
          built.entry.action,
          JSON.stringify(built.entry.attestation),
          built.entry.payloadHash,
          built.entry.prevHash,
          built.entry.hash,
        ],
      );
      await sql.query(
        `INSERT INTO audit_checkpoints (through_seq, leaf_count, merkle_root, computed_at, signature, frontier)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [
          built.checkpoint.throughSeq,
          built.checkpoint.leafCount,
          built.checkpoint.merkleRoot,
          built.checkpoint.computedAt,
          built.checkpoint.signature,
          JSON.stringify(built.frontier),
        ],
      );
      return { entry: built.entry, checkpoint: built.checkpoint };
    },
    async list() {
      const result = await sql.query("SELECT * FROM audit_entries ORDER BY seq ASC");
      return result.rows.map(mapAudit);
    },
    async page(query) {
      // One row past the limit tells us whether an older page exists.
      // recorded_at is ISO-8601 UTC text written by the API, so text order is time order.
      const result = await sql.query(
        `SELECT * FROM audit_entries
         WHERE ($1::bigint IS NULL OR seq < $1) AND ($2::text IS NULL OR action = $2)
           AND ($3::text IS NULL OR actor_id = $3)
           AND ($4::text IS NULL OR recorded_at >= $4) AND ($5::text IS NULL OR recorded_at < $5)
         ORDER BY seq DESC LIMIT $6`,
        [
          query.beforeSeq ?? null,
          query.action ?? null,
          query.actorId ?? null,
          query.recordedFrom ?? null,
          query.recordedBefore ?? null,
          query.limit + 1,
        ],
      );
      const rows = result.rows.map(mapAudit);
      const entries = rows.slice(0, query.limit);
      return { entries, nextBefore: rows.length > query.limit ? (entries.at(-1)?.seq ?? null) : null };
    },
    async since(recordedAt) {
      // recorded_at is ISO-8601 UTC text written by the API, so text order is time order.
      const result = await sql.query("SELECT * FROM audit_entries WHERE recorded_at >= $1 ORDER BY seq ASC", [recordedAt]);
      return result.rows.map(mapAudit);
    },
    async involving(cid, searchIds) {
      // Both sides use the expression indexes from migration 010.
      const result = await sql.query(
        `SELECT * FROM audit_entries
         WHERE attestation->>'subjectCid' = $1
            OR (action IN ('search', 'review') AND attestation->>'searchId' = ANY ($2::text[]))
         ORDER BY seq ASC`,
        [cid, searchIds],
      );
      return result.rows.map(mapAudit);
    },
    async checkpoints() {
      const result = await sql.query("SELECT * FROM audit_checkpoints ORDER BY through_seq ASC");
      return result.rows.map(mapCheckpoint);
    },
    async sealBlank(throughSeq, signature) {
      await sql.query("UPDATE audit_checkpoints SET signature = $2 WHERE through_seq = $1 AND signature NOT LIKE 'ed25519:%'", [throughSeq, signature]);
    },
  };

  return {
    actors: {
      async findByTokenHash(tokenHash) {
        const result = await sql.query("SELECT id, display_name, role FROM actors WHERE token_hash = $1", [tokenHash]);
        return result.rows[0] ? mapActor(result.rows[0]) : null;
      },
      async get(id) {
        const result = await sql.query("SELECT id, display_name, role FROM actors WHERE id = $1", [id]);
        return result.rows[0] ? mapActor(result.rows[0]) : null;
      },
      async insert(actor) {
        await sql.query(
          // Two first requests from a new person can both find no row: the second insert is a no-op, not a 500.
          "INSERT INTO actors (id, display_name, role, token_hash) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING",
          [actor.id, actor.displayName, actor.role, actor.tokenHash],
        );
      },
    },
    purposes: {
      async get(code) {
        const result = await sql.query("SELECT * FROM purposes WHERE code = $1", [code]);
        return result.rows[0] ? mapPurpose(result.rows[0]) : null;
      },
      async lock(code) {
        // FOR SHARE: an upsert of this purpose waits for our commit; one already committed is what we read.
        const result = await sql.query("SELECT * FROM purposes WHERE code = $1 FOR SHARE", [code]);
        return result.rows[0] ? mapPurpose(result.rows[0]) : null;
      },
      async list() {
        const result = await sql.query("SELECT * FROM purposes ORDER BY code ASC");
        return result.rows.map(mapPurpose);
      },
      async upsert(purpose) {
        await sql.query(
          `INSERT INTO purposes (code, title, description, edition, legal_bases, dataset_ids, allowed_roles, active)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (code) DO UPDATE SET
             title = EXCLUDED.title,
             description = EXCLUDED.description,
             edition = EXCLUDED.edition,
             legal_bases = EXCLUDED.legal_bases,
             dataset_ids = EXCLUDED.dataset_ids,
             allowed_roles = EXCLUDED.allowed_roles,
             active = EXCLUDED.active`,
          [
            purpose.code,
            purpose.title,
            purpose.description,
            purpose.edition,
            purpose.legalBases,
            purpose.datasetIds,
            purpose.allowedRoles,
            purpose.active,
          ],
        );
      },
    },
    subjects: {
      async get(cid) {
        const result = await sql.query("SELECT * FROM subjects WHERE cid = $1", [cid]);
        return result.rows[0] ? mapSubject(cipher, result.rows[0]) : null;
      },
      async lock(cid) {
        const result = await sql.query("SELECT * FROM subjects WHERE cid = $1 FOR UPDATE", [cid]);
        return result.rows[0] ? mapSubject(cipher, result.rows[0]) : null;
      },
      async list() {
        const result = await sql.query("SELECT * FROM subjects ORDER BY enrolled_at ASC, cid ASC");
        return result.rows.map((row) => mapSubject(cipher, row));
      },
      async insert(subject) {
        // A row that is already there means another API instance enrolled this CID first: report it, do not raise
        // a unique violation (which would surface as a 500 and abort the transaction).
        const result = await sql.query(
          `INSERT INTO subjects (cid, display_name, status, record_attributes, enrolled_at, withdrawn_at)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6)
           ON CONFLICT (cid) DO NOTHING`,
          [subject.cid, subject.displayName, subject.status, sealAttributes(cipher, subject.cid, subject.recordAttributes), subject.enrolledAt, subject.withdrawnAt],
        );
        return (result.rowCount ?? 0) === 1;
      },
      async update(subject) {
        await sql.query(
          `UPDATE subjects
           SET display_name = $2, status = $3, record_attributes = $4::jsonb, enrolled_at = $5, withdrawn_at = $6
           WHERE cid = $1`,
          [subject.cid, subject.displayName, subject.status, sealAttributes(cipher, subject.cid, subject.recordAttributes), subject.enrolledAt, subject.withdrawnAt],
        );
      },
    },
    consents: {
      async insert(consent) {
        await sql.query(
          `INSERT INTO consents (id, cid, purpose_code, dataset_ids, legal_basis, status, granted_at, withdrawn_at, receipt_hash, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            consent.id,
            consent.cid,
            consent.purposeCode,
            consent.datasetIds,
            consent.legalBasis,
            consent.status,
            consent.grantedAt,
            consent.withdrawnAt,
            consent.receiptHash,
            consent.expiresAt,
          ],
        );
      },
      async listForSubject(cid) {
        const result = await sql.query("SELECT * FROM consents WHERE cid = $1 ORDER BY granted_at ASC, purpose_code ASC, id ASC", [cid]);
        return result.rows.map(mapConsent);
      },
      async listForSubjects(cids) {
        if (cids.length === 0) return [];
        const result = await sql.query("SELECT * FROM consents WHERE cid = ANY ($1::text[]) ORDER BY granted_at ASC, purpose_code ASC, id ASC", [cids]);
        return result.rows.map(mapConsent);
      },
      async withdrawAll(cid, at) {
        await sql.query(
          "UPDATE consents SET status = 'withdrawn', withdrawn_at = $2 WHERE cid = $1 AND status = 'granted'",
          [cid, at],
        );
      },
      async withdrawPurpose(cid, purposeCode, at) {
        const result = await sql.query(
          "UPDATE consents SET status = 'withdrawn', withdrawn_at = $3 WHERE cid = $1 AND purpose_code = $2 AND status = 'granted'",
          [cid, purposeCode, at],
        );
        return result.rowCount ?? 0;
      },
      async listEligible(purposeCode, datasetId, legalBasis, at) {
        const result = await sql.query(
          `SELECT DISTINCT ON (s.cid) s.*
           FROM subjects s
           JOIN consents c ON c.cid = s.cid
           WHERE s.status = 'active'
             AND c.status = 'granted'
             AND c.purpose_code = $1
             AND c.legal_basis = $2
             AND $3 = ANY (c.dataset_ids)
             AND (c.expires_at IS NULL OR c.expires_at > $4)
           ORDER BY s.cid`,
          [purposeCode, legalBasis, datasetId, at],
        );
        return result.rows.map((row) => mapSubject(cipher, row));
      },
    },
    templates: {
      async insert(pointer) {
        await sql.query(
          `INSERT INTO template_pointers (id, cid, store_key, quality, model_name, model_version, created_at, purged_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [pointer.id, pointer.cid, pointer.storeKey, pointer.quality, pointer.modelName, pointer.modelVersion, pointer.createdAt, pointer.purgedAt],
        );
      },
      async activeForCid(cid) {
        const rows = await this.activeForCids([cid]);
        return rows[0] ?? null;
      },
      async activeForCids(cids) {
        if (cids.length === 0) return [];
        const result = await sql.query(
          `SELECT DISTINCT ON (cid) *
           FROM template_pointers
           WHERE cid = ANY ($1::text[]) AND purged_at IS NULL
           ORDER BY cid, created_at DESC, id DESC`,
          [cids],
        );
        return result.rows.map(mapTemplate);
      },
      async markPurged(cid, at) {
        await sql.query("UPDATE template_pointers SET purged_at = $2 WHERE cid = $1 AND purged_at IS NULL", [cid, at]);
      },
    },
    searches: {
      async insert(search) {
        await sql.query(
          `INSERT INTO searches (
             id, actor_id, purpose_code, legal_basis, dataset_id, edition, subject_cid, status, denial_code, model_name, model_version, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            search.id,
            search.actorId,
            search.purposeCode,
            search.legalBasis,
            search.datasetId,
            search.edition,
            search.subjectCid,
            search.status,
            search.denialCode,
            search.modelName,
            search.modelVersion,
            search.createdAt,
          ],
        );
      },
      async get(id) {
        const result = await sql.query("SELECT * FROM searches WHERE id = $1", [id]);
        return result.rows[0] ? mapSearch(result.rows[0]) : null;
      },
      async markDecided(id) {
        await sql.query("UPDATE searches SET status = 'decided' WHERE id = $1", [id]);
      },
      async countSince(actorId, since) {
        const result = await sql.query(
          `SELECT count(*) FILTER (WHERE denial_code IS DISTINCT FROM 'RATE_LIMITED')::int AS counted,
                  count(*) FILTER (WHERE denial_code = 'RATE_LIMITED')::int AS rate_limited,
                  (extract(epoch FROM min(created_at) FILTER (WHERE denial_code IS DISTINCT FROM 'RATE_LIMITED')) * 1000)::float8 AS oldest_ms
           FROM searches WHERE actor_id = $1 AND created_at >= $2`,
          [actorId, since],
        );
        const row = result.rows[0] ?? {};
        const oldestCountedAt = row.oldest_ms == null ? null : new Date(Math.floor(numberValue(row.oldest_ms))).toISOString();
        return { counted: numberValue(row.counted ?? 0), rateLimited: numberValue(row.rate_limited ?? 0), oldestCountedAt };
      },
    },
    candidates: {
      async insertMany(candidates) {
        for (const candidate of candidates) {
          await sql.query(
            `INSERT INTO match_candidates (id, search_id, cid, confidence, rank, evidence, created_at)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
            [candidate.id, candidate.searchId, candidate.cid, candidate.confidence, candidate.rank, JSON.stringify(candidate.evidence), candidate.createdAt],
          );
        }
      },
      async listForSearch(searchId) {
        const result = await sql.query("SELECT * FROM match_candidates WHERE search_id = $1 ORDER BY rank ASC", [searchId]);
        return result.rows.map(mapCandidate);
      },
      async searchIdsForCid(cid) {
        const result = await sql.query("SELECT DISTINCT search_id FROM match_candidates WHERE cid = $1", [cid]);
        return result.rows.map((row: Record<string, unknown>) => text(row, "search_id"));
      },
    },
    reviews: {
      async insert(review) {
        await sql.query(
          `INSERT INTO reviews (id, search_id, status, decision, selected_cid, notes, reviewer_id, decided_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [review.id, review.searchId, review.status, review.decision, review.selectedCid, sealNotes(cipher, review.id, review.notes), review.reviewerId, review.decidedAt, review.createdAt],
        );
      },
      async get(id) {
        const result = await sql.query("SELECT * FROM reviews WHERE id = $1", [id]);
        return result.rows[0] ? mapReview(cipher, result.rows[0]) : null;
      },
      async list(status) {
        const result = status
          ? await sql.query("SELECT * FROM reviews WHERE status = $1 ORDER BY created_at DESC", [status])
          : await sql.query("SELECT * FROM reviews ORDER BY created_at DESC");
        return result.rows.map((row) => mapReview(cipher, row));
      },
      async countPending() {
        const result = await sql.query("SELECT count(*)::int AS pending FROM reviews WHERE status = 'pending'");
        return numberValue(result.rows[0]?.pending ?? 0);
      },
      async listQueue(status, options) {
        // Review, search, rank-1 candidate, that subject's name and the searcher's name in one read.
        const result = await sql.query(
          `SELECT r.*,
                  s.id AS s_id, s.actor_id AS s_actor_id, s.purpose_code AS s_purpose_code, s.legal_basis AS s_legal_basis,
                  s.dataset_id AS s_dataset_id, s.edition AS s_edition, s.subject_cid AS s_subject_cid, s.status AS s_status,
                  s.denial_code AS s_denial_code, s.model_name AS s_model_name, s.model_version AS s_model_version,
                  s.created_at AS s_created_at,
                  c.cid AS top_cid, c.confidence AS top_confidence,
                  sub.display_name AS top_subject_name,
                  a.display_name AS searched_by_name
           FROM reviews r
           JOIN searches s ON s.id = r.search_id
           LEFT JOIN match_candidates c ON c.search_id = s.id AND c.rank = 1
           LEFT JOIN subjects sub ON sub.cid = c.cid
           LEFT JOIN actors a ON a.id = s.actor_id
           WHERE ($1::text IS NULL OR r.status = $1)
             AND ($2::text IS NULL OR s.actor_id = $2)
           ORDER BY r.created_at DESC, s.created_at DESC, r.id DESC
           LIMIT $3`,
          [status ?? null, options?.searchedBy ?? null, options?.limit ?? null],
        );
        return result.rows.map((row) => {
          const search: Record<string, unknown> = {};
          for (const [key, value] of Object.entries(row)) if (key.startsWith("s_")) search[key.slice(2)] = value;
          return {
            review: mapReview(cipher, row),
            search: mapSearch(search),
            top:
              typeof row.top_cid === "string"
                ? {
                    cid: row.top_cid,
                    confidence: numberValue(row.top_confidence),
                    subjectName: typeof row.top_subject_name === "string" ? row.top_subject_name : null,
                  }
                : null,
            searchedByName: typeof row.searched_by_name === "string" ? row.searched_by_name : null,
          };
        });
      },
      async recordDecision(review) {
        // The status guard makes a second, concurrent decision update nothing: under READ COMMITTED the later
        // UPDATE waits for the first to commit, then re-checks the row and finds it decided.
        const result = await sql.query(
          `UPDATE reviews
           SET status = $2, decision = $3, selected_cid = $4, notes = $5, reviewer_id = $6, decided_at = $7
           WHERE id = $1 AND status = 'pending'`,
          [review.id, review.status, review.decision, review.selectedCid, sealNotes(cipher, review.id, review.notes), review.reviewerId, review.decidedAt],
        );
        return (result.rowCount ?? 0) === 1;
      },
    },
    bias: {
      async save(releaseId, report, at) {
        const values = [releaseId, JSON.stringify(report), at];
        const inserted = await sql.query(
          `INSERT INTO bias_reports (release_id, report, created_at)
           VALUES ($1, $2::jsonb, $3)
           ON CONFLICT (release_id) DO NOTHING
           RETURNING release_id`,
          values,
        );
        if (inserted.rows[0]) return null;
        // The row is locked before it is read, so two writers at once each see the report they really replace.
        const previous = await sql.query("SELECT report FROM bias_reports WHERE release_id = $1 FOR UPDATE", [releaseId]);
        await sql.query("UPDATE bias_reports SET report = $2::jsonb, created_at = $3 WHERE release_id = $1", values);
        return previous.rows[0] ? fairnessReportValue(previous.rows[0].report) : null;
      },
      async get(releaseId) {
        const result = await sql.query("SELECT report FROM bias_reports WHERE release_id = $1", [releaseId]);
        return result.rows[0] ? fairnessReportValue(result.rows[0].report) : null;
      },
    },
    audit: new AuditLog(audit, signer),
  };
}

export async function withTransaction<T>(
  pool: Pool,
  fn: (repos: Repositories) => Promise<T>,
  signer: CheckpointSigner,
  cipher?: RecordFieldCipher,
): Promise<T> {
  const client: PoolClient = await pool.connect();
  // Set when the connection cannot be trusted any more: it is then closed instead of going back to the pool.
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await fn(createRepositories(asSql(client), signer, cipher));
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      // A dropped connection (or the idle-in-transaction timeout) fails the ROLLBACK too. The caller still gets the
      // error that stopped the transaction, so a refusal keeps its own status instead of turning into a 500, and the
      // connection, possibly still inside a transaction, is discarded rather than handed to the next request.
      broken = rollbackError instanceof Error ? rollbackError : new Error("ROLLBACK failed");
    }
    throw error;
  } finally {
    client.release(broken);
  }
}

function mapActor(row: Record<string, unknown>): Actor {
  return { id: text(row, "id"), displayName: text(row, "display_name"), role: roleValue(text(row, "role")) };
}

function mapPurpose(row: Record<string, unknown>): PurposeDefinition {
  return {
    code: text(row, "code"),
    title: text(row, "title"),
    description: text(row, "description"),
    edition: editionValue(text(row, "edition")),
    legalBases: textArray(row.legal_bases).map(legalBasisValue),
    datasetIds: textArray(row.dataset_ids),
    allowedRoles: textArray(row.allowed_roles).map(roleValue),
    active: row.active === true,
  };
}

function mapSubject(cipher: RecordFieldCipher, row: Record<string, unknown>): SubjectRecord {
  const cid = text(row, "cid");
  return {
    cid,
    displayName: text(row, "display_name"),
    status: oneOf(text(row, "status"), ["active", "withdrawn"] as const, "subject status"),
    recordAttributes: openAttributes(cipher, cid, row.record_attributes),
    enrolledAt: timestamp(row, "enrolled_at"),
    withdrawnAt: timestampOrNull(row, "withdrawn_at"),
  };
}

/** Seal the reviewer's original note. The redacted copy in the audit attestation is a separate, plain field. */
function sealNotes(cipher: RecordFieldCipher, reviewId: string, notes: string | null): string | null {
  return notes === null ? null : cipher.seal(SEALED_COLUMNS.reviewsNotes, reviewId, notes);
}

/** Seal the record attributes envelope for storage. Attributes stay queryable keys are not; whole blob sealed. */
function sealAttributes(cipher: RecordFieldCipher, cid: string, attributes: Record<string, string>): string {
  // Key order is normalised so a re-write of unchanged data does not produce a different ciphertext blob
  // than a previous one would have (the plaintext inside the seal is canonical).
  const ordered = Object.keys(attributes).sort().reduce<Record<string, string>>((out, key) => {
    out[key] = attributes[key];
    return out;
  }, {});
  // record_attributes is a jsonb column, so the sealed envelope travels as JSON text, not a bare string.
  return JSON.stringify(cipher.seal(SEALED_COLUMNS.subjectsAttributes, cid, JSON.stringify(ordered)));
}

function openAttributes(cipher: RecordFieldCipher, cid: string, stored: unknown): Record<string, string> {
  if (stored == null) return {};
  if (typeof stored === "string") return jsonObject(cipher.open(SEALED_COLUMNS.subjectsAttributes, cid, stored));
  // A live jsonb column hands back an object already (rows written before sealing, un-migrated databases).
  return jsonObject(stored);
}

function mapConsent(row: Record<string, unknown>): ConsentGrant {
  return {
    id: text(row, "id"),
    cid: text(row, "cid"),
    purposeCode: text(row, "purpose_code"),
    datasetIds: textArray(row.dataset_ids),
    legalBasis: legalBasisValue(text(row, "legal_basis")),
    status: oneOf(text(row, "status"), ["granted", "withdrawn"] as const, "consent status"),
    grantedAt: timestamp(row, "granted_at"),
    withdrawnAt: timestampOrNull(row, "withdrawn_at"),
    receiptHash: text(row, "receipt_hash"),
    expiresAt: timestampOrNull(row, "expires_at"),
  };
}

function mapTemplate(row: Record<string, unknown>): TemplatePointer {
  return {
    id: text(row, "id"),
    cid: text(row, "cid"),
    storeKey: text(row, "store_key"),
    quality: numberValue(row.quality),
    modelName: text(row, "model_name"),
    modelVersion: text(row, "model_version"),
    createdAt: timestamp(row, "created_at"),
    purgedAt: timestampOrNull(row, "purged_at"),
  };
}

function mapSearch(row: Record<string, unknown>): SearchRecord {
  return {
    id: text(row, "id"),
    actorId: text(row, "actor_id"),
    purposeCode: text(row, "purpose_code"),
    legalBasis: legalBasisValue(text(row, "legal_basis")),
    datasetId: text(row, "dataset_id"),
    edition: editionValue(text(row, "edition")),
    subjectCid: typeof row.subject_cid === "string" ? row.subject_cid : null,
    status: oneOf(text(row, "status"), ["pending_review", "decided", "denied"] as const, "search status"),
    denialCode: typeof row.denial_code === "string" ? row.denial_code : null,
    modelName: typeof row.model_name === "string" ? row.model_name : null,
    modelVersion: typeof row.model_version === "string" ? row.model_version : null,
    createdAt: timestamp(row, "created_at"),
  };
}

function mapCandidate(row: Record<string, unknown>): StoredCandidate {
  return {
    id: text(row, "id"),
    searchId: text(row, "search_id"),
    cid: text(row, "cid"),
    confidence: numberValue(row.confidence),
    rank: numberValue(row.rank),
    evidence: evidenceArray(row.evidence),
    createdAt: timestamp(row, "created_at"),
  };
}

function mapReview(cipher: RecordFieldCipher, row: Record<string, unknown>): ReviewRecord {
  const id = text(row, "id");
  return {
    id,
    searchId: text(row, "search_id"),
    status: oneOf(text(row, "status"), ["pending", "decided"] as const, "review status"),
    decision: typeof row.decision === "string" ? oneOf(row.decision, ["confirm", "reject", "inconclusive"] as const, "review decision") : null,
    selectedCid: typeof row.selected_cid === "string" ? row.selected_cid : null,
    // Sealed on write; plaintext rows written before sealing pass through and are sealed on the next write.
    notes: typeof row.notes === "string" && row.notes.length > 0 ? cipher.open(SEALED_COLUMNS.reviewsNotes, id, row.notes) : null,
    reviewerId: typeof row.reviewer_id === "string" ? row.reviewer_id : null,
    decidedAt: timestampOrNull(row, "decided_at"),
    createdAt: timestamp(row, "created_at"),
  };
}

function mapAudit(row: Record<string, unknown>): AuditEntry {
  return {
    seq: numberValue(row.seq),
    recordedAt: text(row, "recorded_at"),
    actorId: text(row, "actor_id"),
    action: oneOf(text(row, "action"), AUDIT_ACTIONS, "audit action"),
    attestation: attestationValue(row.attestation),
    payloadHash: text(row, "payload_hash"),
    prevHash: text(row, "prev_hash"),
    hash: text(row, "hash"),
  };
}

function mapCheckpoint(row: Record<string, unknown>): MerkleCheckpoint {
  return {
    throughSeq: numberValue(row.through_seq),
    leafCount: numberValue(row.leaf_count),
    merkleRoot: text(row, "merkle_root"),
    computedAt: text(row, "computed_at"),
    signature: typeof row.signature === "string" ? row.signature : "",
  };
}

export function text(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new Error(`Expected text in ${key}`);
  return value;
}

/** A stored enum outside its allowed values (corrupt row, newer schema) must not flow on as a typed union member. */
export function oneOf<T extends string>(value: string, allowed: readonly T[], label: string): T {
  if (!(allowed as readonly string[]).includes(value)) throw new Error(`Unknown ${label}: ${value}`);
  return value as T;
}

/** A role outside ROLES (corrupt row, newer schema) must not flow into authorization checks as a typed Role. */
export function roleValue(value: string): Role {
  if (!(ROLES as readonly string[]).includes(value)) throw new Error(`Unknown role: ${value}`);
  return value as Role;
}

/** A legal basis outside LEGAL_BASES (corrupt row, newer schema) must not flow into consent checks as a typed LegalBasis. */
export function legalBasisValue(value: string): LegalBasis {
  if (!(LEGAL_BASES as readonly string[]).includes(value)) throw new Error(`Unknown legal basis: ${value}`);
  return value as LegalBasis;
}

/** An edition outside EDITIONS (corrupt row, newer schema) must not flow into edition gating as a typed Edition. */
export function editionValue(value: string): Edition {
  if (!(EDITIONS as readonly string[]).includes(value)) throw new Error(`Unknown edition: ${value}`);
  return value as Edition;
}

/** A stored attestation missing its required fields (corrupt row) must fail loudly, not flow on as a typed AuditAttestation. Content is not rewritten, so the entry hash still verifies. */
export function attestationValue(value: unknown): AuditEntry["attestation"] {
  const parsed = jsonValue(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected audit attestation object");
  const item = parsed as Record<string, unknown>;
  if (item.outcome !== "allowed" && item.outcome !== "denied" && item.outcome !== "recorded") throw new Error("Expected valid attestation outcome");
  if (typeof item.matchRan !== "boolean" || typeof item.message !== "string") throw new Error("Expected valid attestation matchRan and message");
  return parsed as AuditEntry["attestation"];
}

/** A stored bias report missing its core fields (corrupt row) must fail loudly, not flow on as a typed FairnessReport. */
export function fairnessReportValue(value: unknown): FairnessReport {
  const parsed = jsonValue(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected fairness report object");
  const item = parsed as Record<string, unknown>;
  const metrics = item.metrics as Record<string, unknown> | null | undefined;
  const byGroup = item.byGroup;
  if (typeof item.releaseId !== "string" || typeof item.model !== "string" || typeof item.passesLocalThreshold !== "boolean") {
    throw new Error("Expected valid fairness report releaseId, model and passesLocalThreshold");
  }
  if (!byGroup || typeof byGroup !== "object" || Array.isArray(byGroup)) throw new Error("Expected fairness report byGroup object");
  if (!metrics || typeof metrics !== "object" || !Number.isFinite(metrics.demographic_parity_difference) || !Number.isFinite(metrics.equalized_odds_difference)) {
    throw new Error("Expected fairness report metrics");
  }
  return parsed as FairnessReport;
}

export function textArray(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error("Expected text array");
  return value as string[];
}

/** Postgres numerics arrive as numbers or strings; NaN and Infinity would silently poison seq checks and scores, so they are rejected. */
export function numberValue(value: unknown): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed)) throw new Error("Expected number");
  return parsed;
}

export function timestamp(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const parsed = new Date(value);
    // An unparseable string would otherwise surface as an opaque "Invalid time value" RangeError.
    if (Number.isNaN(parsed.getTime())) throw new Error(`Expected timestamp in ${key}`);
    return parsed.toISOString();
  }
  throw new Error(`Expected timestamp in ${key}`);
}

export function timestampOrNull(row: Record<string, unknown>, key: string): string | null {
  if (row[key] == null) return null;
  return timestamp(row, key);
}

/** JSON columns may arrive pre-parsed or as text; corrupt text raises a clear error rather than a bare SyntaxError. */
export function jsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error("Expected valid JSON");
  }
}

export function jsonObject(value: unknown): Record<string, string> {
  const parsed = jsonValue(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(parsed)) {
    if (typeof item === "string") out[key] = item;
  }
  return out;
}


/** Candidate evidence must be a JSON array; null or an object would crash downstream consumers that iterate it. */
export function evidenceArray(value: unknown): EvidenceItem[] {
  const parsed = jsonValue(value);
  if (!Array.isArray(parsed)) throw new Error("Expected evidence array");
  const kinds = ["template_similarity", "record_attribute", "capture_quality", "alternative"];
  for (const item of parsed) {
    const entry = item as Partial<EvidenceItem> | null;
    if (!entry || typeof entry !== "object" || typeof entry.summary !== "string" || !kinds.includes(entry.kind as string) || typeof entry.weight !== "number" || !Number.isFinite(entry.weight)) {
      throw new Error("Expected evidence item");
    }
  }
  return parsed as EvidenceItem[];
}
