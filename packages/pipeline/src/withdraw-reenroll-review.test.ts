// © Infinitum Corporation®. All rights reserved.
// A review opened before a person withdrew cannot name them after they enroll again: that match was made against the
// template and consent they withdrew. A renewal is not a withdrawal, so a review keeps working across one.

import { describe, expect, it } from "vitest";
import { syntheticFixture } from "@eidetic/matcher";
import { createMemoryRuntime } from "./runtime.js";
import { DEMO_ACTORS, seedReferenceData } from "./seed.js";

const AVERY = "cid://infinitum/fixture-avery-quinn";
const PURPOSE = "record_reconciliation";

async function desk() {
  let clock = new Date("2026-11-07T12:00:00.000Z");
  const runtime = createMemoryRuntime({ now: () => clock });
  await seedReferenceData(runtime.repos, { demoMode: true });
  const [admin, operator, reviewer] = await Promise.all([0, 1, 2].map((i) => runtime.repos.actors.get(DEMO_ACTORS[i].id)));
  if (!admin || !operator || !reviewer) throw new Error("demo actors missing");
  const enroll = (expiresAt?: string) =>
    runtime.service.enroll({
      actor: admin,
      cid: AVERY,
      displayName: "Avery Quinn",
      image: syntheticFixture("avery-quinn"),
      legalBasis: "consent",
      purposes: [{ purposeCode: PURPOSE, datasetIds: ["workforce_records"], expiresAt }],
    });
  const search = () =>
    runtime.service.search({
      actor: operator,
      purposeCode: PURPOSE,
      legalBasis: "consent",
      datasetId: "workforce_records",
      edition: "business",
      image: syntheticFixture("avery-quinn"),
    });
  const confirm = (reviewId: string) =>
    runtime.service.decide({ actor: reviewer, reviewId, decision: "confirm", selectedCid: AVERY, notes: "Gallery agreement is strong." });
  const tick = (iso: string) => void (clock = new Date(iso));
  return { ...runtime, admin, enroll, search, confirm, tick };
}

describe("a review across a withdrawal", () => {
  it("cannot confirm the person after they withdrew and enrolled again", async () => {
    const { service, admin, enroll, search, confirm, tick } = await desk();
    await enroll();
    const found = await search();
    expect(found.candidates.map((c) => c.cid)).toContain(AVERY);

    tick("2026-11-08T12:00:00.000Z");
    await service.withdraw(admin, AVERY);
    tick("2026-11-09T12:00:00.000Z");
    await enroll();

    const review = await service.getReview(found.reviewId);
    expect(review.candidates.find((c) => c.cid === AVERY)?.consentStatus).toBe("withdrawn");
    await expect(confirm(found.reviewId)).rejects.toMatchObject({ code: "CONSENT_WITHDRAWN" });
    expect((await service.getReview(found.reviewId)).status).toBe("pending");

    // A search after the new enrollment is confirmable as usual.
    tick("2026-11-10T12:00:00.000Z");
    const again = await search();
    expect(await confirm(again.reviewId)).toMatchObject({ finalDecision: "confirm", selectedCid: AVERY });
    expect((await service.verifyAudit()).ok).toBe(true);
  });

  it("cannot confirm after the purpose was withdrawn and granted again", async () => {
    const { service, admin, enroll, search, confirm, tick } = await desk();
    await enroll();
    const found = await search();
    tick("2026-11-08T12:00:00.000Z");
    await service.withdrawPurpose(admin, AVERY, PURPOSE);
    tick("2026-11-09T12:00:00.000Z");
    await enroll();
    await expect(confirm(found.reviewId)).rejects.toMatchObject({ code: "CONSENT_WITHDRAWN" });
  });

  it("still confirms after a renewal outlived the consent the search ran under", async () => {
    const { service, admin, enroll, search, confirm, tick } = await desk();
    await enroll("2026-12-01T00:00:00.000Z");
    const found = await search();
    tick("2026-11-20T00:00:00.000Z");
    await service.renewConsent(admin, AVERY, PURPOSE, "2027-12-01T00:00:00.000Z");
    tick("2026-12-05T00:00:00.000Z");
    expect((await service.getReview(found.reviewId)).candidates.find((c) => c.cid === AVERY)?.consentStatus).toBe("granted");
    await expect(confirm(found.reviewId)).resolves.toMatchObject({ finalDecision: "confirm", selectedCid: AVERY });
  });

  it("keeps review notes withheld after an erased person's CID is enrolled again", async () => {
    const { service, admin, repos, enroll, search, tick } = await desk();
    const reviewer = (await repos.actors.get(DEMO_ACTORS[2].id))!;
    await enroll();
    const found = await search();
    await service.decide({ actor: reviewer, reviewId: found.reviewId, decision: "reject", notes: "Not Avery Quinn: different ear shape." });
    tick("2026-11-08T12:00:00.000Z");
    await service.eraseSubject(admin, AVERY);
    expect((await service.getReview(found.reviewId, "admin")).notes).toBe("[redacted]");
    tick("2026-11-09T12:00:00.000Z");
    await enroll();
    expect((await service.getReview(found.reviewId, "admin")).notes).toBe("[redacted]");
    expect((await repos.reviews.get(found.reviewId))?.notes).toBe("[redacted]");
    expect((await service.verifyAudit()).ok).toBe(true);
  });
});
