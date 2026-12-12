// © Infinitum Corporation®. All rights reserved.

import { AuditLog, type AuditEntry, type AuditRepository, type MerkleCheckpoint, type MerkleFrontier } from "@eidetic/audit";
import type { FairnessReport } from "@eidetic/bias";
import { consentIsLive } from "@eidetic/contracts";
import type {
  Actor,
  ConsentGrant,
  PurposeDefinition,
  ReviewRecord,
  SearchRecord,
  StoredCandidate,
  SubjectRecord,
  TemplatePointer,
} from "@eidetic/contracts";
import type { Repositories } from "./repositories.js";

/**
 * Tables in process memory with the behaviour of the PostgreSQL store (apps/api/src/pg/stores.ts): rows are copied on
 * the way in and out, so a caller changing an object after writing it does not change what is stored.
 */
export class MemoryDatabase {
  readonly actors: Array<Actor & { tokenHash: string }> = [];
  readonly purposes: PurposeDefinition[] = [];
  readonly subjects: SubjectRecord[] = [];
  readonly consents: ConsentGrant[] = [];
  readonly templates: TemplatePointer[] = [];
  readonly searches: SearchRecord[] = [];
  readonly candidates: StoredCandidate[] = [];
  readonly reviews: ReviewRecord[] = [];
  readonly bias: Array<{ releaseId: string; report: FairnessReport; createdAt: string }> = [];
  readonly auditEntries: AuditEntry[] = [];
  readonly checkpoints: MerkleCheckpoint[] = [];
  /** The Merkle frontier after each checkpoint, as Postgres keeps it in audit_checkpoints.frontier. */
  readonly checkpointFrontiers: MerkleFrontier[] = [];
  readonly repos: Repositories;

  constructor() {
    this.repos = {
      actors: {
        findByTokenHash: async (tokenHash) => {
          const actor = this.actors.find((item) => item.tokenHash === tokenHash);
          return actor ? publicActor(actor) : null;
        },
        get: async (id) => {
          const actor = this.actors.find((item) => item.id === id);
          return actor ? publicActor(actor) : null;
        },
        insert: async (actor) => {
          if (this.actors.some((item) => item.id === actor.id)) return;
          refuseDuplicate(this.actors.some((item) => item.tokenHash === actor.tokenHash), "actors_token_hash_key");
          this.actors.push(structuredClone(actor));
        },
      },
      purposes: {
        get: async (code) => clone(this.purposes.find((item) => item.code === code)),
        // One process, one event loop: a read inside the transaction is already current.
        lock: async (code) => clone(this.purposes.find((item) => item.code === code)),
        // As PostgreSQL lists them: by code, compared byte by byte (not by the database's locale).
        list: async () => this.purposes.map((item) => structuredClone(item)).sort((left, right) => codeUnitOrder(left.code, right.code)),
        upsert: async (purpose) => {
          const index = this.purposes.findIndex((item) => item.code === purpose.code);
          if (index === -1) this.purposes.push(structuredClone(purpose));
          else this.purposes[index] = structuredClone(purpose);
        },
      },
      subjects: {
        get: async (cid) => clone(this.subjects.find((item) => item.cid === cid)),
        lock: async (cid) => clone(this.subjects.find((item) => item.cid === cid)),
        // As PostgreSQL lists them: oldest enrolment first, then by CID.
        list: async () =>
          this.subjects
            .map((item) => structuredClone(item))
            .sort((left, right) => Date.parse(left.enrolledAt) - Date.parse(right.enrolledAt) || codeUnitOrder(left.cid, right.cid)),
        insert: async (subject) => {
          if (this.subjects.some((item) => item.cid === subject.cid)) return false;
          this.subjects.push(structuredClone(subject));
          return true;
        },
        update: async (subject) => {
          const index = this.subjects.findIndex((item) => item.cid === subject.cid);
          if (index === -1) throw new Error("subject missing");
          this.subjects[index] = structuredClone(subject);
        },
      },
      consents: {
        insert: async (consent) => {
          refuseDuplicate(this.consents.some((item) => item.id === consent.id), "consents_pkey");
          refuseMissing(this.subjects.some((item) => item.cid === consent.cid), "consents_cid_fkey");
          this.consents.push(structuredClone(consent));
        },
        listForSubject: async (cid) => grantOrder(this.consents.filter((item) => item.cid === cid)),
        listForSubjects: async (cids) => {
          const wanted = new Set(cids);
          return grantOrder(this.consents.filter((item) => wanted.has(item.cid)));
        },
        withdrawAll: async (cid, at) => {
          for (const consent of this.consents) {
            if (consent.cid === cid && consent.status === "granted") {
              consent.status = "withdrawn";
              consent.withdrawnAt = at;
            }
          }
        },
        withdrawPurpose: async (cid, purposeCode, at) => {
          let changed = 0;
          for (const consent of this.consents) {
            if (consent.cid === cid && consent.purposeCode === purposeCode && consent.status === "granted") {
              consent.status = "withdrawn";
              consent.withdrawnAt = at;
              changed += 1;
            }
          }
          return changed;
        },
        listEligible: async (purposeCode, datasetId, legalBasis, at) => {
          const seen = new Map<string, SubjectRecord>();
          for (const consent of this.consents) {
            if (!consentIsLive(consent, at) || consent.purposeCode !== purposeCode || consent.legalBasis !== legalBasis) continue;
            if (!consent.datasetIds.includes(datasetId)) continue;
            const subject = this.subjects.find((item) => item.cid === consent.cid && item.status === "active");
            if (subject) seen.set(subject.cid, structuredClone(subject));
          }
          // As PostgreSQL lists them: by CID, compared byte by byte.
          return [...seen.values()].sort((left, right) => codeUnitOrder(left.cid, right.cid));
        },
      },
      templates: {
        insert: async (pointer) => {
          refuseDuplicate(this.templates.some((item) => item.id === pointer.id), "template_pointers_pkey");
          refuseMissing(this.subjects.some((item) => item.cid === pointer.cid), "template_pointers_cid_fkey");
          this.templates.push(structuredClone(pointer));
        },
        activeForCid: async (cid) => latestActive(this.templates, [cid])[0] ?? null,
        activeForCids: async (cids) => latestActive(this.templates, cids),
        markPurged: async (cid, at) => {
          for (const pointer of this.templates) {
            if (pointer.cid === cid && pointer.purgedAt === null) pointer.purgedAt = at;
          }
        },
      },
      searches: {
        insert: async (search) => {
          refuseDuplicate(this.searches.some((item) => item.id === search.id), "searches_pkey");
          this.searches.push(structuredClone(search));
        },
        get: async (id) => clone(this.searches.find((item) => item.id === id)),
        markDecided: async (id) => {
          const search = this.searches.find((item) => item.id === id);
          if (!search) throw new Error("search missing");
          search.status = "decided";
        },
        countSince: async (actorId, since) => {
          const mine = this.searches.filter((item) => item.actorId === actorId && item.createdAt >= since);
          const counted = mine.filter((item) => item.denialCode !== "RATE_LIMITED");
          const oldestCountedAt = counted.reduce<string | null>((oldest, item) => (oldest === null || item.createdAt < oldest ? item.createdAt : oldest), null);
          return { counted: counted.length, rateLimited: mine.length - counted.length, oldestCountedAt };
        },
      },
      candidates: {
        insertMany: async (candidates) => {
          // Row by row, as Postgres inserts them: a refused row stops the batch (the transaction then rolls back).
          for (const candidate of candidates) {
            refuseDuplicate(this.candidates.some((item) => item.id === candidate.id), "match_candidates_pkey");
            refuseMissing(this.searches.some((item) => item.id === candidate.searchId), "match_candidates_search_id_fkey");
            this.candidates.push(structuredClone(candidate));
          }
        },
        listForSearch: async (searchId) =>
          this.candidates
            .filter((item) => item.searchId === searchId)
            .sort((left, right) => left.rank - right.rank)
            .map((item) => structuredClone(item)),
        searchIdsForCid: async (cid) => [...new Set(this.candidates.filter((item) => item.cid === cid).map((item) => item.searchId))],
      },
      reviews: {
        insert: async (review) => {
          refuseDuplicate(this.reviews.some((item) => item.id === review.id), "reviews_pkey");
          refuseDuplicate(this.reviews.some((item) => item.searchId === review.searchId), "reviews_search_id_key");
          refuseMissing(this.searches.some((item) => item.id === review.searchId), "reviews_search_id_fkey");
          this.reviews.push(structuredClone(review));
        },
        get: async (id) => clone(this.reviews.find((item) => item.id === id)),
        listQueue: async (status, options) => {
          const rows = [];
          // Newest insert first, so reviews created in the same millisecond still list newest first.
          for (const review of [...this.reviews].reverse()) {
            if (status && review.status !== status) continue;
            const search = this.searches.find((item) => item.id === review.searchId);
            if (!search) continue;
            if (options?.searchedBy !== undefined && search.actorId !== options.searchedBy) continue;
            const top = this.candidates.find((item) => item.searchId === search.id && item.rank === 1);
            const subject = top ? this.subjects.find((item) => item.cid === top.cid) : undefined;
            const actor = this.actors.find((item) => item.id === search.actorId);
            rows.push({
              review: structuredClone(review),
              search: structuredClone(search),
              top: top ? { cid: top.cid, confidence: top.confidence, subjectName: subject?.displayName ?? null } : null,
              searchedByName: actor?.displayName ?? null,
            });
          }
          const sorted = rows.sort((left, right) =>
            left.review.createdAt < right.review.createdAt ? 1 : left.review.createdAt > right.review.createdAt ? -1 : 0,
          );
          return options?.limit !== undefined ? sorted.slice(0, options.limit) : sorted;
        },
        countByStatus: async (status) => this.reviews.filter((item) => item.status === status).length,
        recordDecision: async (review) => {
          const index = this.reviews.findIndex((item) => item.id === review.id);
          if (index === -1) throw new Error("review missing");
          if (this.reviews[index].status !== "pending") return false;
          this.reviews[index] = structuredClone(review);
          return true;
        },
        scrubNotesForCandidate: async (cid) => {
          const searches = new Set(this.candidates.filter((item) => item.cid === cid).map((item) => item.searchId));
          for (const review of this.reviews) {
            if (review.notes !== null && searches.has(review.searchId)) review.notes = "[redacted]";
          }
        },
      },
      bias: {
        save: async (releaseId, report, at) => {
          const index = this.bias.findIndex((item) => item.releaseId === releaseId);
          const row = { releaseId, report: structuredClone(report), createdAt: at };
          if (index === -1) this.bias.push(row);
          else this.bias[index] = row;
        },
        get: async (releaseId) => clone(this.bias.find((item) => item.releaseId === releaseId)?.report),
      },
      audit: new AuditLog(new MemoryAuditRepository(this)),
    };
  }

  /** The tail of the transaction queue. Transactions run one at a time, like rows held under a Postgres lock. */
  private transactions: Promise<unknown> = Promise.resolve();

  /**
   * Run `fn` as a transaction: if it throws, every table is put back as it was, the way Postgres rolls back.
   * Transactions run one after another, so a rollback never undoes another transaction's writes.
   */
  transaction<T>(fn: (repos: Repositories) => Promise<T>): Promise<T> {
    const run = this.transactions.then(async () => {
      const snapshot = this.tables().map((table) => structuredClone(table));
      try {
        return await fn(this.repos);
      } catch (error) {
        this.tables().forEach((table, index) => table.splice(0, table.length, ...(snapshot[index] as never[])));
        throw error;
      }
    });
    this.transactions = run.catch(() => undefined);
    return run;
  }

  private tables(): unknown[][] {
    return [this.actors, this.purposes, this.subjects, this.consents, this.templates, this.searches, this.candidates, this.reviews, this.bias, this.auditEntries, this.checkpoints, this.checkpointFrontiers];
  }
}

/**
 * Oldest grant first; grants made at the same moment by purpose code, as Postgres reads them. Postgres then orders by
 * id; here insertion order decides, which only differs for one purpose granted twice in the same millisecond.
 */
function grantOrder(grants: ConsentGrant[]): ConsentGrant[] {
  const key = (grant: ConsentGrant) => [grant.grantedAt, grant.purposeCode];
  return grants
    .map((grant) => structuredClone(grant))
    .sort((left, right) => {
      const [a, b] = [key(left), key(right)];
      for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
      return 0;
    });
}

function clone<T>(item: T | undefined): T | null {
  return item === undefined ? null : structuredClone(item);
}

function publicActor(actor: Actor & { tokenHash: string }): Actor {
  return { id: actor.id, displayName: actor.displayName, role: actor.role };
}

function latestActive(templates: TemplatePointer[], cids: string[]): TemplatePointer[] {
  const wanted = new Set(cids);
  const best = new Map<string, TemplatePointer>();
  for (const pointer of templates) {
    if (!wanted.has(pointer.cid) || pointer.purgedAt) continue;
    const current = best.get(pointer.cid);
    // Newest first, then the higher id, the same total order the PostgreSQL store uses.
    if (!current || current.createdAt < pointer.createdAt || (current.createdAt === pointer.createdAt && current.id < pointer.id)) {
      best.set(pointer.cid, pointer);
    }
  }
  return [...best.values()].map((item) => structuredClone(item));
}

class MemoryAuditRepository implements AuditRepository {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly db: MemoryDatabase) {}

  append(build: Parameters<AuditRepository["append"]>[0]) {
    const run = this.chain.then(async () => {
      const last = this.db.auditEntries.at(-1) ?? null;
      // Like Postgres: the head checkpoint's frontier, and every hash only when that frontier is missing.
      const frontier = this.db.checkpointFrontiers.at(-1) ?? null;
      const covered = frontier !== null && frontier.size === this.db.auditEntries.length;
      const built = await build({
        last,
        nextSeq: (last?.seq ?? 0) + 1,
        frontier: covered ? structuredClone(frontier) : null,
        ...(covered ? {} : { hashes: this.db.auditEntries.map((entry) => entry.hash) }),
      });
      this.db.auditEntries.push(structuredClone(built.entry));
      this.db.checkpoints.push(structuredClone(built.checkpoint));
      this.db.checkpointFrontiers.push(structuredClone(built.frontier));
      return { entry: built.entry, checkpoint: built.checkpoint };
    });
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  list(): Promise<AuditEntry[]> {
    return Promise.resolve(structuredClone(this.db.auditEntries));
  }

  checkpoints(): Promise<MerkleCheckpoint[]> {
    return Promise.resolve(structuredClone(this.db.checkpoints));
  }

  sealBlank(throughSeq: number, signature: string): Promise<void> {
    const checkpoint = this.db.checkpoints.find((item) => item.throughSeq === throughSeq);
    if (checkpoint && !checkpoint.signature.startsWith("ed25519:")) checkpoint.signature = signature;
    return Promise.resolve();
  }
}

function codeUnitOrder(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** The unique keys of apps/api/migrations, so a test against this store fails where Postgres would refuse the row. */
function refuseDuplicate(exists: boolean, constraint: string): void {
  if (exists) throw new Error(`duplicate key value violates unique constraint "${constraint}"`);
}

/** The foreign keys of apps/api/migrations: a row pointing at a subject or search that is not stored is refused. */
function refuseMissing(found: boolean, constraint: string): void {
  if (!found) throw new Error(`insert violates foreign key constraint "${constraint}"`);
}
