// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { syntheticFixture } from "@eidetic/matcher";
import { createMemoryRuntime } from "./runtime.js";
import { seedReferenceData } from "./seed.js";

const AVERY = "cid://infinitum/fixture-avery-quinn";

async function desk() {
  const runtime = createMemoryRuntime();
  await seedReferenceData(runtime.repos, { demoMode: true });
  const actor = async (id: string) => {
    const found = await runtime.repos.actors.get(id);
    if (!found) throw new Error(`missing ${id}`);
    return found;
  };
  const admin = await actor("actor-admin");
  const operator = await actor("actor-operator");
  await runtime.service.enroll({
    actor: admin,
    cid: AVERY,
    displayName: "Avery Quinn",
    image: syntheticFixture("avery-quinn"),
    legalBasis: "consent",
    purposes: [
      { purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] },
      { purposeCode: "access_control", datasetIds: ["facility_access"] },
    ],
  });
  const search = (purposeCode: string, datasetId: string) =>
    runtime.service.search({
      actor: operator,
      purposeCode,
      legalBasis: "consent",
      datasetId,
      edition: "business",
      image: syntheticFixture("avery-quinn"),
    });
  return { service: runtime.service, admin, operator, search, reviewer: await actor("actor-reviewer") };
}

describe("erasing one person's data", () => {
  it("withdraws every consent, purges the template and removes the name", async () => {
    const { service, admin, search } = await desk();
    const view = await service.eraseSubject(admin, AVERY);

    expect(view.status).toBe("withdrawn");
    expect(view.template.present).toBe(false);
    expect(view.displayName).not.toContain("Avery");
    expect(view.consents.every((consent) => consent.status === "withdrawn")).toBe(true);
    await expect(search("record_reconciliation", "workforce_records")).rejects.toMatchObject({ matchRan: false });
    await expect(search("access_control", "facility_access")).rejects.toMatchObject({ matchRan: false });
  });

  it("keeps the CID and writes one erase entry; the audit chain still verifies", async () => {
    const { service, admin } = await desk();
    await service.eraseSubject(admin, AVERY);
    const entries = (await service.listAudit()).filter((entry) => entry.action === "erase");
    expect(entries).toHaveLength(1);
    expect(entries[0]?.attestation).toMatchObject({ subjectCid: AVERY, sealedStorePurged: true, matchRan: false });
    expect(JSON.stringify(entries[0]?.attestation)).not.toContain("Avery");
    expect((await service.verifyAudit()).ok).toBe(true);
  });

  it("is safe to repeat: it records another entry and changes nothing else", async () => {
    const { service, admin } = await desk();
    const first = await service.eraseSubject(admin, AVERY);
    const second = await service.eraseSubject(admin, AVERY);
    expect(second).toEqual(first);
    expect((await service.listAudit()).filter((entry) => entry.action === "erase")).toHaveLength(2);
    expect((await service.verifyAudit()).ok).toBe(true);
  });

  it("still answers the person's access report: the erasure shows, the name does not", async () => {
    const { service, admin, search } = await desk();
    await search("record_reconciliation", "workforce_records");
    await service.eraseSubject(admin, AVERY);
    const report = await service.subjectAccess(admin, AVERY);
    expect(report.subject.template.present).toBe(false);
    expect(report.activity.some((item) => item.action === "erase" && item.involvement === "named")).toBe(true);
    // The search they came up in before the erasure is still accounted for, by CID only.
    expect(report.activity.some((item) => item.action === "search" && item.involvement === "candidate")).toBe(true);
    expect(JSON.stringify(report)).not.toContain("Avery");
  });

  it("refuses non-admins and unknown CIDs without writing anything", async () => {
    const { service, admin, operator } = await desk();
    const before = (await service.listAudit()).length;
    await expect(service.eraseSubject(operator, AVERY)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(service.eraseSubject(admin, "cid://infinitum/nobody")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await service.listAudit()).length).toBe(before);
  });

  it("withholds a reviewer's notes about the search once a candidate is erased", async () => {
    const { service, admin, reviewer, search } = await desk();
    const result = await search("record_reconciliation", "workforce_records");
    await service.decide({ actor: reviewer, reviewId: result.reviewId, decision: "reject", notes: "Not Avery Quinn, different badge photo." });
    expect((await service.getReview(result.reviewId, "admin")).notes).toContain("Avery Quinn");

    await service.eraseSubject(admin, AVERY);
    for (const viewer of ["admin", "auditor", "reviewer", "operator"] as const) {
      expect((await service.getReview(result.reviewId, viewer)).notes).toBe("[redacted]");
    }
  });
});
