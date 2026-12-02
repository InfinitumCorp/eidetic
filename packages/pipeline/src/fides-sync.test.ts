// © Infinitum Corporation®. All rights reserved.
// Fides hears about withdrawals as well as grants, and a Fides failure never undoes a withdrawal.

import { describe, expect, it } from "vitest";
import type { ConsentReceiptCredential, FidesConsentPort } from "@eidetic/consent";
import { syntheticFixture } from "@eidetic/matcher";
import { createMemoryRuntime } from "./runtime.js";
import { seedReferenceData } from "./seed.js";

const AVERY = "cid://infinitum/fixture-avery-quinn";

async function desk(failWithdrawals = false) {
  const sent: ConsentReceiptCredential["credentialSubject"][] = [];
  const fides: FidesConsentPort = {
    system: "fides",
    async pushPreference(receipt) {
      if (failWithdrawals && receipt.credentialSubject.status === "withdrawn") throw new Error("fides down");
      sent.push(receipt.credentialSubject);
      return { status: "queued", authoritative: "local" };
    },
  };
  const runtime = createMemoryRuntime({ fides });
  await seedReferenceData(runtime.repos, { demoMode: true });
  const admin = (await runtime.repos.actors.get("actor-admin"))!;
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
  return { service: runtime.service, admin, sent };
}

describe("Fides consent sync", () => {
  it("sends a withdrawn receipt for one purpose, then for the rest", async () => {
    const { service, admin, sent } = await desk();
    expect(sent.map((item) => [item.purposeCode, item.status])).toEqual([
      ["record_reconciliation", "granted"],
      ["access_control", "granted"],
    ]);
    await service.withdrawPurpose(admin, AVERY, "access_control");
    expect(sent.at(-1)).toMatchObject({ id: AVERY, purposeCode: "access_control", status: "withdrawn", datasetIds: ["facility_access"] });
    await service.withdraw(admin, AVERY);
    // Withdrawing the last purpose by withdraw-all sends only the grant still live.
    expect(sent.slice(3).map((item) => [item.purposeCode, item.status])).toEqual([["record_reconciliation", "withdrawn"]]);
  });

  it("keeps the withdrawal when Fides cannot take it", async () => {
    const { service, admin } = await desk(true);
    const view = await service.withdraw(admin, AVERY);
    expect(view.status).toBe("withdrawn");
    expect(view.template.present).toBe(false);
  });
});
