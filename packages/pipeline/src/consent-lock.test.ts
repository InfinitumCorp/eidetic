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
async function twoInstances(
  onPush?: (receipt: ConsentReceiptCredential) => Promise<void>,
  beforeFirstTransaction?: () => Promise<void>,
) {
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
  const instance = (beforeTransaction?: () => Promise<void>) =>
    new EideticService({
      repos: db.repos,
      transaction: async (fn) => {
        await beforeTransaction?.();
        return db.transaction(fn);
      },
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
  const first = instance(() => beforeFirstTransaction?.() ?? Promise.resolve());
  const second = instance();
  await first.enroll({
    actor: admin,
    cid: AVERY,
    displayName: "Avery Quinn",
    image: syntheticFixture("avery-quinn"),
    legalBasis: "consent",
    purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"], expiresAt: "2026-11-08T00:00:00.000Z" }],
  });
  const operator = (await db.repos.actors.get("actor-operator"))!;
  const reviewer = (await db.repos.actors.get("actor-reviewer"))!;
  return { db, matcher, first, second, admin, operator, reviewer, sent, advanceTo: (iso: string) => void (clock = new Date(iso)) };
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

  it("an enrollment refuses when another instance withdraws one of its purposes after its first read", async () => {
    let between: (() => Promise<unknown>) | null = null;
    const { db, first, second, admin } = await twoInstances(undefined, async () => {
      const run = between;
      between = null;
      await run?.();
    });
    const purposes = [
      { purposeCode: "record_reconciliation", datasetIds: ["workforce_records"], expiresAt: "2026-11-08T00:00:00.000Z" },
      { purposeCode: "access_control", datasetIds: ["facility_access"] },
    ];
    const request = { actor: admin, cid: AVERY, displayName: "Avery Quinn", image: syntheticFixture("avery-quinn"), legalBasis: "consent" as const, purposes };
    await first.enroll(request);
    // Both purposes are live, so a repeat enrollment records nothing new. Another instance withdraws one of them
    // after this enrollment has read the grants and before it writes.
    between = () => second.withdrawPurpose(admin, AVERY, "access_control");
    await expect(first.enroll(request)).rejects.toMatchObject({ code: "CONSENT_WITHDRAWN" });
    const live = (await db.repos.consents.listForSubject(AVERY)).filter((consent) => consent.status === "granted");
    expect(live.map((consent) => consent.purposeCode)).toEqual(["record_reconciliation"]);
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

  it("a confirmation refuses when another instance records a withdrawal just before it is written", async () => {
    let hook: (() => Promise<unknown>) | null = null;
    const { first, second, admin, operator, reviewer } = await twoInstances(undefined, async () => {
      const run = hook;
      hook = null;
      await run?.();
    });
    const search = await first.search({
      actor: operator,
      purposeCode: "record_reconciliation",
      legalBasis: "consent",
      datasetId: "workforce_records",
      edition: "business",
      image: syntheticFixture("avery-quinn"),
    });
    // The confirm's first check passes; the withdrawal commits on the other instance before the decision is written.
    hook = () => second.withdraw(admin, AVERY);
    await expect(
      first.decide({ actor: reviewer, reviewId: search.reviewId, decision: "confirm", selectedCid: AVERY, notes: "Badge photo matches the record." }),
    ).rejects.toMatchObject({ code: "CONSENT_WITHDRAWN" });
    const review = await first.getReview(search.reviewId);
    expect(review).toMatchObject({ status: "pending", selectedCid: null });
    const last = (await first.listAudit()).at(-1)!;
    expect(last).toMatchObject({ action: "review", attestation: { outcome: "denied", code: "CONSENT_WITHDRAWN", subjectCid: AVERY } });
    expect((await first.verifyAudit()).ok).toBe(true);
    // The review can still be closed without naming anyone.
    await expect(
      first.decide({ actor: reviewer, reviewId: search.reviewId, decision: "reject", notes: "Subject withdrew; closing." }),
    ).resolves.toMatchObject({ finalDecision: "reject", selectedCid: null });
  });

  it("a confirmation refuses when another instance retires the search's purpose just before it is written", async () => {
    let hook: (() => Promise<unknown>) | null = null;
    const { first, second, admin, operator, reviewer } = await twoInstances(undefined, async () => {
      const run = hook;
      hook = null;
      await run?.();
    });
    const search = await first.search({
      actor: operator,
      purposeCode: "record_reconciliation",
      legalBasis: "consent",
      datasetId: "workforce_records",
      edition: "business",
      image: syntheticFixture("avery-quinn"),
    });
    const purpose = (await second.listPurposes()).find((item) => item.code === "record_reconciliation")!;
    // The confirm's first purpose check passes; the retirement commits on the other instance before the write.
    hook = () => second.createPurpose(admin, { ...purpose, active: false });
    await expect(
      first.decide({ actor: reviewer, reviewId: search.reviewId, decision: "confirm", selectedCid: AVERY, notes: "Badge photo matches the record." }),
    ).rejects.toMatchObject({ code: "PURPOSE_INACTIVE" });
    expect(await first.getReview(search.reviewId)).toMatchObject({ status: "pending", selectedCid: null });
    const last = (await first.listAudit()).at(-1)!;
    expect(last).toMatchObject({ action: "review", attestation: { outcome: "denied", code: "PURPOSE_INACTIVE", reviewId: search.reviewId } });
    expect((await first.verifyAudit()).ok).toBe(true);
  });

  it("a confirmation refuses when another instance narrows the purpose off the search's dataset just before it is written", async () => {
    let hook: (() => Promise<unknown>) | null = null;
    const { first, second, admin, operator, reviewer } = await twoInstances(undefined, async () => {
      const run = hook;
      hook = null;
      await run?.();
    });
    const search = await first.search({
      actor: operator,
      purposeCode: "record_reconciliation",
      legalBasis: "consent",
      datasetId: "workforce_records",
      edition: "business",
      image: syntheticFixture("avery-quinn"),
    });
    const purpose = (await second.listPurposes()).find((item) => item.code === "record_reconciliation")!;
    hook = () => second.createPurpose(admin, { ...purpose, datasetIds: ["visitor_log"] });
    await expect(
      first.decide({ actor: reviewer, reviewId: search.reviewId, decision: "confirm", selectedCid: AVERY, notes: "Badge photo matches the record." }),
    ).rejects.toMatchObject({ code: "DATASET_OUT_OF_SCOPE" });
    expect(await first.getReview(search.reviewId)).toMatchObject({ status: "pending" });
    const last = (await first.listAudit()).at(-1)!;
    expect(last).toMatchObject({
      attestation: { outcome: "denied", code: "DATASET_OUT_OF_SCOPE", datasetId: "workforce_records", purposeCode: "record_reconciliation" },
    });
  });

  it("a search reply shows a withdrawal that landed while the match ran", async () => {
    const { matcher, first, second, admin, operator } = await twoInstances();
    const match = matcher.match.bind(matcher);
    matcher.match = async (request) => {
      const report = await match(request);
      await second.withdraw(admin, AVERY);
      return report;
    };
    const search = await first.search({
      actor: operator,
      purposeCode: "record_reconciliation",
      legalBasis: "consent",
      datasetId: "workforce_records",
      edition: "business",
      image: syntheticFixture("avery-quinn"),
    });
    expect(search.candidates.find((candidate) => candidate.cid === AVERY)?.consentStatus).toBe("withdrawn");
  });

  it("a search reply does not carry the old name of someone erased while the match ran", async () => {
    const { matcher, first, second, admin, operator } = await twoInstances();
    const match = matcher.match.bind(matcher);
    matcher.match = async (request) => {
      const report = await match(request);
      await second.eraseSubject(admin, AVERY);
      return report;
    };
    const search = await first.search({
      actor: operator,
      purposeCode: "record_reconciliation",
      legalBasis: "consent",
      datasetId: "workforce_records",
      edition: "business",
      image: syntheticFixture("avery-quinn"),
    });
    const avery = search.candidates.find((candidate) => candidate.cid === AVERY);
    expect(avery?.consentStatus).toBe("withdrawn");
    expect(JSON.stringify(search)).not.toContain("Avery Quinn");
  });

  it("the sweep records each purge at the time it happens, not the time the sweep started", async () => {
    // Every transaction the sweep opens starts five minutes after the sweep did.
    let beforeTransaction: (() => void) | null = null;
    const { db, first, admin, advanceTo } = await twoInstances(undefined, async () => beforeTransaction?.());
    advanceTo("2026-11-09T00:00:00.000Z");
    beforeTransaction = () => advanceTo("2026-11-09T00:05:00.000Z");
    const result = await first.sweepLapsedConsent(admin);
    expect(result.checkedAt).toBe("2026-11-09T00:00:00.000Z");
    expect(result.purged).toHaveLength(1);
    const entry = (await db.repos.audit.list()).find((item) => item.seq === result.purged[0]!.seq);
    expect(entry?.recordedAt).toBe("2026-11-09T00:05:00.000Z");
  });
});
