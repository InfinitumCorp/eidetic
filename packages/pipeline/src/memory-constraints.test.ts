// © Infinitum Corporation®. All rights reserved.
// The in-memory store refuses the rows PostgreSQL refuses (unique and foreign keys in apps/api/migrations), so a
// service bug that writes a duplicate or dangling row fails in tests instead of only in production.

import { describe, expect, it } from "vitest";
import type { ConsentGrant, ReviewRecord, SearchRecord, StoredCandidate, SubjectRecord, TemplatePointer } from "@eidetic/contracts";
import { MemoryDatabase } from "./memory.js";

const at = "2026-12-01T00:00:00.000Z";
const cid = "cid://infinitum/one";
const subject: SubjectRecord = { cid, displayName: "One", status: "active", recordAttributes: {}, enrolledAt: at, withdrawnAt: null };
const consent: ConsentGrant = {
  id: "g1",
  cid,
  purposeCode: "alpha",
  datasetIds: ["ds"],
  legalBasis: "consent",
  status: "granted",
  grantedAt: at,
  withdrawnAt: null,
  expiresAt: null,
  receiptHash: "h",
};
const pointer: TemplatePointer = { id: "t1", cid, storeKey: "k", quality: 0.9, modelName: "m", modelVersion: "1", createdAt: at, purgedAt: null };
const search: SearchRecord = {
  id: "s1",
  actorId: "dev-operator",
  purposeCode: "alpha",
  legalBasis: "consent",
  datasetId: "ds",
  edition: "civilian",
  subjectCid: null,
  status: "pending_review",
  denialCode: null,
  modelName: null,
  modelVersion: null,
  createdAt: at,
};
const candidate: StoredCandidate = { id: "c1", searchId: "s1", cid, confidence: 0.9, rank: 1, evidence: [], createdAt: at };
const review: ReviewRecord = {
  id: "r1",
  searchId: "s1",
  status: "pending",
  decision: null,
  selectedCid: null,
  notes: null,
  reviewerId: null,
  decidedAt: null,
  createdAt: at,
};

describe("memory store constraints", () => {
  it("refuses consents and template pointers for a subject that is not stored", async () => {
    const db = new MemoryDatabase();
    await expect(db.repos.consents.insert(consent)).rejects.toThrow(/consents_cid_fkey/);
    await expect(db.repos.templates.insert(pointer)).rejects.toThrow(/template_pointers_cid_fkey/);
    await db.repos.subjects.insert(subject);
    await db.repos.consents.insert(consent);
    await db.repos.templates.insert(pointer);
    await expect(db.repos.consents.insert(consent)).rejects.toThrow(/consents_pkey/);
    await expect(db.repos.templates.insert(pointer)).rejects.toThrow(/template_pointers_pkey/);
  });

  it("refuses duplicate searches, candidates and reviews, and rows for a search that is not stored", async () => {
    const db = new MemoryDatabase();
    await expect(db.repos.candidates.insertMany([candidate])).rejects.toThrow(/match_candidates_search_id_fkey/);
    await expect(db.repos.reviews.insert(review)).rejects.toThrow(/reviews_search_id_fkey/);
    await db.repos.searches.insert(search);
    await expect(db.repos.searches.insert(search)).rejects.toThrow(/searches_pkey/);
    await db.repos.candidates.insertMany([candidate]);
    await expect(db.repos.candidates.insertMany([{ ...candidate, id: "c2", rank: 2 }, candidate])).rejects.toThrow(/match_candidates_pkey/);
    await db.repos.reviews.insert(review);
    await expect(db.repos.reviews.insert(review)).rejects.toThrow(/reviews_pkey/);
    await expect(db.repos.reviews.insert({ ...review, id: "r2" })).rejects.toThrow(/reviews_search_id_key/);
  });

  it("refuses a second actor with the same token hash; the same actor twice is a no-op", async () => {
    const db = new MemoryDatabase();
    await db.repos.actors.insert({ id: "a1", displayName: "A", role: "admin", tokenHash: "x" });
    await db.repos.actors.insert({ id: "a1", displayName: "A", role: "admin", tokenHash: "x" });
    await expect(db.repos.actors.insert({ id: "a2", displayName: "B", role: "admin", tokenHash: "x" })).rejects.toThrow(/actors_token_hash_key/);
    expect(db.actors).toHaveLength(1);
  });

  it("rolls the rows back when a transaction hits a refused row", async () => {
    const db = new MemoryDatabase();
    await db.repos.subjects.insert(subject);
    await expect(
      db.transaction(async (repos) => {
        await repos.consents.insert(consent);
        await repos.consents.insert(consent);
      }),
    ).rejects.toThrow(/consents_pkey/);
    expect(db.consents).toHaveLength(0);
  });
});

describe("memory store copies rows", () => {
  it("keeps what was written when the caller changes its object afterwards", async () => {
    const db = new MemoryDatabase();
    const written = structuredClone(subject);
    await db.repos.subjects.insert(written);
    written.displayName = "Changed after insert";
    const grant = structuredClone(consent);
    await db.repos.consents.insert(grant);
    grant.status = "withdrawn";
    grant.datasetIds.push("other");
    const queued = structuredClone(search);
    await db.repos.searches.insert(queued);
    queued.status = "decided";
    expect((await db.repos.subjects.get(cid))?.displayName).toBe("One");
    expect(await db.repos.consents.listForSubject(cid)).toEqual([consent]);
    expect((await db.repos.searches.get("s1"))?.status).toBe("pending_review");
  });
});
