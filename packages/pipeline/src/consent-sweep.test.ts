// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { MemoryBiometricStore, MockMatcher, syntheticFixture } from "@eidetic/matcher";
import { createMemoryRuntime } from "./runtime.js";
import { DEMO_ACTORS, seedReferenceData } from "./seed.js";

const AVERY = "cid://infinitum/fixture-avery-quinn";
const JORDAN = "cid://infinitum/fixture-jordan-blake";

/** A matcher whose purge fails for chosen templates, as a locked or unreadable template file would. */
class StuckPurgeMatcher extends MockMatcher {
  readonly stuck = new Set<string>();
  override async purge(templateRef: string): Promise<void> {
    if (this.stuck.has(templateRef)) throw new Error("EBUSY: template file is locked");
    return super.purge(templateRef);
  }
}

async function desk() {
  let clock = new Date("2026-11-07T12:00:00.000Z");
  const matcher = new StuckPurgeMatcher(new MemoryBiometricStore());
  const runtime = createMemoryRuntime({ now: () => clock, matcher });
  await seedReferenceData(runtime.repos, { demoMode: true });
  const admin = await runtime.repos.actors.get(DEMO_ACTORS[0].id);
  const operator = await runtime.repos.actors.get(DEMO_ACTORS[1].id);
  if (!admin || !operator) throw new Error("demo actors missing");
  const enroll = (cid: string, fixture: string, expiresAt?: string) =>
    runtime.service.enroll({
      actor: admin,
      cid,
      displayName: fixture,
      image: syntheticFixture(fixture),
      legalBasis: "consent",
      purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"], expiresAt }],
    });
  return { ...runtime, matcher, admin, operator, enroll, advanceTo: (iso: string) => void (clock = new Date(iso)) };
}

describe("lapsed consent sweep", () => {
  it("purges only templates whose every grant has lapsed, audits each, and is idempotent", async () => {
    const { service, repos, admin, enroll, advanceTo } = await desk();
    await enroll(AVERY, "avery-quinn", "2026-11-08T00:00:00.000Z");
    await enroll(JORDAN, "jordan-blake");

    const early = await service.sweepLapsedConsent(admin);
    expect(early.purged).toEqual([]);

    advanceTo("2026-11-09T00:00:00.000Z");
    const swept = await service.sweepLapsedConsent(admin);
    expect(swept.purged.map((item) => item.cid)).toEqual([AVERY]);
    expect(await repos.templates.activeForCid(AVERY)).toBeNull();
    expect(await repos.templates.activeForCid(JORDAN)).not.toBeNull();

    const last = (await service.listAudit()).at(-1)!;
    expect(last).toMatchObject({ action: "consent_lapsed", seq: swept.purged[0].seq });
    expect(last.attestation).toMatchObject({ subjectCid: AVERY, sealedStorePurged: true, matchRan: false });
    expect((await service.verifyAudit()).ok).toBe(true);

    expect((await service.sweepLapsedConsent(admin)).purged).toEqual([]);
    // The record and consent history stay, so the person can come back with fresh consent.
    const [avery] = (await service.listSubjects()).filter((subject) => subject.cid === AVERY);
    expect(avery).toMatchObject({ status: "active", template: { present: false } });
    const renewed = await enroll(AVERY, "avery-quinn", "2027-11-09T00:00:00.000Z");
    expect(renewed.templateStored).toBe(true);
    expect(await repos.templates.activeForCid(AVERY)).not.toBeNull();
  });

  it("purges the other lapsed subjects when one purge fails, then reports the failure", async () => {
    const { service, repos, matcher, admin, enroll, advanceTo } = await desk();
    await enroll(AVERY, "avery-quinn", "2026-11-08T00:00:00.000Z");
    await enroll(JORDAN, "jordan-blake", "2026-11-08T00:00:00.000Z");
    advanceTo("2026-11-09T00:00:00.000Z");
    // The subject the sweep reaches first is the one whose template cannot be purged.
    const order = (await repos.subjects.list()).map((subject) => subject.cid).filter((cid) => cid === AVERY || cid === JORDAN);
    const [first, second] = order;
    matcher.stuck.add((await repos.templates.activeForCid(first))!.storeKey);

    await expect(service.sweepLapsedConsent(admin)).rejects.toThrow("EBUSY");
    expect(await repos.templates.activeForCid(second)).toBeNull();
    expect(await repos.templates.activeForCid(first)).not.toBeNull();
    const last = (await service.listAudit()).at(-1)!;
    expect(last).toMatchObject({ action: "consent_lapsed", attestation: { subjectCid: second } });

    // Once the file is free, the next run purges the one left behind.
    matcher.stuck.clear();
    expect((await service.sweepLapsedConsent(admin)).purged.map((item) => item.cid)).toEqual([first]);
    expect((await service.verifyAudit()).ok).toBe(true);
  });

  it("is admin only", async () => {
    const { service, operator } = await desk();
    await expect(service.sweepLapsedConsent(operator)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
