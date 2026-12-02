// © Infinitum Corporation®. All rights reserved.
// The lapsed-consent sweep and consent renewal decide under the subject's lock, so neither acts on a stale read:
// the sweep never purges a template whose consent was just renewed, and a renewal never lands after a withdrawal.

import { describe, expect, it } from "vitest";
import { LocalTrillianCheckpointPort } from "@eidetic/audit";
import type { ConsentReceiptCredential, FidesConsentPort } from "@eidetic/consent";
import { LocalPatternRedactor } from "@eidetic/contracts";
import { MemoryBiometricStore, MockMatcher, syntheticFixture } from "@eidetic/matcher";
import { LocalPolicyDecider } from "@eidetic/policy";
import { MemoryDatabase } from "./memory.js";
import { createIdFactory } from "./runtime.js";
import { seedReferenceData } from "./seed.js";
import { EideticService } from "./service.js";

const AVERY = "cid://infinitum/fixture-avery-quinn";

/** Two API instances over one database and one sealed store, as in production with more than one replica. */
async function twoInstances(onPush?: (receipt: ConsentReceiptCredential) => Promise<void>) {
  let clock = new Date("2026-11-07T12:00:00.000Z");
  const db = new MemoryDatabase();
  const matcher = new MockMatcher(new MemoryBiometricStore());
  const sent: ConsentReceiptCredential["credentialSubject"][] = [];
  const fides: FidesConsentPort = {
    system: "fides",
    async pushPreference(receipt) {
      sent.push(receipt.credentialSubject);
      await onPush?.(receipt);
      return { status: "queued", authoritative: "local" };
    },
  };
  const instance = () =>
    new EideticService({
      repos: db.repos,
      transaction: (fn) => db.transaction(fn),
      matcher,
      policy: new LocalPolicyDecider(),
      redactor: new LocalPatternRedactor(),
      fides,
      trillian: new LocalTrillianCheckpointPort(),
      milEnabled: false,
      now: () => clock,
      ids: createIdFactory(),
    });
  await seedReferenceData(db.repos, { demoMode: true });
  const admin = (await db.repos.actors.get("actor-admin"))!;
  const first = instance();
  const second = instance();
  await first.enroll({
    actor: admin,
    cid: AVERY,
    displayName: "Avery Quinn",
    image: syntheticFixture("avery-quinn"),
    legalBasis: "consent",
    purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"], expiresAt: "2026-11-08T00:00:00.000Z" }],
  });
  return { db, first, second, admin, sent, advanceTo: (iso: string) => void (clock = new Date(iso)) };
}

describe("consent decisions under the subject lock", () => {
  it("the sweep leaves a subject alone when a renewal lands after its first read", async () => {
    const { db, first, admin, advanceTo } = await twoInstances();
    advanceTo("2026-11-09T00:00:00.000Z");
    const [swept, renewed] = await Promise.allSettled([
      first.sweepLapsedConsent(admin),
      first.renewConsent(admin, AVERY, "record_reconciliation", "2027-11-09T00:00:00.000Z"),
    ]);
    expect(renewed.status).toBe("fulfilled");
    expect(swept.status === "fulfilled" && swept.value.purged).toEqual([]);
    // The renewed consent is live, so the template it covers has to still be there.
    expect(await db.repos.templates.activeForCid(AVERY)).not.toBeNull();
    expect((await first.listAudit()).some((entry) => entry.action === "consent_lapsed")).toBe(false);
    expect((await first.verifyAudit()).ok).toBe(true);
  });

  it("a renewal refuses when another instance records a withdrawal while it runs, and Fides hears the withdrawal last", async () => {
    let withdrawOnce: (() => Promise<unknown>) | null = null;
    const { db, first, second, admin, sent } = await twoInstances(async (receipt) => {
      // The renewal's grant reaches Fides after its reads and before it is stored: withdraw on the other instance then.
      if (receipt.credentialSubject.status === "granted" && withdrawOnce) {
        const run = withdrawOnce;
        withdrawOnce = null;
        await run();
      }
    });
    withdrawOnce = () => second.withdraw(admin, AVERY);
    await expect(first.renewConsent(admin, AVERY, "record_reconciliation", "2027-11-09T00:00:00.000Z")).rejects.toMatchObject({
      code: "CONSENT_WITHDRAWN",
    });
    const grants = await db.repos.consents.listForSubject(AVERY);
    expect(grants.filter((consent) => consent.status === "granted")).toEqual([]);
    expect((await db.repos.subjects.get(AVERY))?.status).toBe("withdrawn");
    expect((await first.listAudit()).some((entry) => entry.action === "consent_renewed")).toBe(false);
    expect(sent.at(-1)).toMatchObject({ purposeCode: "record_reconciliation", status: "withdrawn" });
  });
});
