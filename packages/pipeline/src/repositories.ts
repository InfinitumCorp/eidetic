// © Infinitum Corporation®. All rights reserved.

import type { AuditLog } from "@eidetic/audit";
import type { FairnessReport } from "@eidetic/bias";
import type {
  Actor,
  ConsentGrant,
  LegalBasis,
  PurposeDefinition,
  ReviewRecord,
  SearchRecord,
  StoredCandidate,
  SubjectRecord,
  TemplatePointer,
} from "@eidetic/contracts";

export interface ActorRepository {
  findByTokenHash(tokenHash: string): Promise<Actor | null>;
  get(id: string): Promise<Actor | null>;
  /** Adds the actor; an actor with the same id already there is kept as it is (concurrent first sign-ins). */
  insert(actor: Actor & { tokenHash: string }): Promise<void>;
}

export interface PurposeRepository {
  get(code: string): Promise<PurposeDefinition | null>;
  /**
   * Read a purpose inside a transaction and hold it until the transaction ends: a retirement or edit of that purpose
   * on another instance waits for the commit, and one that committed first is the version read here.
   */
  lock(code: string): Promise<PurposeDefinition | null>;
  list(): Promise<PurposeDefinition[]>;
  upsert(purpose: PurposeDefinition): Promise<void>;
}

export interface SubjectRepository {
  get(cid: string): Promise<SubjectRecord | null>;
  /**
   * Inside a transaction: read the subject and hold it until commit (Postgres SELECT ... FOR UPDATE), so two API
   * instances cannot enroll, withdraw or renew the same person at once on stale reads.
   */
  lock(cid: string): Promise<SubjectRecord | null>;
  list(): Promise<SubjectRecord[]>;
  /** Store a new subject. False, and nothing written, when that CID is already stored (another instance won a race). */
  insert(subject: SubjectRecord): Promise<boolean>;
  update(subject: SubjectRecord): Promise<void>;
}

export interface ConsentRepository {
  insert(consent: ConsentGrant): Promise<void>;
  listForSubject(cid: string): Promise<ConsentGrant[]>;
  /** Every grant of these subjects in one read, each subject's oldest first, as listForSubject() orders them. */
  listForSubjects(cids: string[]): Promise<ConsentGrant[]>;
  withdrawAll(cid: string, at: string): Promise<void>;
  /** Withdraw this subject's granted consent for one purpose. Returns how many grants changed. */
  withdrawPurpose(cid: string, purposeCode: string, at: string): Promise<number>;
  /** Active subjects with a live grant (granted and not expired at `at`). */
  listEligible(purposeCode: string, datasetId: string, legalBasis: LegalBasis, at: string): Promise<SubjectRecord[]>;
}

export interface TemplateRepository {
  insert(pointer: TemplatePointer): Promise<void>;
  activeForCid(cid: string): Promise<TemplatePointer | null>;
  activeForCids(cids: string[]): Promise<TemplatePointer[]>;
  markPurged(cid: string, at: string): Promise<void>;
}

export interface SearchRepository {
  insert(search: SearchRecord): Promise<void>;
  get(id: string): Promise<SearchRecord | null>;
  markDecided(id: string): Promise<void>;
  /** Searches this actor started at or after `since`: those that counted, and those refused for the rate limit. */
  /**
   * This actor's searches created at or after `since`. `counted` leaves out RATE_LIMITED refusals; `oldestCountedAt`
   * is the ISO time of the oldest search that counts, or null when none does.
   */
  countSince(actorId: string, since: string): Promise<{ counted: number; rateLimited: number; oldestCountedAt: string | null }>;
}

export interface CandidateRepository {
  insertMany(candidates: StoredCandidate[]): Promise<void>;
  listForSearch(searchId: string): Promise<StoredCandidate[]>;
  /** Ids of every search this subject came up in as a candidate. */
  searchIdsForCid(cid: string): Promise<string[]>;
}

/** One row of the review queue: the review, its search, the rank-1 candidate and who searched, read together. */
export interface ReviewQueueRow {
  review: ReviewRecord;
  search: SearchRecord;
  top: { cid: string; confidence: number; subjectName: string | null } | null;
  searchedByName: string | null;
}

export interface ReviewQueueOptions {
  searchedBy?: string;
  limit?: number;
}

export interface ReviewRepository {
  insert(review: ReviewRecord): Promise<void>;
  get(id: string): Promise<ReviewRecord | null>;
  /**
   * The queue newest first, in one read instead of several queries per review. `searchedBy` keeps only reviews of
   * searches that actor ran; `limit` keeps the newest that many.
   */
  listQueue(status?: "pending" | "decided", options?: ReviewQueueOptions): Promise<ReviewQueueRow[]>;
  /** How many reviews have this status, without reading them. */
  countByStatus(status: "pending" | "decided"): Promise<number>;
  /**
   * Store a human decision on a review that is still pending. Returns false, and changes nothing, when the review
   * was already decided, so two reviewers deciding at once cannot both win.
   */
  recordDecision(review: ReviewRecord): Promise<boolean>;
  /**
   * Replace the stored notes with "[redacted]" on every review whose search listed this person as a candidate.
   * Erasure calls it: notes can name a candidate, and the name must not come back if the CID is enrolled again.
   */
  scrubNotesForCandidate(cid: string): Promise<void>;
}

export interface BiasRepository {
  save(releaseId: string, report: FairnessReport, at: string): Promise<void>;
  get(releaseId: string): Promise<FairnessReport | null>;
}

export interface Repositories {
  actors: ActorRepository;
  purposes: PurposeRepository;
  subjects: SubjectRepository;
  consents: ConsentRepository;
  templates: TemplateRepository;
  searches: SearchRepository;
  candidates: CandidateRepository;
  reviews: ReviewRepository;
  bias: BiasRepository;
  audit: AuditLog;
}
