// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { syntheticFixture } from "@eidetic/matcher";
import { createMemoryRuntime } from "./runtime.js";
import { seedReferenceData } from "./seed.js";

const AVERY = "cid://infinitum/fixture-avery-quinn";

async function desk() {
  let clock = new Date("2026-12-01T00:00:00.000Z");
  const runtime = createMemoryRuntime({ now: () => clock });
  await seedReferenceData(runtime.repos, { demoMode: true });
  const actor = async (id: string) => {
    const found = await runtime.repos.actors.get(id);
    if (!found) throw new Error(`missing ${id}`);
    return found;
  };
  const admin = await actor("actor-admin");
  const operator = await actor("actor-operator");
  const directed = (purposeCode: string, datasetId: string) =>
    runtime.service.search({
      actor: operator,
      purposeCode,
      legalBasis: "consent",
      datasetId,
      edition: "business",
      subjectCid: AVERY,
      image: syntheticFixture("avery-quinn"),
    });
  return {
    service: runtime.service,
    admin,
    directed,
    advance: (days: number) => {
      clock = new Date(clock.getTime() + days * 86_400_000);
    },
  };
}

describe("a refused directed search", () => {
  it("never names the person, in the refusal or in the audit log", async () => {
    const { service, admin, directed, advance } = await desk();
    await service.enroll({
      actor: admin,
      cid: AVERY,
      displayName: "Avery Quinn",
      image: syntheticFixture("avery-quinn"),
      legalBasis: "consent",
      purposes: [
        { purposeCode: "record_reconciliation", datasetIds: ["workforce_records"], expiresAt: "2026-12-10T00:00:00.000Z" },
        { purposeCode: "access_control", datasetIds: ["facility_access"] },
      ],
    });
    advance(20);
    await expect(directed("record_reconciliation", "workforce_records")).rejects.toMatchObject({ code: "CONSENT_EXPIRED" });
    await service.withdraw(admin, AVERY);
    await expect(directed("access_control", "facility_access")).rejects.toMatchObject({ code: "CONSENT_WITHDRAWN" });

    const refusals = await Promise.allSettled([
      directed("record_reconciliation", "workforce_records"),
      directed("access_control", "facility_access"),
    ]);
    for (const refusal of refusals) {
      expect(refusal.status).toBe("rejected");
      expect(String((refusal as PromiseRejectedResult).reason.message)).not.toMatch(/Avery|Quinn/);
    }
    const searches = (await service.listAudit()).filter((entry) => entry.action === "search");
    expect(searches.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(searches)).not.toMatch(/Avery|Quinn/);
  });
});

describe("withdrawing the last live purpose", () => {
  it("withdraws expired grants too, so none can be renewed after the person comes back", async () => {
    const { service, admin, advance } = await desk();
    await service.enroll({
      actor: admin,
      cid: AVERY,
      displayName: "Avery Quinn",
      image: syntheticFixture("avery-quinn"),
      legalBasis: "consent",
      purposes: [
        { purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] },
        { purposeCode: "access_control", datasetIds: ["facility_access"], expiresAt: "2026-12-10T00:00:00.000Z" },
      ],
    });
    advance(20);
    const view = await service.withdrawPurpose(admin, AVERY, "record_reconciliation");
    expect(view.status).toBe("withdrawn");
    expect(view.consents.every((consent) => consent.status === "withdrawn")).toBe(true);

    // The person agrees again to one purpose only. The old, expired grant for the other must stay dead.
    await service.enroll({
      actor: admin,
      cid: AVERY,
      displayName: "Avery Quinn",
      image: syntheticFixture("avery-quinn"),
      legalBasis: "consent",
      purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
    });
    await expect(service.renewConsent(admin, AVERY, "access_control", "2027-12-01T00:00:00.000Z")).rejects.toBeTruthy();
    const after = (await service.listSubjects()).find((subject) => subject.cid === AVERY)!;
    expect(after.consents.filter((consent) => consent.purposeCode === "access_control" && consent.status === "granted")).toHaveLength(0);
    expect((await service.verifyAudit()).ok).toBe(true);
  });
});
