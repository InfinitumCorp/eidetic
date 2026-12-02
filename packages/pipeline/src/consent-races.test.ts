// © Infinitum Corporation®. All rights reserved.
// Consent changes for one person happen one at a time, a template never outlives live consent, every change to a
// person's record is audited, and a failed write leaves nothing behind.

import { describe, expect, it } from "vitest";
import { syntheticFixture } from "@eidetic/matcher";
import { createMemoryRuntime } from "./runtime.js";
import { seedReferenceData } from "./seed.js";

const AVERY = "cid://infinitum/fixture-avery-quinn";

async function desk() {
  let clock = new Date("2026-11-07T12:00:00.000Z");
  const runtime = createMemoryRuntime({ now: () => clock });
  await seedReferenceData(runtime.repos, { demoMode: true });
  const admin = await runtime.repos.actors.get("actor-admin");
  const operator = await runtime.repos.actors.get("actor-operator");
  const reviewer = await runtime.repos.actors.get("actor-reviewer");
  if (!admin || !operator || !reviewer) throw new Error("demo actors missing");
  const enroll = (displayName = "Avery Quinn", accessExpiresAt?: string, recordAttributes?: Record<string, string>) =>
    runtime.service.enroll({
      actor: admin,
      cid: AVERY,
      displayName,
      image: syntheticFixture("avery-quinn"),
      legalBasis: "consent",
      recordAttributes,
      purposes: [
        { purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] },
        { purposeCode: "access_control", datasetIds: ["facility_access"], expiresAt: accessExpiresAt },
      ],
    });
  const audit = async (action: string) => (await runtime.service.listAudit()).filter((entry) => entry.action === action);
  return { ...runtime, admin, operator, reviewer, enroll, audit, advance: (ms: number) => void (clock = new Date(clock.getTime() + ms)) };
}

describe("consent changes for one person", () => {
  it("purges the template when the last live purpose is withdrawn, even with an expired grant on file", async () => {
    const { service, admin, enroll, advance } = await desk();
    await enroll("Avery Quinn", "2026-11-07T13:00:00.000Z");
    advance(2 * 60 * 60 * 1000);
    const view = await service.withdrawPurpose(admin, AVERY, "record_reconciliation");
    expect(view.status).toBe("withdrawn");
    expect(view.template.present).toBe(false);
  });

  it("purges the template when two purposes are withdrawn at the same moment", async () => {
    const { service, admin, enroll, audit } = await desk();
    await enroll();
    const outcomes = await Promise.allSettled([
      service.withdrawPurpose(admin, AVERY, "record_reconciliation"),
      service.withdrawPurpose(admin, AVERY, "access_control"),
    ]);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
    const view = (await service.listSubjects()).find((subject) => subject.cid === AVERY)!;
    expect(view.status).toBe("withdrawn");
    expect(view.template.present).toBe(false);
    expect((await audit("withdraw")).filter((entry) => entry.attestation.sealedStorePurged)).toHaveLength(1);
    expect((await service.verifyAudit()).ok).toBe(true);
  });

  it("records one full withdrawal when two arrive at once", async () => {
    const { service, admin, enroll, audit } = await desk();
    await enroll();
    const outcomes = await Promise.allSettled([service.withdraw(admin, AVERY), service.withdraw(admin, AVERY)]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((outcomes.find((outcome) => outcome.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "CONSENT_WITHDRAWN" });
    expect(await audit("withdraw")).toHaveLength(1);
  });

  it("does not undo a withdrawal that lands during a re-enrollment", async () => {
    const { service, admin, enroll } = await desk();
    await enroll();
    const [, withdrawn] = await Promise.allSettled([enroll("Avery Q."), service.withdraw(admin, AVERY)]);
    expect(withdrawn.status).toBe("fulfilled");
    const view = (await service.listSubjects()).find((subject) => subject.cid === AVERY)!;
    expect(view.status).toBe("withdrawn");
    expect(view.template.present).toBe(false);
  });

  it("audits a re-enrollment that changes the record without new consent, and skips one that changes nothing", async () => {
    const { enroll, audit } = await desk();
    await enroll();
    const before = (await audit("enroll")).length;
    await enroll("Avery Quinn");
    expect(await audit("enroll")).toHaveLength(before);
    const result = await enroll("Someone Else", undefined, { badge: "B-999" });
    expect(result.receipts).toEqual([]);
    const entries = await audit("enroll");
    expect(entries).toHaveLength(before + 1);
    expect(entries.at(-1)!.attestation).toMatchObject({ outcome: "recorded", matchRan: false, subjectCid: AVERY });
    expect(JSON.stringify(entries.at(-1)!.attestation)).not.toContain("B-999");
  });

  it("does not audit a re-enrollment whose attributes only come back in another key order", async () => {
    const { enroll, audit } = await desk();
    await enroll("Avery Quinn", undefined, { site: "north", badge: "B-1" });
    const before = (await audit("enroll")).length;
    // Postgres jsonb returns keys in its own order; the same attributes in another order are not a change.
    await enroll("Avery Quinn", undefined, { badge: "B-1", site: "north" });
    expect(await audit("enroll")).toHaveLength(before);
  });
});

describe("memory store transactions", () => {
  it("roll back every write when the transaction throws, as Postgres does", async () => {
    const { service, repos, db } = await desk();
    const before = { subjects: (await repos.subjects.list()).length, audit: (await service.listAudit()).length };
    await expect(
      db.transaction(async (tx) => {
        await tx.subjects.insert({ cid: "cid://infinitum/rolled-back", displayName: "Gone", status: "active", recordAttributes: {}, enrolledAt: "2026-11-07T12:00:00.000Z", withdrawnAt: null });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect((await repos.subjects.list()).length).toBe(before.subjects);
    expect((await service.listAudit()).length).toBe(before.audit);
    expect(await repos.subjects.get("cid://infinitum/rolled-back")).toBeNull();
  });
});
