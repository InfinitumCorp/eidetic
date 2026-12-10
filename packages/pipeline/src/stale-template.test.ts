// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { MemoryBiometricStore, MockMatcher, syntheticFixture, type MatcherAdapter } from "@eidetic/matcher";
import { createMemoryRuntime } from "./runtime.js";
import { DEMO_ACTORS, seedReferenceData } from "./seed.js";

const AVERY = "cid://infinitum/fixture-avery-quinn";
const PURPOSE = "record_reconciliation";

/** A desk whose biometric store the test can reach, to simulate a purge whose commit failed. */
async function desk(matcherFor: (store: MemoryBiometricStore) => MatcherAdapter = (store) => new MockMatcher(store)) {
  const store = new MemoryBiometricStore();
  const runtime = createMemoryRuntime({ matcher: matcherFor(store), now: () => new Date("2026-11-07T12:00:00.000Z") });
  await seedReferenceData(runtime.repos, { demoMode: true });
  const admin = await runtime.repos.actors.get(DEMO_ACTORS[0].id);
  const operator = await runtime.repos.actors.get(DEMO_ACTORS[1].id);
  if (!admin || !operator) throw new Error("demo actors missing");
  const enroll = (purposeCode = PURPOSE) =>
    runtime.service.enroll({
      actor: admin,
      cid: AVERY,
      displayName: "Avery Quinn",
      image: syntheticFixture("avery-quinn"),
      legalBasis: "consent",
      purposes: [{ purposeCode, datasetIds: ["workforce_records"] }],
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
  return { ...runtime, store, admin, enroll, search };
}

describe("live template pointer with no stored template", () => {
  it("re-enrollment captures a new template and retires the stale pointer", async () => {
    const { repos, store, enroll, search } = await desk();
    await enroll();
    const before = await repos.templates.activeForCid(AVERY);
    if (!before) throw new Error("no template after enrollment");
    // A withdrawal purged the blob and then failed to commit: the pointer stays live, the template is gone.
    await store.delete(before.storeKey);

    await enroll();
    const after = await repos.templates.activeForCid(AVERY);
    expect(after?.storeKey).toBeDefined();
    expect(after?.storeKey).not.toBe(before.storeKey);
    expect(await store.has(after!.storeKey)).toBe(true);
    // Exactly one live pointer remains, so the person is matchable again.
    expect(await repos.templates.activeForCids([AVERY])).toHaveLength(1);
    expect((await search()).candidates.map((candidate) => candidate.cid)).toContain(AVERY);
  });

  it("re-enrolling a withdrawn subject that still has a live template purges that template", async () => {
    const { repos, store, enroll } = await desk();
    await enroll();
    const before = await repos.templates.activeForCid(AVERY);
    if (!before) throw new Error("no template after enrollment");
    // A withdrawn subject whose template pointer was left live (the state withdraw() also guards against).
    const subject = await repos.subjects.get(AVERY);
    await repos.subjects.update({ ...subject!, status: "withdrawn", withdrawnAt: "2026-11-07T11:00:00.000Z" });

    await enroll();
    const after = await repos.templates.activeForCids([AVERY]);
    expect(after).toHaveLength(1);
    expect(after[0]?.storeKey).not.toBe(before.storeKey);
    // The old template does not stay behind in the store with nothing left to purge it.
    expect(await store.has(before.storeKey)).toBe(false);
    expect(await store.has(after[0]!.storeKey)).toBe(true);
  });

  it("re-enrollment with the template still stored keeps the same template", async () => {
    const { repos, enroll } = await desk();
    await enroll();
    const before = await repos.templates.activeForCid(AVERY);
    await enroll();
    expect((await repos.templates.activeForCid(AVERY))?.storeKey).toBe(before?.storeKey);
  });

  it("consent renewal is refused when the stored template is gone", async () => {
    const { service, repos, store, admin, enroll } = await desk();
    await enroll();
    const pointer = await repos.templates.activeForCid(AVERY);
    await store.delete(pointer!.storeKey);
    await expect(service.renewConsent(admin, AVERY, PURPOSE, "2027-12-01T00:00:00.000Z")).rejects.toMatchObject({ code: "TEMPLATE_MISSING" });
  });

  it("an adapter that cannot tell, or a store check that throws, keeps the old behaviour", async () => {
    for (const holds of [undefined, async () => null, async () => Promise.reject(new Error("store down"))]) {
      const { repos, store, enroll } = await desk((inner) => {
        const matcher = new MockMatcher(inner);
        if (holds) (matcher as { holds?: unknown }).holds = holds;
        else (matcher as { holds?: unknown }).holds = undefined;
        return matcher;
      });
      await enroll();
      const before = await repos.templates.activeForCid(AVERY);
      await store.delete(before!.storeKey);
      await enroll();
      expect((await repos.templates.activeForCid(AVERY))?.storeKey).toBe(before?.storeKey);
    }
  });
});
