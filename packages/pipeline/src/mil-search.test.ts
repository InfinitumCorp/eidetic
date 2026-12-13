// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { EideticError } from "@eidetic/contracts";
import { HttpOdinPort, type OdinNotice, type OdinPort } from "@eidetic/mil";
import { MemoryBiometricStore, MockMatcher, syntheticFixture, type MatchRequest, type MatcherAdapter } from "@eidetic/matcher";
import { createMemoryRuntime } from "./runtime.js";
import { DEMO_ACTORS, seedReferenceData } from "./seed.js";

class SpyMatcher implements MatcherAdapter {
  matchCalls = 0;
  constructor(private readonly inner: MatcherAdapter) {}
  get model() {
    return this.inner.model;
  }
  assess(image: Uint8Array) {
    return this.inner.assess(image);
  }
  enroll(image: Uint8Array) {
    return this.inner.enroll(image);
  }
  match(request: MatchRequest) {
    this.matchCalls += 1;
    return this.inner.match(request);
  }
  purge(templateRef: string) {
    return this.inner.purge(templateRef);
  }
}

const CID = "cid://infinitum/fixture-avery-quinn";

async function desk(milEnabled: boolean, odin?: OdinPort) {
  const spy = new SpyMatcher(new MockMatcher(new MemoryBiometricStore()));
  const runtime = createMemoryRuntime({ matcher: spy, milEnabled, odin });
  await seedReferenceData(runtime.repos, { demoMode: true });
  const admin = await runtime.repos.actors.get(DEMO_ACTORS[0].id);
  const operator = await runtime.repos.actors.get(DEMO_ACTORS[1].id);
  const reviewer = await runtime.repos.actors.get(DEMO_ACTORS[2].id);
  if (!admin || !operator || !reviewer) throw new Error("demo actors missing");
  return { ...runtime, spy, admin, operator, reviewer };
}

describe("MIL personnel identity checks", () => {
  it("refuses enrollment and search while the flag is off, and does not call the matcher", async () => {
    const { service, spy, admin, operator } = await desk(false);
    await expect(
      service.enroll({
        actor: admin,
        displayName: "Avery Quinn",
        cid: CID,
        legalBasis: "consent",
        purposes: [{ purposeCode: "personnel_identity_check", datasetIds: ["personnel_roster"] }],
        image: syntheticFixture("avery-quinn"),
      }),
    ).rejects.toMatchObject({ code: "MIL_NOT_ENABLED", matchRan: false });
    await expect(
      service.search({
        actor: operator,
        purposeCode: "personnel_identity_check",
        legalBasis: "consent",
        datasetId: "personnel_roster",
        edition: "mil",
        image: syntheticFixture("avery-quinn"),
      }),
    ).rejects.toMatchObject({ code: "MIL_NOT_ENABLED", matchRan: false });
    expect(spy.matchCalls).toBe(0);
  });

  it("checks an enrolled person, keeps the result unconfirmed, and lets a different reviewer decide", async () => {
    const notices: OdinNotice[] = [];
    const { service, spy, admin, operator, reviewer } = await desk(true, {
      async notice(input) {
        notices.push(input);
        return {
          system: "ODIN",
          ticket: "odin_" + "ab".repeat(16),
          status: "pending_human_review",
          biometricAccepted: false,
          matchRan: false,
        };
      },
    });
    await service.enroll({
      actor: admin,
      displayName: "Avery Quinn",
      cid: CID,
      legalBasis: "consent",
      purposes: [{ purposeCode: "personnel_identity_check", datasetIds: ["personnel_roster"] }],
      image: syntheticFixture("avery-quinn"),
      recordAttributes: { badge: "WQ-1044" },
    });
    const result = await service.search({
      actor: operator,
      purposeCode: "personnel_identity_check",
      legalBasis: "consent",
      datasetId: "personnel_roster",
      edition: "mil",
      subjectCid: CID,
      image: syntheticFixture("avery-quinn"),
      recordHints: { badge: "WQ-1044" },
    });
    expect(result.finalDecision).toBeNull();
    expect(result.status).toBe("pending_review");
    expect(result.odinTicket).toBe("odin_" + "ab".repeat(16));
    expect(JSON.stringify(result)).not.toMatch(/embedding|templateRef|storeKey/);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      purposeCode: "personnel_identity_check",
      datasetId: "personnel_roster",
      subjectCid: CID,
      recordRef: "WQ-1044",
    });
    expect(notices[0]).not.toHaveProperty("image");
    expect(JSON.stringify(notices[0])).not.toMatch(/embedding/);
    expect(spy.matchCalls).toBe(1);

    await expect(
      service.decide({
        actor: operator,
        reviewId: result.reviewId,
        decision: "confirm",
        selectedCid: CID,
        notes: "The operator cannot close their own personnel check.",
      }),
    ).rejects.toBeInstanceOf(EideticError);

    const decided = await service.decide({
      actor: reviewer,
      reviewId: result.reviewId,
      decision: "confirm",
      selectedCid: CID,
      notes: "The consented roster record and the sealed similarity agree.",
    });
    expect(decided.finalDecision).toBe("confirm");
    expect(decided.matchRan).toBe(false);
    const audit = await service.listAudit();
    expect(audit.some((entry) => entry.attestation.odinTicket === result.odinTicket)).toBe(true);
  });

  it("does not match after withdrawal, and does not match when ODIN returns an identification", async () => {
    const { service, spy, admin, operator } = await desk(true);
    await service.enroll({
      actor: admin,
      displayName: "Avery Quinn",
      cid: CID,
      legalBasis: "consent",
      purposes: [{ purposeCode: "personnel_record_reconciliation", datasetIds: ["personnel_records"] }],
      image: syntheticFixture("avery-quinn"),
    });
    await service.withdraw(admin, CID);
    const calls = spy.matchCalls;
    await expect(
      service.search({
        actor: operator,
        purposeCode: "personnel_record_reconciliation",
        legalBasis: "consent",
        datasetId: "personnel_records",
        edition: "mil",
        subjectCid: CID,
        image: syntheticFixture("avery-quinn"),
      }),
    ).rejects.toMatchObject({ code: "CONSENT_WITHDRAWN", matchRan: false });
    expect(spy.matchCalls).toBe(calls);

    await service.enroll({
      actor: admin,
      displayName: "Avery Quinn",
      cid: CID,
      legalBasis: "consent",
      purposes: [{ purposeCode: "personnel_record_reconciliation", datasetIds: ["personnel_records"] }],
      image: syntheticFixture("avery-quinn"),
    });
    const identifying = new HttpOdinPort("http://127.0.0.1:9/odin", () =>
      Promise.resolve(
        new Response(JSON.stringify({ accepted: true, ticket: "odin_" + "cd".repeat(16), candidates: [{ cid: CID }] }), { status: 200 }),
      ),
    );
    const blocked = createMemoryRuntime({
      matcher: spy,
      milEnabled: true,
      odin: identifying,
    });
    await seedReferenceData(blocked.repos, { demoMode: true });
    // The identifying sidecar is a fresh runtime, so enroll again there.
    await blocked.service.enroll({
      actor: admin,
      displayName: "Avery Quinn",
      cid: CID,
      legalBasis: "consent",
      purposes: [{ purposeCode: "personnel_record_reconciliation", datasetIds: ["personnel_records"] }],
      image: syntheticFixture("avery-quinn"),
    });
    const before = spy.matchCalls;
    await expect(
      blocked.service.search({
        actor: operator,
        purposeCode: "personnel_record_reconciliation",
        legalBasis: "consent",
        datasetId: "personnel_records",
        edition: "mil",
        subjectCid: CID,
        image: syntheticFixture("avery-quinn"),
      }),
    ).rejects.toMatchObject({ code: "BIOMETRIC_PAYLOAD_REFUSED", matchRan: false });
    expect(spy.matchCalls).toBe(before);
  });

  it("refuses a surveillance purpose and an unshipped MIL purpose", async () => {
    const { service, admin } = await desk(true);
    await expect(
      service.createPurpose(admin, {
        code: "covert_watchlist",
        title: "Covert watchlist",
        description: "Follow people the organization has not enrolled.",
        edition: "mil",
        legalBases: ["consent"],
        datasetIds: ["personnel_roster"],
        allowedRoles: ["operator"],
        active: true,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      service.createPurpose(admin, {
        code: "unit_roster_probe",
        title: "Unit roster probe",
        description: "A personnel workflow this release does not ship.",
        edition: "mil",
        legalBases: ["consent"],
        datasetIds: ["personnel_roster"],
        allowedRoles: ["operator"],
        active: true,
      }),
    ).rejects.toMatchObject({ code: "MIL_NOT_IMPLEMENTED" });
  });
});
