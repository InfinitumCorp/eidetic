// © Infinitum Corporation®. All rights reserved.

import type { MerkleCheckpoint, TrillianCheckpointPort } from "@eidetic/audit";
import { evaluateFairness, evaluateFixtureFairness, type EvaluationCase, type FairnessReport } from "@eidetic/bias";
import { buildConsentReceipt, type ConsentReceiptCredential, type FidesConsentPort } from "@eidetic/consent";
import {
  CID_PATTERN,
  CODE_PATTERN,
  EideticError,
  LEGAL_BASES,
  LocalPatternRedactor,
  canonicalJson,
  sha256Hex,
  isOutOfScope,
  ROLES,
  assertRecordAttributes,
  clipMessage,
  consentIsLive,
  type Actor,
  type AuditAttestation,
  type ConsentGrant,
  type DenialCode,
  type Edition,
  type EvidenceItem,
  type LegalBasis,
  type PurposeDefinition,
  type Role,
  type SubjectRecord,
  type TemplatePointer,
  type TextRedactor,
} from "@eidetic/contracts";
import type { MatcherAdapter } from "@eidetic/matcher";
import { evaluateMilEdition } from "@eidetic/mil";
import type { GeoRoutingAnnotation, PolicyDecider, PolicyDecision } from "@eidetic/policy";
import type { Repositories, ReviewQueueOptions } from "./repositories.js";

/** Replaces a person's display name after an erasure. The CID stays so the audit chain remains verifiable. */
const ERASED_DISPLAY_NAME = "Erased subject";

export interface IdFactory {
  id: (prefix: string) => string;
  cid: () => string;
}

export interface AuditReceipt {
  seq: number;
  hash: string;
  merkleRoot: string;
}

export interface SubjectView {
  cid: string;
  displayName: string;
  status: "active" | "withdrawn";
  enrolledAt: string;
  withdrawnAt: string | null;
  recordAttributes: Record<string, string>;
  consents: Array<{
    purposeCode: string;
    datasetIds: string[];
    legalBasis: LegalBasis;
    status: "granted" | "withdrawn";
    expiresAt: string | null;
    /** True when the grant is still marked granted but its expiry has passed. */
    expired: boolean;
    receiptHash: string;
  }>;
  template: { present: boolean; quality: number | null };
}

export type CandidateConsent = "granted" | "withdrawn" | "expired";

export interface SearchResult {
  searchId: string;
  reviewId: string;
  status: "pending_review";
  finalDecision: null;
  matchRan: true;
  message: string;
  model: MatcherAdapter["model"];
  candidates: Array<{
    cid: string;
    displayName: string;
    confidence: number;
    rank: number;
    evidence: EvidenceItem[];
    /** The candidate's consent for this search's purpose, legal basis and dataset, as of when it is read. */
    consentStatus: CandidateConsent;
  }>;
  audit: AuditReceipt;
  geoRouting?: GeoRoutingAnnotation;
}

export interface SubjectAccessReport {
  generatedAt: string;
  generatedBy: { id: string; role: Role };
  subject: SubjectView;
  /** Audit entries that name this subject or list them as a match candidate, oldest first. */
  activity: Array<{
    seq: number;
    recordedAt: string;
    action: string;
    actorId: string;
    /**
     * "named": the entry is about this person (enrolled, withdrawn, searched for, or the one a reviewer confirmed).
     * "candidate": they were listed in a search's results. A review decision on such a row is about the search: a
     * "confirm" there confirmed someone else, since the person a reviewer confirms is named on their own row.
     */
    involvement: "named" | "candidate";
    outcome: string;
    message: string;
    purposeCode?: string;
    datasetId?: string;
    decision?: string;
    hash: string;
  }>;
  /** The audit entry that records this export. */
  audit: { seq: number; hash: string };
  note: string;
}

/** Counts over a recent window, read from the audit log. No subject identifiers, only codes and totals. */
export interface UsageStats {
  since: string;
  hours: number;
  searches: { total: number; ran: number; refused: number };
  byPurpose: Array<{ purposeCode: string; ran: number; refused: number }>;
  refusalsByCode: Array<{ code: string; count: number }>;
  decisions: { confirm: number; reject: number; inconclusive: number; refused: number };
  pendingReviews: number;
}

export interface ConsentSweepResult {
  checkedAt: string;
  /** Subjects whose sealed template was purged because no consent grant is live any more. */
  purged: Array<{ cid: string; seq: number; hash: string }>;
}

export interface ReviewSummary {
  reviewId: string;
  status: "pending" | "decided";
  decision: "confirm" | "reject" | "inconclusive" | null;
  finalDecision: "confirm" | "reject" | "inconclusive" | null;
  searchId: string;
  purposeCode: string;
  datasetId: string;
  legalBasis: LegalBasis;
  edition: Edition;
  createdAt: string;
  topConfidence: number | null;
  topCid: string | null;
  subjectName: string | null;
  searchedBy: { id: string; displayName: string };
}

export interface ReviewDetail extends ReviewSummary {
  notes: string | null;
  selectedCid: string | null;
  candidates: SearchResult["candidates"];
}

export interface DecisionResult {
  reviewId: string;
  searchId: string;
  finalDecision: "confirm" | "reject" | "inconclusive";
  selectedCid: string | null;
  matchRan: false;
  message: string;
  audit: AuditReceipt;
}

interface ServiceDeps {
  repos: Repositories;
  transaction: <T>(fn: (repos: Repositories) => Promise<T>) => Promise<T>;
  matcher: MatcherAdapter;
  policy: PolicyDecider;
  redactor: TextRedactor;
  fides: FidesConsentPort;
  trillian: TrillianCheckpointPort;
  milEnabled: boolean;
  now: () => Date;
  ids: IdFactory;
  /**
   * Optional cyber-routing annotation. When omitted, search behaves as before.
   * The callback must not change allow or deny. Identity matching ignores it.
   */
  annotatePolicy?: (
    decision: PolicyDecision,
    routing: { ip?: string; domain?: string } | undefined,
  ) => PolicyDecision & { geoRouting?: GeoRoutingAnnotation };
  /** Most searches one actor may start in a rolling hour. Unset or 0 means no limit. */
  searchLimitPerHour?: number;
}

export interface SearchInput {
  actor: Actor;
  purposeCode: string;
  legalBasis: LegalBasis;
  datasetId: string;
  edition: Edition;
  image: Uint8Array;
  subjectCid?: string;
  recordHints?: Record<string, string>;
  routing?: { ip?: string; domain?: string };
}

type PurposeRefusal = "PURPOSE_INACTIVE" | "DATASET_OUT_OF_SCOPE" | "LEGAL_BASIS_REJECTED";


/**
 * True when one of these consents was withdrawn after the search ran. Renewal adds a grant and leaves the old one to
 * expire (never withdrawn), so a renewed consent does not count; a withdrawal followed by a new enrollment does.
 * Instants are compared as times, not text; a withdrawal time that does not parse counts as after the search.
 */
function withdrawnSinceSearch(consents: ConsentGrant[], searchCreatedAt: string): boolean {
  const searched = Date.parse(searchCreatedAt);
  return consents.some((consent) => {
    if (consent.withdrawnAt === null) return false;
    const withdrawn = Date.parse(consent.withdrawnAt);
    return !Number.isFinite(withdrawn) || !Number.isFinite(searched) || withdrawn > searched;
  });
}
export class EideticService {
  /** The tail of each account's search queue, while a search limit is set. See search(). */
  private readonly searchQueues = new Map<string, Promise<unknown>>();
  /** The tail of each subject's queue of consent changes (enroll, withdraw, renew). See bySubject(). */
  private readonly subjectQueues = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: ServiceDeps) {}

  /**
   * Run consent changes for one subject one after another inside this process, so a withdrawal and an enrollment
   * (or two withdrawals) cannot both act on the same stale read. Across API instances the transaction's
   * subjects.lock() does the same job.
   */
  private bySubject<T>(cid: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.subjectQueues.get(cid) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.subjectQueues.set(cid, tail);
    void tail.then(() => {
      if (this.subjectQueues.get(cid) === tail) this.subjectQueues.delete(cid);
    });
    return run;
  }

  async enroll(input: {
    actor: Actor;
    displayName: string;
    image: Uint8Array;
    cid?: string;
    purposes: Array<{ purposeCode: string; datasetIds: string[]; expiresAt?: string }>;
    legalBasis: LegalBasis;
    recordAttributes?: Record<string, string>;
  }): Promise<{ cid: string; status: "active"; templateStored: true; quality: number; displayName: string; receipts: Array<{ purposeCode: string; receiptHash: string }> }> {
    this.requireRole(input.actor, "admin", "Only an admin can record enrollment and consent.");
    const displayName = cleanName(input.displayName);
    const attributes = assertRecordAttributes(input.recordAttributes);
    if (input.purposes.length === 0) {
      throw new EideticError("CONSENT_REQUIRED", "Enrollment needs at least one purpose the subject agreed to.", 422, false);
    }
    // One grant per purpose: a purpose listed twice would store two grants (and two receipts) for one agreement.
    if (new Set(input.purposes.map((requested) => requested.purposeCode)).size !== input.purposes.length) {
      throw new EideticError("VALIDATION", "Each purpose can appear only once in an enrollment.", 422, false);
    }
    const cid = input.cid ?? this.deps.ids.cid();
    if (!CID_PATTERN.test(cid)) {
      throw new EideticError("VALIDATION", "A Cumulus://ID™ style subject id must look like cid://infinitum/<id>.", 422, false);
    }
    // A dataset listed twice is one dataset: stored once, so the grant compares equal to its receipt on re-enrollment.
    const purposes = input.purposes.map((requested) => ({ ...requested, datasetIds: [...new Set(requested.datasetIds)] }));
    return this.bySubject(cid, () => this.enrollSubject({ ...input, purposes }, cid, displayName, attributes));
  }

  private async enrollSubject(
    input: Parameters<EideticService["enroll"]>[0],
    cid: string,
    displayName: string,
    attributes: Record<string, string>,
  ): ReturnType<EideticService["enroll"]> {
    for (const requested of input.purposes) {
      const purpose = await this.requirePurpose(requested.purposeCode);
      if (!purpose.legalBases.includes(input.legalBasis)) {
        throw new EideticError("LEGAL_BASIS_REJECTED", `Purpose ${purpose.code} does not allow legal basis ${input.legalBasis}.`, 422, false);
      }
      if (requested.datasetIds.length === 0 || requested.datasetIds.some((datasetId) => !purpose.datasetIds.includes(datasetId))) {
        throw new EideticError("DATASET_OUT_OF_SCOPE", `Consent datasets must already belong to purpose ${purpose.code}.`, 422, false);
      }
    }
    const enrolledAt = this.deps.now();
    const expiries = input.purposes.map((requested) => {
      if (!requested.expiresAt) return null;
      const at = new Date(requested.expiresAt);
      if (Number.isNaN(at.getTime())) {
        throw new EideticError("VALIDATION", `Consent expiry for ${requested.purposeCode} is not a valid date.`, 422, false);
      }
      if (at.getTime() <= enrolledAt.getTime()) {
        throw new EideticError("VALIDATION", `Consent expiry for ${requested.purposeCode} has to be in the future.`, 422, false);
      }
      return at.toISOString();
    });
    const expiryFor = (requested: (typeof input.purposes)[number]) => expiries[input.purposes.indexOf(requested)] ?? null;

    const existing = await this.deps.repos.subjects.get(cid);
    const existingTemplate = existing ? await this.deps.repos.templates.activeForCid(cid) : null;
    // A live pointer whose template is no longer in the store (a withdrawal or sweep purged it, then its commit
    // failed) can never match. Re-enrolling captures a new template instead of reporting the person matchable.
    const staleTemplate = existing?.status === "active" && existingTemplate !== null && (await this.templateGone(existingTemplate.storeKey));
    const needTemplate = !existing || existing.status === "withdrawn" || !existingTemplate || staleTemplate;
    let created: { templateRef: string; quality: number } | null = null;
    const pushed: ConsentReceiptCredential[] = [];
    try {
      if (needTemplate) {
        try {
          created = await this.deps.matcher.enroll(input.image);
        } catch (error) {
          // A known refusal (no face found, poor capture) keeps its own code and message. A sidecar that is down or
          // timed out is a 502 the desk can name, as a search answers, not an unexplained 500.
          if (error instanceof EideticError) throw error;
          throw new EideticError("MATCHER_UNAVAILABLE", "Enrollment failed in the matcher. Nothing was recorded. Try again later.", 502, false);
        }
      }
      const now = enrolledAt.toISOString();
      const existingConsents = existing ? await this.deps.repos.consents.listForSubject(cid) : [];
      // An expired grant does not cover a new request, so re-enrolling renews it.
      const freshAgainst = (consents: typeof existingConsents) =>
        input.purposes.filter((requested) => {
          return !consents.some(
            (consent) =>
              consentIsLive(consent, now) &&
              consent.purposeCode === requested.purposeCode &&
              consent.legalBasis === input.legalBasis &&
              sameSet(consent.datasetIds, requested.datasetIds),
          );
        });
      const fresh = freshAgainst(existingConsents);
      const receipts = fresh.map((requested) => {
        const receipt = buildConsentReceipt({
          cid,
          purposeCode: requested.purposeCode,
          datasetIds: requested.datasetIds,
          legalBasis: input.legalBasis,
          status: "granted",
          at: now,
          expiresAt: expiryFor(requested),
        });
        return { requested, hash: receipt.proof.payloadHash, receipt };
      });
      // Fides hears of a grant before it is stored, so a Fides refusal stops the enrollment. If the store then
      // fails, the grants Fides already took are withdrawn there again (see the catch below).
      for (const item of receipts) {
        await this.deps.fides.pushPreference(item.receipt);
        pushed.push(item.receipt);
      }

      const checkpoint = await this.deps.transaction(async (tx) => {
        // Re-read under the subject's lock. If a withdrawal or another enrollment landed since the reads above,
        // refuse rather than write over it: a withdrawal must never be silently undone.
        const locked = await tx.subjects.lock(cid);
        const lockedTemplate = locked ? await tx.templates.activeForCid(cid) : null;
        if ((locked?.status ?? null) !== (existing?.status ?? null) || (lockedTemplate?.id ?? null) !== (existingTemplate?.id ?? null)) {
          throw new EideticError("CONSENT_WITHDRAWN", "This subject's consent changed while enrolling. Nothing was recorded. Try again.", 409, false);
        }
        // A purpose withdrawn (or granted) by another instance since the read above changes which grants this
        // enrollment must record. Refuse rather than answer that a now-withdrawn purpose is still covered.
        if (existing) {
          const lockedFresh = freshAgainst(await tx.consents.listForSubject(cid));
          if (lockedFresh.length !== fresh.length || lockedFresh.some((requested, i) => requested !== fresh[i])) {
            throw new EideticError("CONSENT_WITHDRAWN", "This subject's consent changed while enrolling. Nothing was recorded. Try again.", 409, false);
          }
        }
        const subject = {
          cid,
          displayName,
          status: "active" as const,
          recordAttributes: attributes,
          enrolledAt: existing?.enrolledAt ?? now,
          withdrawnAt: null,
        };
        // No row was there to lock, so another API instance can enroll the same new CID at the same moment. The
        // insert reports it, and this attempt stops the same way as any other change that landed meanwhile.
        if (!existing) {
          if (!(await tx.subjects.insert(subject))) {
            throw new EideticError("CONSENT_WITHDRAWN", "This subject's consent changed while enrolling. Nothing was recorded. Try again.", 409, false);
          }
        } else await tx.subjects.update(subject);
        if (created) {
          // The old pointer is retired, so only the new template is live. A stale one has no stored template left; a
          // withdrawn subject's leftover one still has, and it is purged here (before the commit, which fails closed
          // like a withdrawal). Left live, it stayed in the store with nothing that would ever purge it.
          if (lockedTemplate) {
            if (!staleTemplate) await this.deps.matcher.purge(lockedTemplate.storeKey);
            await tx.templates.markPurged(cid, now);
          }
          await tx.templates.insert({
            id: this.deps.ids.id("tpl"),
            cid,
            storeKey: created.templateRef,
            quality: created.quality,
            modelName: this.deps.matcher.model.name,
            modelVersion: this.deps.matcher.model.version,
            createdAt: now,
            purgedAt: null,
          });
        }
        let last: MerkleCheckpoint | null = null;
        for (const item of receipts) {
          await tx.consents.insert({
            id: this.deps.ids.id("con"),
            cid,
            purposeCode: item.requested.purposeCode,
            datasetIds: item.requested.datasetIds,
            legalBasis: input.legalBasis,
            status: "granted",
            grantedAt: now,
            withdrawnAt: null,
            expiresAt: expiryFor(item.requested),
            receiptHash: item.hash,
          });
          const recorded = await tx.audit.record({
            actorId: input.actor.id,
            action: "enroll",
            recordedAt: now,
            attestation: {
              outcome: "recorded",
              matchRan: false,
              subjectCid: cid,
              purposeCode: item.requested.purposeCode,
              datasetId: item.requested.datasetIds[0],
              legalBasis: input.legalBasis,
              sealedStorePurged: false,
              receiptHash: item.hash,
              model: `${this.deps.matcher.model.name}@${this.deps.matcher.model.version}`,
              message: "Consent recorded. The biometric template stays in the sealed store and is not part of this attestation.",
            },
          });
          last = recorded.checkpoint;
        }
        // No new consent, but the record changed (name, attributes, a new template, or a withdrawn subject made
        // active again): that is still a change to a person's data, so it is audited.
        const changed =
          created !== null ||
          !existing ||
          existing.status !== "active" ||
          existing.displayName !== displayName ||
          // Key order is not a change: Postgres jsonb hands attributes back in its own key order.
          canonicalJson(existing.recordAttributes ?? {}) !== canonicalJson(attributes ?? {});
        if (receipts.length === 0 && changed) {
          const recorded = await tx.audit.record({
            actorId: input.actor.id,
            action: "enroll",
            recordedAt: now,
            attestation: {
              outcome: "recorded",
              matchRan: false,
              subjectCid: cid,
              legalBasis: input.legalBasis,
              sealedStorePurged: false,
              ...(created ? { model: `${this.deps.matcher.model.name}@${this.deps.matcher.model.version}` } : {}),
              message: created
                ? "Subject record updated and a new template sealed under existing consent. No new consent receipt."
                : "Subject record updated under existing consent. No new consent receipt.",
            },
          });
          last = recorded.checkpoint;
        }
        return last;
      });
      if (checkpoint) await this.submit(checkpoint);
      const template = created ?? existingTemplate;
      return {
        cid,
        status: "active",
        templateStored: true,
        quality: template?.quality ?? 0,
        displayName,
        receipts: receipts.map((item) => ({ purposeCode: item.requested.purposeCode, receiptHash: item.hash })),
      };
    } catch (error) {
      // A COMMIT whose reply was lost (the connection dropped just then) may still have committed. Only undo what the
      // database does not hold: deleting a template it points at would leave the person unmatchable, and telling Fides
      // "withdrawn" would contradict the ledger. When the ledger cannot be read, clean up as before.
      if (await this.enrollmentStands(cid, created?.templateRef ?? null, pushed, enrolledAt.toISOString())) throw error;
      if (created) {
        try {
          await this.deps.matcher.purge(created.templateRef);
        } catch (purgeError) {
          // Fides still has to hear that its grants were not stored, and the caller gets the error that stopped them.
          // Nothing points at the sealed blob any more, so nothing else will remove it: the log names its opaque
          // store key (no person's data) so an operator can delete it by hand.
          console.error(
            JSON.stringify({
              level: "error",
              msg: "unstored template not purged; delete it from the biometric store",
              storeKey: created.templateRef,
              error: purgeError instanceof Error ? purgeError.name : "unknown",
            }),
          );
        }
      }
      await this.tellFidesLedger(cid, pushed);
      throw error;
    }
  }

  /** Whether this enrollment's writes are in the database after all: its new template pointer, or its new grants. */
  private async enrollmentStands(cid: string, templateRef: string | null, pushed: ConsentReceiptCredential[], at: string): Promise<boolean> {
    if (!templateRef && pushed.length === 0) return false;
    try {
      if (templateRef) return (await this.deps.repos.templates.activeForCid(cid))?.storeKey === templateRef;
      const hashes = new Set(pushed.map((receipt) => receipt.proof.payloadHash));
      return (await this.deps.repos.consents.listForSubject(cid)).some(
        (consent) => consent.status === "granted" && consent.grantedAt === at && hashes.has(consent.receiptHash),
      );
    } catch {
      return false;
    }
  }

  /**
   * After an enrollment that stored nothing, tell Fides what the local ledger holds for each grant it already took:
   * the grant that stands there (another enrollment of the same person won a race), or a withdrawal. When the ledger
   * cannot be read, every grant is reported withdrawn, as before.
   */
  private async tellFidesLedger(cid: string, pushed: ConsentReceiptCredential[]): Promise<void> {
    if (pushed.length === 0) return;
    const at = this.deps.now().toISOString();
    const ledger = await (async () => {
      const subject = await this.deps.repos.subjects.get(cid);
      return subject?.status === "active" ? await this.deps.repos.consents.listForSubject(cid) : [];
    })().catch(() => [] as ConsentGrant[]);
    const withdrawn: Array<{ cid: string; purposeCode: string; datasetIds: string[]; legalBasis: LegalBasis }> = [];
    for (const receipt of pushed) {
      const grant = receipt.credentialSubject;
      const standing = ledger.find(
        (consent) =>
          consentIsLive(consent, at) &&
          consent.purposeCode === grant.purposeCode &&
          consent.legalBasis === grant.legalBasis &&
          sameSet(consent.datasetIds, grant.datasetIds),
      );
      if (!standing) {
        withdrawn.push({ cid, ...grant });
        continue;
      }
      const restored = buildConsentReceipt({
        cid,
        purposeCode: standing.purposeCode,
        datasetIds: standing.datasetIds,
        legalBasis: standing.legalBasis,
        status: "granted",
        at: standing.grantedAt,
        expiresAt: standing.expiresAt,
      });
      await this.deps.fides.pushPreference(restored).catch((error: unknown) => {
        console.error(JSON.stringify({ level: "warn", msg: "fides grant not restored", purposeCode: standing.purposeCode, error: error instanceof Error ? error.name : "unknown" }));
      });
    }
    await this.tellFidesWithdrawn(withdrawn, at);
  }

  /**
   * Tell Fides that grants were withdrawn. The local consent ledger is authoritative and a withdrawal always
   * stands, so a Fides failure is logged (without the subject) and does not undo it.
   */
  private async tellFidesWithdrawn(
    grants: Array<{ cid: string; purposeCode: string; datasetIds: string[]; legalBasis: LegalBasis }>,
    at: string,
  ): Promise<void> {
    for (const grant of grants) {
      try {
        await this.deps.fides.pushPreference(
          buildConsentReceipt({ cid: grant.cid, purposeCode: grant.purposeCode, datasetIds: grant.datasetIds, legalBasis: grant.legalBasis, status: "withdrawn", at }),
        );
      } catch (error) {
        console.error(JSON.stringify({ level: "warn", msg: "fides withdrawal not delivered", purposeCode: grant.purposeCode, error: error instanceof Error ? error.name : "unknown" }));
      }
    }
  }

  async withdraw(actor: Actor, cid: string): Promise<SubjectView> {
    this.requireRole(actor, "admin", "Only an admin can record a consent withdrawal.");
    return this.bySubject(cid, () => this.withdrawSubject(actor, cid));
  }

  private async withdrawSubject(actor: Actor, cid: string): Promise<SubjectView> {
    const now = this.deps.now().toISOString();
    let withdrawn: ConsentGrant[] = [];
    // Read and decide under the subject's lock, so a second withdrawal (a double click, a retry, another instance)
    // waits for the first and then sees it.
    const checkpoint = await this.deps.transaction(async (tx) => {
      const subject = await tx.subjects.lock(cid);
      if (!subject) throw new EideticError("NOT_FOUND", "No enrolled subject uses that CID.", 404, false);
      const active = await tx.templates.activeForCid(cid);
      // A repeat records nothing new. A withdrawn subject that somehow still has a live template is not a repeat:
      // that template is purged and audited below.
      if (subject.status === "withdrawn" && !active) {
        throw new EideticError("CONSENT_WITHDRAWN", "This subject already withdrew all consent.", 409, false);
      }
      // Purged before the commit: if the commit then fails, the template is gone and the row still points at it,
      // which fails closed (no match can use it).
      if (active) await this.deps.matcher.purge(active.storeKey);
      await tx.subjects.update({ ...subject, status: "withdrawn", withdrawnAt: subject.withdrawnAt ?? now });
      withdrawn = (await tx.consents.listForSubject(cid)).filter((consent) => consent.status === "granted");
      await tx.consents.withdrawAll(cid, now);
      await tx.templates.markPurged(cid, now);
      const recorded = await tx.audit.record({
        actorId: actor.id,
        action: "withdraw",
        recordedAt: now,
        attestation: {
          outcome: "recorded",
          matchRan: false,
          subjectCid: cid,
          sealedStorePurged: true,
          message: "Consent withdrawn. Sealed templates were purged. This attestation has no biometric payload.",
        },
      });
      return recorded.checkpoint;
    });
    await this.submit(checkpoint);
    await this.tellFidesWithdrawn(withdrawn, now);
    return this.subjectView(cid);
  }

  /**
   * Erase one person's personal data (a right-to-erasure request). Consents are withdrawn and any sealed template is
   * purged, as in a full withdrawal. The display name and record attributes are then replaced with a neutral
   * placeholder. The CID stays: audit entries and the hash chain refer to it, and the chain must stay verifiable.
   * The erasure is one transaction with one audit entry. Repeating it is safe: it records another entry and changes nothing.
   */
  async eraseSubject(actor: Actor, cid: string): Promise<SubjectView> {
    this.requireRole(actor, "admin", "Only an admin can erase a subject's personal data.");
    return this.bySubject(cid, () => this.eraseSubjectData(actor, cid));
  }

  private async eraseSubjectData(actor: Actor, cid: string): Promise<SubjectView> {
    const now = this.deps.now().toISOString();
    let withdrawn: ConsentGrant[] = [];
    const checkpoint = await this.deps.transaction(async (tx) => {
      const subject = await tx.subjects.lock(cid);
      if (!subject) throw new EideticError("NOT_FOUND", "No enrolled subject uses that CID.", 404, false);
      const active = await tx.templates.activeForCid(cid);
      if (active) await this.deps.matcher.purge(active.storeKey);
      withdrawn = (await tx.consents.listForSubject(cid)).filter((consent) => consent.status === "granted");
      await tx.subjects.update({
        ...subject,
        displayName: ERASED_DISPLAY_NAME,
        recordAttributes: {},
        status: "withdrawn",
        withdrawnAt: subject.withdrawnAt ?? now,
      });
      await tx.consents.withdrawAll(cid, now);
      await tx.templates.markPurged(cid, now);
      // Review notes can name the person. They were withheld on read while the name showed "Erased subject", but
      // that stopped once the CID was enrolled again; the stored text is now replaced.
      await tx.reviews.scrubNotesForCandidate(cid);
      const recorded = await tx.audit.record({
        actorId: actor.id,
        action: "erase",
        recordedAt: now,
        attestation: {
          outcome: "recorded",
          matchRan: false,
          subjectCid: cid,
          sealedStorePurged: true,
          message:
            "Personal data erased: display name and record attributes removed, consents withdrawn, sealed templates purged. The audit entries keep the pseudonymous CID only.",
        },
      });
      return recorded.checkpoint;
    });
    await this.submit(checkpoint);
    await this.tellFidesWithdrawn(withdrawn, now);
    return this.subjectView(cid);
  }

  /**
   * Withdraw consent for one purpose and keep the rest. Searches under that purpose stop finding the person at
   * once. If no granted consent is left, this is a full withdrawal: the sealed template is purged and the subject
   * is marked withdrawn, in the same transaction and the same audit entry.
   */
  async withdrawPurpose(actor: Actor, cid: string, purposeCode: string): Promise<SubjectView> {
    this.requireRole(actor, "admin", "Only an admin can record a consent withdrawal.");
    return this.bySubject(cid, () => this.withdrawOnePurpose(actor, cid, purposeCode));
  }

  private async withdrawOnePurpose(actor: Actor, cid: string, purposeCode: string): Promise<SubjectView> {
    const now = this.deps.now().toISOString();
    let withdrawn: ConsentGrant[] = [];
    const checkpoint = await this.deps.transaction(async (tx) => {
      const subject = await tx.subjects.lock(cid);
      if (!subject) throw new EideticError("NOT_FOUND", "No enrolled subject uses that CID.", 404, false);
      if (subject.status !== "active") {
        throw new EideticError("CONSENT_WITHDRAWN", "This subject already withdrew all consent.", 409, false);
      }
      const consents = await tx.consents.listForSubject(cid);
      if (!consents.some((consent) => consent.purposeCode === purposeCode && consent.status === "granted")) {
        throw new EideticError("NOT_FOUND", "This subject has no granted consent for that purpose.", 404, false);
      }
      // Only live grants keep the template. A grant that has expired covers nothing, so withdrawing the last live
      // purpose is a full withdrawal even when expired grants are still on file.
      const last = !consents.some((consent) => consent.purposeCode !== purposeCode && consentIsLive(consent, now));
      const template = last ? await tx.templates.activeForCid(cid) : null;
      if (template) await this.deps.matcher.purge(template.storeKey);
      // A full withdrawal also withdraws expired grants still on file, so none of them can be renewed later and
      // Fides hears about every one, the same as withdrawing the whole subject.
      withdrawn = consents.filter((consent) => consent.status === "granted" && (last || consent.purposeCode === purposeCode));
      if (last) await tx.consents.withdrawAll(cid, now);
      else await tx.consents.withdrawPurpose(cid, purposeCode, now);
      if (last) {
        await tx.subjects.update({ ...subject, status: "withdrawn", withdrawnAt: subject.withdrawnAt ?? now });
        await tx.templates.markPurged(cid, now);
      }
      const recorded = await tx.audit.record({
        actorId: actor.id,
        action: "withdraw",
        recordedAt: now,
        attestation: {
          outcome: "recorded",
          matchRan: false,
          subjectCid: cid,
          purposeCode,
          ...(last ? { sealedStorePurged: true } : {}),
          message: last
            ? "Consent for the last purpose withdrawn. Sealed templates were purged. This attestation has no biometric payload."
            : "Consent withdrawn for one purpose. Other consents and the sealed template stay. This attestation has no biometric payload.",
        },
      });
      return recorded.checkpoint;
    });
    await this.submit(checkpoint);
    await this.tellFidesWithdrawn(withdrawn, now);
    return this.subjectView(cid);
  }

  /**
   * Record that the person agreed again to a purpose whose consent expires, with a later expiry. The renewal is a
   * new signed receipt next to the old grant; nothing is rewritten. It covers the same datasets and legal basis as
   * the grant it renews, so a renewal never widens consent. A subject whose template was purged has to re-enroll.
   */
  async renewConsent(actor: Actor, cid: string, purposeCode: string, expiresAt: string | null): Promise<SubjectView> {
    this.requireRole(actor, "admin", "Only an admin can record a consent renewal.");
    return this.bySubject(cid, () => this.renewOneConsent(actor, cid, purposeCode, expiresAt));
  }

  private async renewOneConsent(actor: Actor, cid: string, purposeCode: string, expiresAt: string | null): Promise<SubjectView> {
    const subject = await this.deps.repos.subjects.get(cid);
    if (!subject) throw new EideticError("NOT_FOUND", "No enrolled subject uses that CID.", 404, false);
    if (subject.status !== "active") {
      throw new EideticError("CONSENT_WITHDRAWN", "This subject withdrew all consent. Record a new enrollment instead.", 409, false);
    }
    const template = await this.deps.repos.templates.activeForCid(cid);
    // A pointer whose template the store no longer holds is a purge whose commit failed: renewing would grant
    // consent for a person who cannot be matched.
    if (!template || (await this.templateGone(template.storeKey))) {
      throw new EideticError("TEMPLATE_MISSING", "This subject's template was purged. Record a new enrollment instead.", 409, false);
    }
    const grants = (await this.deps.repos.consents.listForSubject(cid))
      .filter((consent) => consent.purposeCode === purposeCode && consent.status === "granted")
      .sort((a, b) => (a.expiresAt === null ? 1 : b.expiresAt === null ? -1 : a.expiresAt.localeCompare(b.expiresAt)));
    const current = grants.at(-1);
    if (!current) throw new EideticError("NOT_FOUND", "This subject has no granted consent for that purpose.", 404, false);
    if (current.expiresAt === null) {
      throw new EideticError("VALIDATION", "This consent does not expire, so there is nothing to renew.", 409, false);
    }
    const purpose = await this.requirePurpose(purposeCode);
    if (!purpose.legalBases.includes(current.legalBasis)) {
      throw new EideticError("LEGAL_BASIS_REJECTED", `Purpose ${purpose.code} no longer allows legal basis ${current.legalBasis}.`, 422, false);
    }
    if (current.datasetIds.some((datasetId) => !purpose.datasetIds.includes(datasetId))) {
      throw new EideticError("DATASET_OUT_OF_SCOPE", `Purpose ${purpose.code} no longer covers every dataset in this consent.`, 422, false);
    }
    const now = this.deps.now();
    let until: string | null = null;
    if (expiresAt !== null) {
      const at = new Date(expiresAt);
      if (Number.isNaN(at.getTime())) throw new EideticError("VALIDATION", "The new expiry is not a valid date.", 422, false);
      if (at.getTime() <= Math.max(now.getTime(), new Date(current.expiresAt).getTime())) {
        throw new EideticError("VALIDATION", "A renewal has to run past the current expiry.", 422, false);
      }
      until = at.toISOString();
    }
    const at = now.toISOString();
    const receipt = buildConsentReceipt({
      cid,
      purposeCode,
      datasetIds: current.datasetIds,
      legalBasis: current.legalBasis,
      status: "granted",
      at,
      expiresAt: until,
    });
    await this.deps.fides.pushPreference(receipt);
    const stored = this.deps.transaction(async (tx) => {
      // Read again under the subject's lock. A withdrawal or purge that landed since the reads above (on another API
      // instance, or by the lapsed-consent sweep) must not be followed by a fresh grant.
      const locked = await tx.subjects.lock(cid);
      if (locked?.status !== "active") {
        throw new EideticError("CONSENT_WITHDRAWN", "This subject withdrew all consent. Record a new enrollment instead.", 409, false);
      }
      if (!(await tx.templates.activeForCid(cid))) {
        throw new EideticError("TEMPLATE_MISSING", "This subject's template was purged. Record a new enrollment instead.", 409, false);
      }
      const stillCurrent = (await tx.consents.listForSubject(cid)).some(
        (consent) => consent.id === current.id && consent.status === "granted",
      );
      if (!stillCurrent) {
        throw new EideticError("CONSENT_WITHDRAWN", "This consent changed while renewing. Nothing was recorded. Try again.", 409, false);
      }
      await tx.consents.insert({
        id: this.deps.ids.id("con"),
        cid,
        purposeCode,
        datasetIds: current.datasetIds,
        legalBasis: current.legalBasis,
        status: "granted",
        grantedAt: at,
        withdrawnAt: null,
        expiresAt: until,
        receiptHash: receipt.proof.payloadHash,
      });
      const recorded = await tx.audit.record({
        actorId: actor.id,
        action: "consent_renewed",
        recordedAt: at,
        attestation: {
          outcome: "recorded",
          matchRan: false,
          subjectCid: cid,
          purposeCode,
          legalBasis: current.legalBasis,
          receiptHash: receipt.proof.payloadHash,
          message: until
            ? `Consent renewed until ${until.slice(0, 10)}. Same datasets and legal basis. This attestation has no biometric payload.`
            : "Consent renewed with no expiry. Same datasets and legal basis. This attestation has no biometric payload.",
        },
      });
      return recorded.checkpoint;
    });
    // Fides took the renewal before it was stored. If storing fails, tell Fides what the local ledger now holds: the
    // earlier grant if it still stands, or a withdrawal if the person withdrew meanwhile. Best effort; the local
    // ledger is authoritative.
    const checkpoint = await stored.catch(async (error: unknown) => {
      // If the ledger cannot be read either, assume the earlier grant stands, as before.
      const stands = await (async () => {
        const subjectNow = await this.deps.repos.subjects.get(cid);
        if (subjectNow?.status !== "active") return false;
        return (await this.deps.repos.consents.listForSubject(cid)).some((consent) => consent.id === current.id && consent.status === "granted");
      })().catch(() => true);
      if (stands) {
        const previous = buildConsentReceipt({ cid, purposeCode, datasetIds: current.datasetIds, legalBasis: current.legalBasis, status: "granted", at: current.grantedAt, expiresAt: current.expiresAt });
        await this.deps.fides.pushPreference(previous).catch(() => undefined);
      } else {
        await this.tellFidesWithdrawn([current], this.deps.now().toISOString());
      }
      throw error;
    });
    await this.submit(checkpoint);
    return this.subjectView(cid);
  }

  /**
   * Everything ei·det·ic™ holds about one person, for a subject access request: their consents and every
   * audit entry that names them or lists them as a match candidate. Templates are reported as present or
   * absent only. The export itself is written to the audit log.
   */
  async subjectAccess(actor: Actor, cid: string): Promise<SubjectAccessReport> {
    if (actor.role !== "admin" && actor.role !== "auditor") {
      throw new EideticError("FORBIDDEN", "Only an admin or an auditor can export a subject access report.", 403, false);
    }
    const subject = await this.subjectView(cid);
    // Only this person's entries are read: those naming them, and the searches (and their reviews) they came up in.
    const entries = await this.deps.repos.audit.involving(cid, await this.deps.repos.candidates.searchIdsForCid(cid));
    const activity: SubjectAccessReport["activity"] = [];
    for (const entry of entries) {
      const attestation = entry.attestation;
      const involvement = attestation.subjectCid === cid ? "named" : "candidate";
      activity.push({
        seq: entry.seq,
        recordedAt: entry.recordedAt,
        action: entry.action,
        actorId: entry.actorId,
        involvement,
        outcome: attestation.outcome,
        message: attestation.message,
        purposeCode: attestation.purposeCode,
        datasetId: attestation.datasetId,
        decision: attestation.decision,
        hash: entry.hash,
      });
    }
    const now = this.deps.now().toISOString();
    const recorded = await this.deps.transaction((tx) =>
      tx.audit.record({
        actorId: actor.id,
        action: "subject_access",
        recordedAt: now,
        attestation: {
          outcome: "recorded",
          matchRan: false,
          subjectCid: cid,
          message: "Subject access report exported. It lists consents and audit activity. No template or image left the sealed store.",
        },
      }),
    );
    await this.submit(recorded.checkpoint);
    return {
      generatedAt: now,
      generatedBy: { id: actor.id, role: actor.role },
      subject,
      activity,
      audit: { seq: recorded.entry.seq, hash: recorded.entry.hash },
      note: "Biometric templates are reported as present or absent. Their bytes are never exported.",
    };
  }

  /**
   * Purge the sealed template of every active subject whose consent grants have all lapsed or been withdrawn.
   * The subject record and consent history stay, so the person can re-enroll. Each purge is audited.
   */
  async sweepLapsedConsent(actor: Actor): Promise<ConsentSweepResult> {
    this.requireRole(actor, "admin", "Only an admin can purge templates for lapsed consent.");
    const at = this.deps.now().toISOString();
    const purged: ConsentSweepResult["purged"] = [];
    // Bulk reads first, so the sweep costs three queries plus one transaction per subject that looks lapsed.
    const active = (await this.deps.repos.subjects.list()).filter((subject) => subject.status === "active");
    const cids = active.map((subject) => subject.cid);
    const withTemplate = new Set((await this.deps.repos.templates.activeForCids(cids)).map((pointer) => pointer.cid));
    const live = new Set(
      (await this.deps.repos.consents.listForSubjects(cids)).filter((consent) => consentIsLive(consent, at)).map((consent) => consent.cid),
    );
    // One subject whose purge fails (a locked or unreadable template file) must not shield every lapsed subject
    // after it: the sweep goes on, then fails with the first error so the run is still reported as failed and retried.
    let firstFailure: { error: unknown } | null = null;
    for (const subject of active) {
      if (!withTemplate.has(subject.cid) || live.has(subject.cid)) continue;
      try {
        const recorded = await this.bySubject(subject.cid, () => this.purgeIfLapsed(actor, subject.cid));
        if (recorded) purged.push({ cid: subject.cid, ...recorded });
      } catch (error) {
        firstFailure ??= { error };
      }
    }
    if (firstFailure) throw firstFailure.error;
    return { checkedAt: at, purged };
  }

  /**
   * Purge one subject's template if, read again under the subject's lock, it still has no live grant. A renewal,
   * re-enrollment or withdrawal that landed after the sweep's first read wins: the sweep then leaves the subject alone.
   */
  private async purgeIfLapsed(actor: Actor, cid: string): Promise<{ seq: number; hash: string } | null> {
    const recorded = await this.deps.transaction(async (tx) => {
      const subject = await tx.subjects.lock(cid);
      // The time is taken under the lock, not at the start of the sweep: a long sweep then records each purge at the
      // moment it happens, in order with the other audit entries, and judges consent as it stands then.
      const at = this.deps.now().toISOString();
      if (!subject || subject.status !== "active") return null;
      const template = await tx.templates.activeForCid(cid);
      if (!template) return null;
      if ((await tx.consents.listForSubject(cid)).some((consent) => consentIsLive(consent, at))) return null;
      // Purged before the commit, as a withdrawal does: if the commit fails the row points at nothing, which fails closed.
      await this.deps.matcher.purge(template.storeKey);
      await tx.templates.markPurged(cid, at);
      return tx.audit.record({
        actorId: actor.id,
        action: "consent_lapsed",
        recordedAt: at,
        attestation: {
          outcome: "recorded",
          matchRan: false,
          subjectCid: cid,
          sealedStorePurged: true,
          message: "Every consent grant for this subject has lapsed. The sealed template was purged. Re-enrollment needs fresh consent.",
        },
      });
    });
    if (!recorded) return null;
    await this.submit(recorded.checkpoint);
    return { seq: recorded.entry.seq, hash: recorded.entry.hash };
  }

  async createPurpose(actor: Actor, purpose: PurposeDefinition): Promise<PurposeDefinition> {
    this.requireRole(actor, "admin", "Only an admin can publish a purpose.");
    if (!CODE_PATTERN.test(purpose.code) || purpose.datasetIds.some((datasetId) => !CODE_PATTERN.test(datasetId))) {
      throw new EideticError("VALIDATION", "Purpose and dataset codes use lowercase snake case.", 422, false);
    }
    if (purpose.legalBases.length === 0 || purpose.datasetIds.length === 0 || purpose.allowedRoles.length === 0) {
      throw new EideticError("VALIDATION", "A purpose needs a legal basis, a dataset, and a role.", 422, false);
    }
    if (purpose.legalBases.some((basis) => !LEGAL_BASES.includes(basis)) || purpose.allowedRoles.some((role) => !ROLES.includes(role))) {
      throw new EideticError("VALIDATION", "Purpose roles and legal bases must use the known sets.", 422, false);
    }
    if (
      isOutOfScope(purpose.code) ||
      isOutOfScope(purpose.title) ||
      isOutOfScope(purpose.description) ||
      purpose.datasetIds.some((datasetId) => isOutOfScope(datasetId))
    ) {
      throw new EideticError("FORBIDDEN", "That purpose is outside civilian and business consent-based use.", 403, false);
    }
    const mil = evaluateMilEdition(purpose.edition, this.deps.milEnabled);
    if (mil.blocked) throw new EideticError(mil.code, mil.message, 403, false);
    const now = this.deps.now().toISOString();
    const checkpoint = await this.deps.transaction(async (tx) => {
      const previous = await tx.purposes.get(purpose.code);
      await tx.purposes.upsert(purpose);
      const recorded = await tx.audit.record({
        actorId: actor.id,
        action: "purpose_upsert",
        recordedAt: now,
        attestation: {
          outcome: "recorded",
          matchRan: false,
          purposeCode: purpose.code,
          edition: purpose.edition,
          message: clipMessage(purposeUpsertMessage(previous, purpose)),
        },
      });
      return recorded.checkpoint;
    });
    await this.submit(checkpoint);
    return purpose;
  }

  async search(input: SearchInput): Promise<SearchResult> {
    if ((this.deps.searchLimitPerHour ?? 0) <= 0) return this.runSearch(input);
    // The limit is counted from stored searches, so searches one account starts at the same moment would all pass
    // the count before any of them is stored. One account's searches run one at a time; other accounts are not held
    // up. This holds per API process: with N instances an account can go at most N-1 searches over.
    const key = input.actor.id;
    const previous = this.searchQueues.get(key) ?? Promise.resolve();
    const run = previous.then(
      () => this.runSearch(input),
      () => this.runSearch(input),
    );
    const tail = run.catch(() => undefined);
    this.searchQueues.set(key, tail);
    void tail.then(() => {
      if (this.searchQueues.get(key) === tail) this.searchQueues.delete(key);
    });
    return run;
  }

  private async runSearch(input: SearchInput): Promise<SearchResult> {
    const hints = assertRecordAttributes(input.recordHints);
    assertSearchIdentifiers(input);
    await this.enforceSearchLimit(input);
    if (!input.purposeCode.trim()) {
      await this.recordDenial(input, "PURPOSE_REQUIRED", "Search refused. A purpose is required. The match did not run.");
      throw new EideticError("PURPOSE_REQUIRED", "Search refused. A purpose is required. The match did not run.", 403, false);
    }
    const purpose = await this.deps.repos.purposes.get(input.purposeCode);
    const consent = await this.consentGate(input);
    const decision = await this.deps.policy.decide({
      actor: input.actor,
      purpose,
      legalBasis: input.legalBasis,
      datasetId: input.datasetId,
      edition: input.edition,
      milEnabled: this.deps.milEnabled,
      consent,
    });
    const annotated = this.deps.annotatePolicy?.(decision, input.routing) ?? decision;
    const note = (annotated as PolicyDecision & { geoRouting?: GeoRoutingAnnotation }).geoRouting;
    const geoRouting = annotated.allow === decision.allow && note?.usedForIdentityMatch === false ? note : undefined;
    if (!decision.allow) {
      await this.recordDenial(input, decision.code, decision.message);
      throw new EideticError(decision.code, decision.message, 403, false);
    }

    let eligible = await this.deps.repos.consents.listEligible(
      input.purposeCode,
      input.datasetId,
      input.legalBasis,
      this.deps.now().toISOString(),
    );
    if (input.subjectCid) eligible = eligible.filter((subject) => subject.cid === input.subjectCid);
    const pointers = await this.deps.repos.templates.activeForCids(eligible.map((subject) => subject.cid));
    const byCid = new Map(pointers.map((pointer) => [pointer.cid, pointer]));
    // In CID order (by code unit, not by a database collation): the matchers rank with a stable sort on confidence, so
    // on a tie this order decides who is rank 1, and it must be the same on every store and every database locale.
    const gallerySubjects = eligible
      .filter((subject) => byCid.has(subject.cid))
      .sort((left, right) => (left.cid < right.cid ? -1 : left.cid > right.cid ? 1 : 0));
    if (gallerySubjects.length === 0) {
      const code: DenialCode = eligible.length === 0 ? "CONSENT_REQUIRED" : "TEMPLATE_MISSING";
      const message =
        code === "CONSENT_REQUIRED"
          ? "Search refused. No subject has granted consent for this purpose and dataset. The match did not run."
          : "Search refused. Consented subjects have no active sealed template. The match did not run.";
      await this.recordDenial(input, code, message);
      throw new EideticError(code, message, 403, false);
    }

    let quality: Awaited<ReturnType<MatcherAdapter["assess"]>>;
    try {
      quality = await Promise.resolve(this.deps.matcher.assess(input.image));
    } catch (error) {
      // A capture-quality sidecar that is down or timed out fails the search the same way a matcher failure does:
      // audited and counted, never an unrecorded 500.
      const known = error instanceof EideticError;
      const code: DenialCode = known ? (error as EideticError).code : "MATCHER_UNAVAILABLE";
      const message = known ? clipMessage((error as EideticError).message) : "Search failed in the matcher. No result was produced. Try again later.";
      await this.recordDenial(input, code, message);
      if (known) throw error;
      throw new EideticError("MATCHER_UNAVAILABLE", message, 502, false);
    }
    if (!quality.accept) {
      const message = clipMessage(quality.reasons.join(" "));
      await this.recordDenial(input, "CAPTURE_REJECTED", message);
      throw new EideticError("CAPTURE_REJECTED", message, 422, false);
    }
    let report: Awaited<ReturnType<MatcherAdapter["match"]>>;
    try {
      report = await this.deps.matcher.match({
        probe: input.image,
        gallery: gallerySubjects.map((subject) => ({
          cid: subject.cid,
          templateRef: byCid.get(subject.cid)!.storeKey,
          recordAttributes: subject.recordAttributes,
        })),
        topK: SEARCH_TOP_K,
        recordHints: hints,
      });
    } catch (error) {
      // The matcher can fail after policy allowed the search (no face found, a sidecar down). That attempt is still
      // audited and still counts towards the hourly limit, so failing calls are neither invisible nor unlimited.
      const known = error instanceof EideticError;
      const code: DenialCode = known ? (error as EideticError).code : "MATCHER_UNAVAILABLE";
      // A known refusal keeps its own message, so the desks translate it as they already do.
      const message = known ? clipMessage((error as EideticError).message) : "Search failed in the matcher. No result was produced. Try again later.";
      await this.recordDenial(input, code, message);
      if (known) throw error;
      throw new EideticError("MATCHER_UNAVAILABLE", message, 502, false);
    }
    // Whatever the matcher returns, only people in the consented gallery are kept, once each, ranked again from 1.
    // A faulty or replaced matcher therefore cannot put anyone without live consent in front of a reviewer. A candidate
    // whose confidence is not a number from 0 to 1 (NaN, a text, 7) is dropped too: it would be stored, shown to the
    // reviewer and written to the audit entry as if it were a score.
    const inGallery = new Set(gallerySubjects.map((subject) => subject.cid));
    const kept = new Set<string>();
    const scored = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
    // The kept candidates are put in confidence order (a stable sort, so ties keep the matcher's order) before
    // duplicates are dropped, and at most SEARCH_TOP_K stay: rank 1 and the audited top confidence are then always the
    // best score, and a matcher that answers fifty names or an unsorted list cannot put them all in front of a reviewer.
    report = {
      ...report,
      candidates: report.candidates
        .filter((candidate) => inGallery.has(candidate.cid) && scored(candidate.confidence))
        .sort((left, right) => right.confidence - left.confidence)
        .filter((candidate) => !kept.has(candidate.cid) && Boolean(kept.add(candidate.cid)))
        .slice(0, SEARCH_TOP_K)
        .map((candidate, index) => ({ ...candidate, rank: index + 1 })),
    };
    const now = this.deps.now().toISOString();
    const searchId = this.deps.ids.id("sch");
    const reviewId = this.deps.ids.id("rev");
    const persisted = await this.deps.transaction(async (tx) => {
      await tx.searches.insert({
        id: searchId,
        actorId: input.actor.id,
        purposeCode: input.purposeCode,
        legalBasis: input.legalBasis,
        datasetId: input.datasetId,
        edition: input.edition,
        subjectCid: input.subjectCid ?? null,
        status: "pending_review",
        denialCode: null,
        modelName: report.model.name,
        modelVersion: report.model.version,
        createdAt: now,
      });
      await tx.candidates.insertMany(
        report.candidates.map((candidate) => ({
          id: this.deps.ids.id("can"),
          searchId,
          cid: candidate.cid,
          confidence: candidate.confidence,
          rank: candidate.rank,
          evidence: candidate.evidence,
          createdAt: now,
        })),
      );
      await tx.reviews.insert({
        id: reviewId,
        searchId,
        status: "pending",
        decision: null,
        selectedCid: null,
        notes: null,
        reviewerId: null,
        decidedAt: null,
        createdAt: now,
      });
      return tx.audit.record({
        actorId: input.actor.id,
        action: "search",
        recordedAt: now,
        attestation: {
          outcome: "allowed",
          matchRan: true,
          purposeCode: input.purposeCode,
          datasetId: input.datasetId,
          legalBasis: input.legalBasis,
          edition: input.edition,
          subjectCid: input.subjectCid,
          searchId,
          reviewId,
          candidateCount: report.candidates.length,
          topConfidence: report.candidates[0]?.confidence,
          model: `${report.model.name}@${report.model.version}`,
          message: "Search recorded. Results stay unconfirmed until a reviewer decides.",
        },
      });
    });
    await this.submit(persisted.checkpoint);
    // Consent is read again for the reply: a withdrawal that landed while the match ran shows here at once, the same
    // way the review desk shows it.
    const consentAt = this.deps.now().toISOString();
    const consentStatus = new Map<string, CandidateConsent>();
    // Names are read again too: a person erased while the match ran must not have their old name in this reply.
    const names = new Map<string, string>();
    for (const candidate of report.candidates) {
      consentStatus.set(candidate.cid, await this.candidateConsent(candidate.cid, { ...input, createdAt: now }, consentAt));
      const subject = await this.deps.repos.subjects.get(candidate.cid);
      if (subject) names.set(candidate.cid, subject.displayName);
    }
    return {
      searchId,
      reviewId,
      status: "pending_review",
      finalDecision: null,
      matchRan: true,
      message: "Match results are unconfirmed. A reviewer has to decide. Confidence is not a final decision.",
      ...(geoRouting ? { geoRouting } : {}),
      model: report.model,
      candidates: report.candidates.map((candidate) => ({
        cid: candidate.cid,
        displayName: names.get(candidate.cid) ?? candidate.cid,
        confidence: candidate.confidence,
        rank: candidate.rank,
        evidence: candidate.evidence,
        consentStatus: consentStatus.get(candidate.cid) ?? "withdrawn",
      })),
      audit: receipt(persisted),
    };
  }

  async decide(input: {
    actor: Actor;
    reviewId: string;
    decision: "confirm" | "reject" | "inconclusive";
    selectedCid?: string;
    notes: string;
  }): Promise<DecisionResult> {
    // A machine token holding the reviewer role is still not a person: the decision that names someone stays human.
    if (input.actor.role !== "reviewer" || input.actor.machine) {
      throw new EideticError("FORBIDDEN", "Only a reviewer can record a human decision.", 403, false);
    }
    if (input.notes.trim().length < 8 || input.notes.length > 2000) {
      throw new EideticError("DECISION_INVALID", "A decision needs a note between 8 and 2000 characters.", 422, false);
    }
    const review = await this.deps.repos.reviews.get(input.reviewId);
    if (!review) throw new EideticError("NOT_FOUND", "That review is not on the desk.", 404, false);
    if (review.status !== "pending") {
      throw new EideticError("REVIEW_ALREADY_DECIDED", "This review already has a human decision.", 409, false);
    }
    const search = await this.deps.repos.searches.get(review.searchId);
    if (!search) throw new EideticError("NOT_FOUND", "The search behind this review is missing.", 404, false);
    if (search.actorId === input.actor.id) {
      throw new EideticError("SEPARATION_OF_DUTIES", "The person who ran the search cannot decide it.", 403, false);
    }
    // A purpose retired after the search no longer authorizes naming anyone. Reject and inconclusive stay open,
    // so the review can still be closed.
    if (input.decision === "confirm") {
      const purposeRefusal = this.purposeRefusal(await this.deps.repos.purposes.get(search.purposeCode), search);
      if (purposeRefusal) await this.refusePurposeConfirmation(input.actor, search, review.id, purposeRefusal);
    }
    const candidates = await this.deps.repos.candidates.listForSearch(search.id);
    if (input.decision === "confirm") {
      if (!input.selectedCid || !candidates.some((candidate) => candidate.cid === input.selectedCid)) {
        throw new EideticError("DECISION_INVALID", "Confirmation has to name one of the unconfirmed candidates.", 422, false);
      }
      const refusal = this.confirmRefusal(
        await this.deps.repos.subjects.get(input.selectedCid),
        await this.deps.repos.consents.listForSubject(input.selectedCid),
        search,
      );
      if (refusal) await this.refuseConfirmation(input.actor, search.id, review.id, input.selectedCid, refusal);
    }

    const now = this.deps.now().toISOString();
    const redacted = this.deps.redactor.redact(input.notes.trim());
    const auditNotes = redacted.length > 0 ? clipMessage(redacted) : "[redacted]";
    const selectedCid = input.decision === "confirm" ? input.selectedCid ?? null : null;
    let lateRefusal: "CONSENT_EXPIRED" | "CONSENT_WITHDRAWN" | null = null;
    let latePurposeRefusal: PurposeRefusal | null = null;
    const recorded = await this.deps.transaction(async (tx) => {
      if (selectedCid) {
        // Same for the purpose: one retired or narrowed on another instance since the check above stops the
        // confirmation, and a retirement arriving now waits until this decision commits.
        latePurposeRefusal = this.purposeRefusal(await tx.purposes.lock(search.purposeCode), search);
        if (latePurposeRefusal) return null;
        // Read the person's consent again under their lock: a withdrawal that landed since the check above (on
        // another API instance) must stop the confirmation, and one arriving now waits until this decision commits.
        lateRefusal = this.confirmRefusal(await tx.subjects.lock(selectedCid), await tx.consents.listForSubject(selectedCid), search);
        if (lateRefusal) return null;
      }
      const stored = await tx.reviews.recordDecision({
        ...review,
        status: "decided",
        decision: input.decision,
        selectedCid,
        notes: input.notes.trim(),
        reviewerId: input.actor.id,
        decidedAt: now,
      });
      // Another reviewer decided it between our read and this write. Nothing is written for this attempt.
      if (!stored) throw new EideticError("REVIEW_ALREADY_DECIDED", "This review already has a human decision.", 409, false);
      await tx.searches.markDecided(search.id);
      return tx.audit.record({
        actorId: input.actor.id,
        action: "review",
        recordedAt: now,
        attestation: {
          outcome: "recorded",
          matchRan: false,
          searchId: search.id,
          reviewId: review.id,
          decision: input.decision,
          subjectCid: selectedCid ?? undefined,
          notes: auditNotes,
          message: "Reviewer recorded a human decision. The match score was not treated as a final decision.",
        },
      });
    });
    if (!recorded) {
      if (latePurposeRefusal) return this.refusePurposeConfirmation(input.actor, search, review.id, latePurposeRefusal);
      return this.refuseConfirmation(input.actor, search.id, review.id, selectedCid!, lateRefusal ?? "CONSENT_WITHDRAWN");
    }
    await this.submit(recorded.checkpoint);
    return {
      reviewId: review.id,
      searchId: search.id,
      finalDecision: input.decision,
      selectedCid,
      matchRan: false,
      message: "A reviewer recorded the decision. The similarity score was not the decision.",
      audit: receipt(recorded),
    };
  }

  async listPurposes(): Promise<PurposeDefinition[]> {
    return this.deps.repos.purposes.list();
  }

  /** Every subject as the admin desk shows them. Three reads in all, however many people are enrolled. */
  async listSubjects(): Promise<SubjectView[]> {
    const subjects = await this.deps.repos.subjects.list();
    const cids = subjects.map((subject) => subject.cid);
    const consents = new Map<string, ConsentGrant[]>();
    for (const consent of await this.deps.repos.consents.listForSubjects(cids)) {
      const list = consents.get(consent.cid) ?? [];
      list.push(consent);
      consents.set(consent.cid, list);
    }
    const templates = new Map((await this.deps.repos.templates.activeForCids(cids)).map((pointer) => [pointer.cid, pointer]));
    const at = this.deps.now().toISOString();
    return subjects.map((subject) => toSubjectView(subject, consents.get(subject.cid) ?? [], templates.get(subject.cid) ?? null, at));
  }

  /** Newest first. `searchedBy` keeps one actor's own searches; `limit` keeps the newest that many. */
  async listReviews(status?: "pending" | "decided", options?: ReviewQueueOptions): Promise<ReviewSummary[]> {
    const rows = await this.deps.repos.reviews.listQueue(status, options);
    return rows
      .map(({ review, search, top, searchedByName }) => ({
        reviewId: review.id,
        status: review.status,
        decision: review.decision,
        finalDecision: review.status === "decided" ? review.decision : null,
        searchId: search.id,
        purposeCode: search.purposeCode,
        datasetId: search.datasetId,
        legalBasis: search.legalBasis,
        edition: search.edition,
        createdAt: review.createdAt,
        topConfidence: top?.confidence ?? null,
        topCid: top?.cid ?? null,
        subjectName: top?.subjectName ?? null,
        searchedBy: { id: search.actorId, displayName: searchedByName ?? search.actorId },
      }))
      // Stable for equal timestamps: the store's own order (newest insert first) decides ties.
      .sort((left, right) => (left.createdAt < right.createdAt ? 1 : left.createdAt > right.createdAt ? -1 : 0));
  }

  /**
   * One review with its candidates. A reviewer's notes are stored as written; anyone who is not a reviewer, admin or
   * auditor (an operator reading the outcome of their own search) gets them through the same redactor as the audit log.
   */
  async getReview(reviewId: string, viewer?: Role): Promise<ReviewDetail> {
    const summary = await this.reviewSummary(reviewId);
    if (!summary) throw new EideticError("NOT_FOUND", "That review is not on the desk.", 404, false);
    const review = await this.deps.repos.reviews.get(reviewId);
    const candidates = await this.candidateViews(summary.searchId);
    let notes = review?.notes ?? null;
    // A reviewer's notes can name a candidate, and the redactor does not find names. Once any candidate of the search
    // has been erased, the notes are withheld from everyone: erasure promises the name is gone. (The audit copy was
    // redacted when it was written and, being append-only, cannot change.)
    if (notes !== null && candidates.some((candidate) => candidate.displayName === ERASED_DISPLAY_NAME)) {
      notes = "[redacted]";
    } else if (notes !== null && viewer === "operator") {
      const redacted = this.deps.redactor.redact(notes);
      notes = redacted.length > 0 ? redacted : "[redacted]";
    }
    return { ...summary, notes, selectedCid: review?.selectedCid ?? null, candidates };
  }

  /**
   * The whole log as a signed, verifiable export (the same document `pnpm audit:export` writes). Taking the
   * export is recorded, and the returned file includes that entry, so it shows who pulled it. Biometric fields are
   * refused on the way out, and a refused export records nothing.
   */
  async exportAudit(actor: Actor) {
    if (actor.role !== "admin" && actor.role !== "auditor") {
      throw new EideticError("FORBIDDEN", "Only an admin or an auditor can export the audit log.", 403, false);
    }
    // Build the export once before recording anything: if the guard refuses it, the log must not claim an export.
    await this.deps.repos.audit.export();
    const now = this.deps.now().toISOString();
    const checkpoint = await this.deps.transaction(async (tx) => {
      const recorded = await tx.audit.record({
        actorId: actor.id,
        action: "audit_export",
        recordedAt: now,
        attestation: {
          outcome: "recorded",
          matchRan: false,
          message: "Audit log exported as a signed document. This attestation has no biometric payload.",
        },
      });
      return recorded.checkpoint;
    });
    await this.submit(checkpoint);
    return this.deps.repos.audit.export();
  }

  /**
   * Record that text was handed to an outside assistant (@scalvs, @search, @conjure). Only who sent it and where:
   * the text itself is not kept, so the log cannot become a copy of what was sent.
   */
  async recordAssistantCall(actor: Actor, assistant: "@scalvs" | "@search" | "@conjure"): Promise<void> {
    const now = this.deps.now().toISOString();
    const checkpoint = await this.deps.transaction(async (tx) => {
      const recorded = await tx.audit.record({
        actorId: actor.id,
        action: "assistant_call",
        recordedAt: now,
        attestation: {
          outcome: "recorded",
          matchRan: false,
          code: assistant,
          message: `Text was sent to ${assistant}. The text itself is not kept in this log.`,
        },
      });
      return recorded.checkpoint;
    });
    await this.submit(checkpoint);
  }

  /** Record that an admin changed a process setting (today only geo routing), with its new value. */
  async recordSettingsChange(actor: Actor, setting: "geoRouting", value: boolean): Promise<void> {
    this.requireRole(actor, "admin", "Only an admin can change geo routing.");
    const now = this.deps.now().toISOString();
    const checkpoint = await this.deps.transaction(async (tx) => {
      const recorded = await tx.audit.record({
        actorId: actor.id,
        action: "settings_change",
        recordedAt: now,
        attestation: {
          outcome: "recorded",
          matchRan: false,
          code: setting,
          message: value ? "Geo routing was turned on." : "Geo routing was turned off.",
        },
      });
      return recorded.checkpoint;
    });
    await this.submit(checkpoint);
  }

  /**
   * How the desk was used over the last `hours`: searches that ran or were refused (by purpose and by refusal
   * code), review decisions, and the open review queue. Read from the audit log, so it counts what was recorded.
   */
  async usageStats(actor: Actor, hours = 24): Promise<UsageStats> {
    if (actor.role !== "admin" && actor.role !== "auditor") {
      throw new EideticError("FORBIDDEN", "Usage figures are for admins and auditors.", 403, false);
    }
    const window = Math.min(Math.max(Math.trunc(hours), 1), 24 * 90);
    const since = new Date(this.deps.now().getTime() - window * 60 * 60 * 1000).toISOString();
    // Only the window is read, so the figures cost the same on day one and in year three.
    const entries = await this.deps.repos.audit.since(since);
    const purposes = new Map<string, { ran: number; refused: number }>();
    const codes = new Map<string, number>();
    const searches = { total: 0, ran: 0, refused: 0 };
    const decisions = { confirm: 0, reject: 0, inconclusive: 0, refused: 0 };
    for (const entry of entries) {
      const attestation = entry.attestation;
      if (entry.action === "search") {
        searches.total += 1;
        const ran = attestation.outcome === "allowed";
        if (ran) searches.ran += 1;
        else searches.refused += 1;
        const key = attestation.purposeCode ?? "(none)";
        const row = purposes.get(key) ?? { ran: 0, refused: 0 };
        if (ran) row.ran += 1;
        else row.refused += 1;
        purposes.set(key, row);
        if (!ran && attestation.code) codes.set(attestation.code, (codes.get(attestation.code) ?? 0) + 1);
      } else if (entry.action === "review") {
        if (attestation.outcome === "denied") decisions.refused += 1;
        else if (attestation.decision === "confirm" || attestation.decision === "reject" || attestation.decision === "inconclusive") {
          decisions[attestation.decision] += 1;
        }
      }
    }
    return {
      since,
      hours: window,
      searches,
      byPurpose: [...purposes.entries()]
        .map(([purposeCode, row]) => ({ purposeCode, ...row }))
        .sort((a, b) => b.ran + b.refused - (a.ran + a.refused) || a.purposeCode.localeCompare(b.purposeCode)),
      refusalsByCode: [...codes.entries()].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count || a.code.localeCompare(b.code)),
      decisions,
      // A count, not the whole pending queue read and mapped only to take its length.
      pendingReviews: await this.deps.repos.reviews.countByStatus("pending"),
    };
  }

  async listAudit() {
    return this.deps.repos.audit.list();
  }

  /** The log a page at a time, newest first, so a long log never ships whole to a desk. */
  async pageAudit(query: { limit?: number; beforeSeq?: number; action?: string }) {
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 500);
    return this.deps.repos.audit.page({ limit, beforeSeq: query.beforeSeq, action: query.action });
  }

  verifyAudit() {
    return this.deps.repos.audit.verify();
  }

  async runBias(actor: Actor, releaseId: string, cases: EvaluationCase[]): Promise<FairnessReport> {
    this.requireRole(actor, "admin", "Only an admin can record a bias evaluation.");
    const report = evaluateFairness({
      releaseId,
      model: `${this.deps.matcher.model.name}@${this.deps.matcher.model.version}`,
      cases,
    });
    const now = this.deps.now().toISOString();
    const checkpoint = await this.deps.transaction(async (tx) => {
      await tx.bias.save(releaseId, report, now);
      const recorded = await tx.audit.record({
        actorId: actor.id,
        action: "bias_evaluation",
        recordedAt: now,
        attestation: {
          outcome: "recorded",
          matchRan: false,
          releaseId,
          reportHash: sha256Hex(canonicalJson(report)),
          message: `Bias evaluation ${releaseId} recorded from supplied cohort labels. Demographics were not inferred from biometrics.`,
        },
      });
      return recorded.checkpoint;
    });
    await this.submit(checkpoint);
    return report;
  }

  async runFixtureBias(
    actor: Actor,
    releaseId: string,
    cases: Array<{ id: string; fixtureId: string; expectedCid: string | null; predictedCid: string | null; confidence: number }>,
  ): Promise<FairnessReport> {
    this.requireRole(actor, "admin", "Only an admin can record a bias evaluation.");
    const report = evaluateFixtureFairness({
      releaseId,
      model: `${this.deps.matcher.model.name}@${this.deps.matcher.model.version}`,
      cases,
    });
    const now = this.deps.now().toISOString();
    const checkpoint = await this.deps.transaction(async (tx) => {
      await tx.bias.save(releaseId, report, now);
      const recorded = await tx.audit.record({
        actorId: actor.id,
        action: "bias_evaluation",
        recordedAt: now,
        attestation: {
          outcome: "recorded",
          matchRan: false,
          releaseId,
          reportHash: sha256Hex(canonicalJson(report)),
          message: `Bias evaluation ${releaseId} used synthetic fixture cohort metadata. No face was classified.`,
        },
      });
      return recorded.checkpoint;
    });
    await this.submit(checkpoint);
    return report;
  }

  async getBias(releaseId: string): Promise<FairnessReport> {
    const report = await this.deps.repos.bias.get(releaseId);
    if (!report) throw new EideticError("NOT_FOUND", "No bias evaluation is stored for that release.", 404, false);
    return report;
  }

  private async reviewSummary(reviewId: string): Promise<ReviewSummary | null> {
    const review = await this.deps.repos.reviews.get(reviewId);
    if (!review) return null;
    const search = await this.deps.repos.searches.get(review.searchId);
    if (!search) return null;
    const candidates = await this.deps.repos.candidates.listForSearch(search.id);
    const top = candidates.find((candidate) => candidate.rank === 1) ?? null;
    const subject = top ? await this.deps.repos.subjects.get(top.cid) : null;
    const actor = await this.deps.repos.actors.get(search.actorId);
    return {
      reviewId: review.id,
      status: review.status,
      decision: review.decision,
      finalDecision: review.status === "decided" ? review.decision : null,
      searchId: search.id,
      purposeCode: search.purposeCode,
      datasetId: search.datasetId,
      legalBasis: search.legalBasis,
      edition: search.edition,
      createdAt: review.createdAt,
      topConfidence: top?.confidence ?? null,
      topCid: top?.cid ?? null,
      subjectName: subject?.displayName ?? null,
      searchedBy: { id: search.actorId, displayName: actor?.displayName ?? search.actorId },
    };
  }

  private async candidateViews(searchId: string): Promise<SearchResult["candidates"]> {
    const candidates = await this.deps.repos.candidates.listForSearch(searchId);
    const search = await this.deps.repos.searches.get(searchId);
    const at = this.deps.now().toISOString();
    const views: SearchResult["candidates"] = [];
    for (const candidate of candidates) {
      const subject = await this.deps.repos.subjects.get(candidate.cid);
      views.push({
        cid: candidate.cid,
        displayName: subject?.displayName ?? candidate.cid,
        confidence: candidate.confidence,
        rank: candidate.rank,
        evidence: candidate.evidence,
        consentStatus: search ? await this.candidateConsent(candidate.cid, search, at) : "withdrawn",
      });
    }
    return views;
  }

  /** Why naming this person under this search's terms is refused, or null when their consent still covers it. */
  private confirmRefusal(
    subject: { status: "active" | "withdrawn" } | null,
    consents: ConsentGrant[],
    search: { purposeCode: string; legalBasis: LegalBasis; datasetId: string; createdAt: string },
  ): "CONSENT_EXPIRED" | "CONSENT_WITHDRAWN" | null {
    const at = this.deps.now().toISOString();
    const covers = (consent: ConsentGrant) =>
      consent.purposeCode === search.purposeCode && consent.legalBasis === search.legalBasis && consent.datasetIds.includes(search.datasetId);
    // A withdrawal after the search ends that search's claim on the person, even if they enrolled again since:
    // the match was made against the template and consent they withdrew.
    if (withdrawnSinceSearch(consents.filter(covers), search.createdAt)) return "CONSENT_WITHDRAWN";
    if (subject?.status === "active" && consents.some((consent) => covers(consent) && consentIsLive(consent, at))) return null;
    const lapsed = subject?.status === "active" && consents.some((consent) => covers(consent) && consent.status === "granted");
    return lapsed ? "CONSENT_EXPIRED" : "CONSENT_WITHDRAWN";
  }

  /**
   * A purpose retired after the search no longer authorizes naming anyone. The same holds for a purpose edited after
   * the search so that it no longer covers the search's dataset or legal basis: under the purpose as it now stands,
   * that search could not run, so it cannot name anyone. Reject and inconclusive stay open, so the review can close.
   */
  private purposeRefusal(
    purpose: PurposeDefinition | null,
    search: { legalBasis: LegalBasis; datasetId: string },
  ): PurposeRefusal | null {
    if (!purpose?.active) return "PURPOSE_INACTIVE";
    if (!purpose.datasetIds.includes(search.datasetId)) return "DATASET_OUT_OF_SCOPE";
    if (!purpose.legalBases.includes(search.legalBasis)) return "LEGAL_BASIS_REJECTED";
    return null;
  }

  /** Audit a confirmation refused because of its purpose and throw it. The review stays pending. */
  private async refusePurposeConfirmation(
    actor: Actor,
    search: { id: string; purposeCode: string; datasetId: string },
    reviewId: string,
    refusal: PurposeRefusal,
  ): Promise<never> {
    const inactive = refusal === "PURPOSE_INACTIVE";
    const message = inactive
      ? "Confirmation refused. The purpose behind this search was retired before a person confirmed the match."
      : "Confirmation refused. The purpose behind this search no longer covers its dataset or legal basis.";
    const checkpoint = await this.deps.transaction(async (tx) => {
      const recorded = await tx.audit.record({
        actorId: actor.id,
        action: "review",
        recordedAt: this.deps.now().toISOString(),
        attestation: {
          outcome: "denied",
          matchRan: false,
          code: refusal,
          searchId: search.id,
          reviewId,
          purposeCode: search.purposeCode,
          ...(inactive ? {} : { datasetId: search.datasetId }),
          message,
        },
      });
      return recorded.checkpoint;
    });
    await this.submit(checkpoint);
    throw new EideticError(refusal, message, 403, false);
  }

  /** Audit a refused confirmation and throw it. The review stays pending, so it can still be rejected or closed. */
  private async refuseConfirmation(
    actor: Actor,
    searchId: string,
    reviewId: string,
    cid: string,
    refusal: "CONSENT_EXPIRED" | "CONSENT_WITHDRAWN",
  ): Promise<never> {
    const message =
      refusal === "CONSENT_EXPIRED"
        ? "Confirmation refused. The subject's consent expired before a person confirmed the match."
        : "Confirmation refused. The subject withdrew consent before a person confirmed the match.";
    const checkpoint = await this.deps.transaction(async (tx) => {
      const recorded = await tx.audit.record({
        actorId: actor.id,
        action: "review",
        recordedAt: this.deps.now().toISOString(),
        attestation: { outcome: "denied", matchRan: false, code: refusal, searchId, reviewId, subjectCid: cid, message },
      });
      return recorded.checkpoint;
    });
    await this.submit(checkpoint);
    throw new EideticError(refusal, message, 403, false);
  }

  /** Live consent for one candidate against the search it came from. Anything other than "granted" blocks confirmation. */
  private async candidateConsent(
    cid: string,
    search: { purposeCode: string; legalBasis: LegalBasis; datasetId: string; createdAt: string },
    at: string,
  ): Promise<CandidateConsent> {
    const subject = await this.deps.repos.subjects.get(cid);
    if (!subject || subject.status !== "active") return "withdrawn";
    const covering = (await this.deps.repos.consents.listForSubject(cid)).filter(
      (consent) =>
        consent.purposeCode === search.purposeCode &&
        consent.legalBasis === search.legalBasis &&
        consent.datasetIds.includes(search.datasetId),
    );
    // Same rule as confirmRefusal: withdrawn after the search means withdrawn for this search.
    if (withdrawnSinceSearch(covering, search.createdAt)) return "withdrawn";
    const grants = covering.filter((consent) => consent.status === "granted");
    if (grants.some((consent) => consentIsLive(consent, at))) return "granted";
    return grants.length > 0 ? "expired" : "withdrawn";
  }

  private async subjectView(cid: string): Promise<SubjectView> {
    const subject = await this.deps.repos.subjects.get(cid);
    if (!subject) throw new EideticError("NOT_FOUND", "No enrolled subject uses that CID.", 404, false);
    const consents = await this.deps.repos.consents.listForSubject(cid);
    const template = await this.deps.repos.templates.activeForCid(cid);
    return toSubjectView(subject, consents, template, this.deps.now().toISOString());
  }

  /**
   * How many searches this account has left in the rolling hour. `limit` is null when no limit is set.
   * Refused attempts count too, the same way the limit counts them.
   */
  async searchAllowance(actor: Actor): Promise<{ limit: number | null; used: number; remaining: number | null; windowMinutes: number }> {
    const limit = this.deps.searchLimitPerHour ?? 0;
    const since = new Date(this.deps.now().getTime() - 60 * 60 * 1000).toISOString();
    const recent = await this.deps.repos.searches.countSince(actor.id, since);
    if (limit <= 0) return { limit: null, used: recent.counted, remaining: null, windowMinutes: 60 };
    return { limit, used: recent.counted, remaining: Math.max(0, limit - recent.counted), windowMinutes: 60 };
  }

  /**
   * A per-actor ceiling on searches in a rolling hour, so one account cannot sweep the gallery.
   * Counted from the searches table, so it holds across restarts and API instances.
   * Only the first refusal in a window is audited, so a flood of refused calls cannot flood the log.
   * The refusal says when the oldest counted search leaves the window (Retry-After on the HTTP reply).
   */
  private async enforceSearchLimit(input: {
    actor: Actor;
    purposeCode: string;
    legalBasis: LegalBasis;
    datasetId: string;
    edition: Edition;
    subjectCid?: string;
  }): Promise<void> {
    const limit = this.deps.searchLimitPerHour ?? 0;
    if (limit <= 0) return;
    const since = new Date(this.deps.now().getTime() - 60 * 60 * 1000).toISOString();
    const recent = await this.deps.repos.searches.countSince(input.actor.id, since);
    if (recent.counted < limit) return;
    const message = `Search refused. This account reached ${limit} searches in the last hour. The match did not run. Try again later.`;
    if (recent.rateLimited === 0) await this.recordDenial(input, "RATE_LIMITED", message);
    const error = new EideticError("RATE_LIMITED", message, 429, false);
    // The window includes its start, so the oldest search stops counting just after it is a full hour old:
    // the first whole second after that. At least 1, at most the window plus a second, so clock skew still gives a sane wait.
    const freesAt = recent.oldestCountedAt ? Date.parse(recent.oldestCountedAt) + 60 * 60 * 1000 : NaN;
    error.retryAfterSeconds = Number.isFinite(freesAt) ? Math.min(3601, Math.max(1, Math.floor((freesAt - this.deps.now().getTime()) / 1000) + 1)) : 3601;
    throw error;
  }

  private async recordDenial(
    input: { actor: Actor; purposeCode: string; legalBasis: LegalBasis; datasetId: string; edition: Edition; subjectCid?: string },
    code: DenialCode,
    message: string,
  ): Promise<void> {
    const now = this.deps.now().toISOString();
    const searchId = this.deps.ids.id("sch");
    const attestation: AuditAttestation = {
      outcome: "denied",
      matchRan: false,
      code,
      legalBasis: input.legalBasis,
      edition: input.edition,
      searchId,
      message: clipMessage(message),
    };
    if (input.purposeCode) attestation.purposeCode = input.purposeCode;
    if (input.datasetId) attestation.datasetId = input.datasetId;
    if (input.subjectCid) attestation.subjectCid = input.subjectCid;
    const checkpoint = await this.deps.transaction(async (tx) => {
      await tx.searches.insert({
        id: searchId,
        actorId: input.actor.id,
        purposeCode: input.purposeCode || "unspecified",
        legalBasis: input.legalBasis,
        datasetId: input.datasetId || "unspecified",
        edition: input.edition,
        subjectCid: input.subjectCid ?? null,
        status: "denied",
        denialCode: code,
        modelName: null,
        modelVersion: null,
        createdAt: now,
      });
      const recorded = await tx.audit.record({
        actorId: input.actor.id,
        action: "search",
        recordedAt: now,
        attestation,
      });
      return recorded.checkpoint;
    });
    await this.submit(checkpoint);
  }

  private async consentGate(input: {
    purposeCode: string;
    legalBasis: LegalBasis;
    datasetId: string;
    subjectCid?: string;
  }): Promise<{ state: "granted" | "withdrawn" | "expired" | "missing" | "not_enrolled" } | undefined> {
    if (!input.subjectCid) return undefined;
    const subject = await this.deps.repos.subjects.get(input.subjectCid);
    if (!subject) return { state: "not_enrolled" };
    if (subject.status === "withdrawn") return { state: "withdrawn" };
    const consents = await this.deps.repos.consents.listForSubject(subject.cid);
    const at = this.deps.now().toISOString();
    const matching = consents.filter(
      (consent) =>
        consent.status === "granted" &&
        consent.purposeCode === input.purposeCode &&
        consent.legalBasis === input.legalBasis &&
        consent.datasetIds.includes(input.datasetId),
    );
    if (matching.some((consent) => consentIsLive(consent, at))) return { state: "granted" };
    if (matching.length > 0) return { state: "expired" };
    const withdrawn = consents.some((consent) => consent.purposeCode === input.purposeCode && consent.status === "withdrawn");
    return withdrawn ? { state: "withdrawn" } : { state: "missing" };
  }

  private async requirePurpose(code: string): Promise<PurposeDefinition> {
    const purpose = await this.deps.repos.purposes.get(code);
    if (!purpose || !purpose.active) {
      throw new EideticError("PURPOSE_UNKNOWN", `Purpose ${code} is not an active enrolled purpose.`, 403, false);
    }
    return purpose;
  }

  /**
   * True only when the matcher's store says the template is gone. An adapter that cannot tell, or a store that
   * cannot be read just now, counts as holding it: the caller then behaves as it did before this check.
   */
  private async templateGone(storeKey: string): Promise<boolean> {
    if (!this.deps.matcher.holds) return false;
    try {
      const held = await this.deps.matcher.holds(storeKey);
      if (held === false) {
        console.error(JSON.stringify({ level: "warn", msg: "live template pointer has no stored template; treated as purged" }));
        return true;
      }
      return false;
    } catch (error) {
      console.error(JSON.stringify({ level: "warn", msg: "template store check failed", error: error instanceof Error ? error.name : "unknown" }));
      return false;
    }
  }

  private requireRole(actor: Actor, role: Role, message: string): void {
    if (actor.role !== role) throw new EideticError("FORBIDDEN", message, 403, false);
  }

  /**
   * Mirror a checkpoint to the transparency log. It is called after the change and its signed checkpoint have
   * committed, so a failure here must not undo or report failure for that change: an enrollment's catch would
   * otherwise purge a template the database still points at. The failure is logged (no subject) and the
   * checkpoint stays in the signed local log, which verify and export read.
   */
  private async submit(checkpoint: MerkleCheckpoint): Promise<void> {
    try {
      await this.deps.trillian.submit({
        merkleRoot: checkpoint.merkleRoot,
        leafCount: checkpoint.leafCount,
        throughSeq: checkpoint.throughSeq,
      });
    } catch (error) {
      console.error(
        JSON.stringify({ level: "warn", msg: "checkpoint not mirrored to the transparency log", throughSeq: checkpoint.throughSeq, error: error instanceof Error ? error.name : "unknown" }),
      );
    }
  }
}

/** The receipt for the audit entry this call wrote: its own seq and hash, not whatever is at the head by now. */
/** Most candidates one search keeps and shows a reviewer. */
const SEARCH_TOP_K = 3;

function receipt(recorded: { entry: { seq: number; hash: string }; checkpoint: MerkleCheckpoint }): AuditReceipt {
  return { seq: recorded.entry.seq, hash: recorded.entry.hash, merkleRoot: recorded.checkpoint.merkleRoot };
}

function toSubjectView(subject: SubjectRecord, consents: ConsentGrant[], template: TemplatePointer | null, at: string): SubjectView {
  return {
    cid: subject.cid,
    displayName: subject.displayName,
    status: subject.status,
    enrolledAt: subject.enrolledAt,
    withdrawnAt: subject.withdrawnAt,
    recordAttributes: subject.recordAttributes,
    consents: consents.map((consent) => ({
      purposeCode: consent.purposeCode,
      datasetIds: consent.datasetIds,
      legalBasis: consent.legalBasis,
      status: consent.status,
      expiresAt: consent.expiresAt,
      expired: consent.status === "granted" && !consentIsLive(consent, at),
      receiptHash: consent.receiptHash,
    })),
    template: { present: Boolean(template), quality: template?.quality ?? null },
  };
}

function cleanName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 80 || /[\u0000-\u001f]/.test(trimmed)) {
    throw new EideticError("VALIDATION", "Display name must be 1–80 visible characters.", 422, false);
  }
  return trimmed;
}

function sameSet(left: string[], right: string[]): boolean {
  return [...left].sort().join("\0") === [...right].sort().join("\0");
}

export const defaultRedactor = new LocalPatternRedactor();

/**
 * A search's purpose code, dataset id and subject CID go into the append-only audit log, even when the search is
 * refused, and erasure cannot take them out. Text that is not a code or a CID (a name, a birth date typed into the
 * purpose box) is refused before anything is recorded, with existing (translated) refusal text. A blank purpose is
 * left to the PURPOSE_REQUIRED refusal.
 */
function assertSearchIdentifiers(input: SearchInput): void {
  const purposeCode = input.purposeCode.trim();
  if (purposeCode && !CODE_PATTERN.test(input.purposeCode)) {
    throw new EideticError("VALIDATION", "Search refused. No enrolled purpose matches this request. ei·det·ic™ fails closed and did not run a match.", 422, false);
  }
  if (input.datasetId && !CODE_PATTERN.test(input.datasetId)) {
    throw new EideticError("VALIDATION", "Search refused. No subject has granted consent for this purpose and dataset. The match did not run.", 422, false);
  }
  if (input.subjectCid !== undefined && !CID_PATTERN.test(input.subjectCid)) {
    throw new EideticError("VALIDATION", "A Cumulus://ID™ style subject id must look like cid://infinitum/<id>.", 422, false);
  }
}

/**
 * The audit message for a purpose write. A first publication keeps its short message. A retirement, a reactivation and
 * an edit each say so, and a reactivation or edit lists the datasets, legal bases and roles the purpose now allows, so
 * an auditor can see from the log when a purpose stopped or started allowing searches and what it was widened to.
 */
function purposeUpsertMessage(previous: PurposeDefinition | null, purpose: PurposeDefinition): string {
  if (!previous) return `Purpose ${purpose.code} was published for ${purpose.edition} use.`;
  // Written while retired (or retiring it): searches under it stay refused, which is what the auditor needs to know.
  if (!purpose.active) return `Purpose ${purpose.code} was retired.`;
  const datasets = purpose.datasetIds.join(", ");
  const bases = purpose.legalBases.join(", ");
  const roles = purpose.allowedRoles.join(", ");
  if (!previous.active && purpose.active) {
    return `Purpose ${purpose.code} was reactivated for ${purpose.edition} use. Datasets: ${datasets}. Legal bases: ${bases}. Roles: ${roles}.`;
  }
  return `Purpose ${purpose.code} was edited for ${purpose.edition} use. Datasets: ${datasets}. Legal bases: ${bases}. Roles: ${roles}.`;
}
