// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import type { ConsentGrant, ReviewRecord, SearchRecord, SubjectRecord, TemplatePointer } from "@eidetic/contracts";
import { MemoryDatabase } from "./memory.js";

const grant = (over: Partial<ConsentGrant>): ConsentGrant => ({
  id: "g1",
  cid: "c1",
  purposeCode: "p",
  datasetIds: ["d"],
  legalBasis: "consent",
  status: "granted",
  grantedAt: "2026-01-01T00:00:00.000Z",
  withdrawnAt: null,
  expiresAt: null,
  receiptHash: "h",
  ...over,
} as ConsentGrant);

const search = (over: Partial<SearchRecord>): SearchRecord =>
  ({
    id: "s1",
    actorId: "a1",
    purposeCode: "p",
    legalBasis: "consent",
    datasetId: "d",
    edition: "civilian",
    subjectCid: null,
    status: "pending_review",
    denialCode: null,
    modelName: null,
    modelVersion: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...over,
  }) as SearchRecord;

const pointer = (over: Partial<TemplatePointer>): TemplatePointer => ({
  id: "t1",
  cid: "c1",
  storeKey: "k",
  quality: 1,
  modelName: "m",
  modelVersion: "1",
  createdAt: "2026-01-01T00:00:00.000Z",
  purgedAt: null,
  ...over,
});

describe("MemoryDatabase", () => {
  it("rolls every table back when a transaction throws, and keeps committed work", async () => {
    const db = new MemoryDatabase();
    await db.transaction(async (r) => r.consents.insert(grant({ id: "kept" })));
    await expect(
      db.transaction(async (r) => {
        await r.consents.insert(grant({ id: "lost" }));
        await r.consents.withdrawAll("c1", "2026-02-01T00:00:00.000Z");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(db.consents.map((c) => c.id)).toEqual(["kept"]);
    expect(db.consents[0].status).toBe("granted");
    // The queue survives a failed transaction.
    await expect(db.transaction(async () => 7)).resolves.toBe(7);
  });

  it("withdrawPurpose touches only that purpose's granted rows and reports the count", async () => {
    const db = new MemoryDatabase();
    const { consents } = db.repos;
    await consents.insert(grant({ id: "a", purposeCode: "p" }));
    await consents.insert(grant({ id: "b", purposeCode: "q" }));
    await consents.insert(grant({ id: "c", purposeCode: "p", status: "withdrawn", withdrawnAt: "2026-01-02T00:00:00.000Z" }));
    expect(await consents.withdrawPurpose("c1", "p", "2026-03-01T00:00:00.000Z")).toBe(1);
    expect(await consents.withdrawPurpose("c1", "p", "2026-03-01T00:00:00.000Z")).toBe(0);
    expect(db.consents.find((c) => c.id === "b")?.status).toBe("granted");
    expect(db.consents.find((c) => c.id === "c")?.withdrawnAt).toBe("2026-01-02T00:00:00.000Z");
  });

  it("orders grants oldest first, ties by purpose code, and returns copies", async () => {
    const db = new MemoryDatabase();
    const { consents } = db.repos;
    await consents.insert(grant({ id: "late", grantedAt: "2026-05-01T00:00:00.000Z", purposeCode: "a" }));
    await consents.insert(grant({ id: "z", purposeCode: "z" }));
    await consents.insert(grant({ id: "b", purposeCode: "b" }));
    const listed = await consents.listForSubject("c1");
    expect(listed.map((c) => c.id)).toEqual(["b", "z", "late"]);
    listed[0].status = "withdrawn";
    expect(db.consents.find((c) => c.id === "b")?.status).toBe("granted");
  });

  it("listEligible needs a live grant, matching purpose, basis and dataset, and an active subject", async () => {
    const db = new MemoryDatabase();
    const subject = (cid: string, status: string) => ({ cid, status, displayName: cid }) as unknown as SubjectRecord;
    db.subjects.push(subject("c1", "active"), subject("c2", "erased"), subject("c3", "active"), subject("c4", "active"));
    const at = "2026-06-01T00:00:00.000Z";
    await db.repos.consents.insert(grant({ id: "1", cid: "c1" }));
    await db.repos.consents.insert(grant({ id: "2", cid: "c2" }));
    await db.repos.consents.insert(grant({ id: "3", cid: "c3", expiresAt: "2026-05-01T00:00:00.000Z" }));
    await db.repos.consents.insert(grant({ id: "4", cid: "c4", datasetIds: ["other"] }));
    const eligible = await db.repos.consents.listEligible("p", "d", "consent", at);
    expect(eligible.map((s) => s.cid)).toEqual(["c1"]);
  });

  it("picks the newest active template per cid, breaking ties by id, and skips purged ones", async () => {
    const db = new MemoryDatabase();
    const { templates } = db.repos;
    await templates.insert(pointer({ id: "t1", createdAt: "2026-01-01T00:00:00.000Z" }));
    await templates.insert(pointer({ id: "t2", createdAt: "2026-01-02T00:00:00.000Z" }));
    await templates.insert(pointer({ id: "t3", createdAt: "2026-01-02T00:00:00.000Z" }));
    await templates.insert(pointer({ id: "u1", cid: "c2" }));
    expect((await templates.activeForCid("c1"))?.id).toBe("t3");
    expect((await templates.activeForCids(["c1", "c2", "nope"])).map((t) => t.id).sort()).toEqual(["t3", "u1"]);
    await templates.markPurged("c1", "2026-02-01T00:00:00.000Z");
    expect(await templates.activeForCid("c1")).toBeNull();
    expect((await templates.activeForCid("c2"))?.id).toBe("u1");
  });

  it("countSince excludes RATE_LIMITED rows from the count but reports them", async () => {
    const db = new MemoryDatabase();
    const { searches } = db.repos;
    await searches.insert(search({ id: "old", createdAt: "2025-12-01T00:00:00.000Z" }));
    await searches.insert(search({ id: "a", createdAt: "2026-01-02T00:00:00.000Z" }));
    await searches.insert(search({ id: "b", createdAt: "2026-01-03T00:00:00.000Z" }));
    await searches.insert(search({ id: "r", createdAt: "2026-01-01T00:00:00.000Z", denialCode: "RATE_LIMITED", status: "denied" }));
    await searches.insert(search({ id: "x", actorId: "other", createdAt: "2026-01-02T00:00:00.000Z" }));
    expect(await searches.countSince("a1", "2026-01-01T00:00:00.000Z")).toEqual({
      counted: 2,
      rateLimited: 1,
      oldestCountedAt: "2026-01-02T00:00:00.000Z",
    });
    expect(await searches.countSince("nobody", "2026-01-01T00:00:00.000Z")).toEqual({ counted: 0, rateLimited: 0, oldestCountedAt: null });
  });

  it("records a review decision once and throws for an unknown review", async () => {
    const db = new MemoryDatabase();
    const base: ReviewRecord = { id: "r1", searchId: "s1", status: "pending", decision: null, selectedCid: null, notes: null, reviewerId: null, decidedAt: null, createdAt: "2026-01-01T00:00:00.000Z" };
    await db.repos.reviews.insert(base);
    const decided = { ...base, status: "decided" as const, decision: "confirm" as const, reviewerId: "rv" };
    expect(await db.repos.reviews.recordDecision(decided)).toBe(true);
    expect(await db.repos.reviews.recordDecision({ ...decided, decision: "reject" })).toBe(false);
    expect(db.reviews[0].decision).toBe("confirm");
    expect(await db.repos.reviews.countPending()).toBe(0);
    await expect(db.repos.reviews.recordDecision({ ...base, id: "ghost" })).rejects.toThrow("review missing");
  });

  it("bias.save returns the replaced report and subjects.insert refuses duplicates", async () => {
    const db = new MemoryDatabase();
    const r1 = { n: 1 } as never;
    const r2 = { n: 2 } as never;
    expect(await db.repos.bias.save("rel", r1, "t1")).toBeNull();
    expect(await db.repos.bias.save("rel", r2, "t2")).toBe(r1);
    expect(await db.repos.bias.get("rel")).toBe(r2);
    const s = { cid: "c1" } as SubjectRecord;
    expect(await db.repos.subjects.insert(s)).toBe(true);
    expect(await db.repos.subjects.insert(s)).toBe(false);
    await expect(db.repos.subjects.update({ cid: "zz" } as SubjectRecord)).rejects.toThrow("subject missing");
  });
});
