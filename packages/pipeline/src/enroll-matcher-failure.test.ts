// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { EideticError } from "@eidetic/contracts";
import { MemoryBiometricStore, MockMatcher, syntheticFixture, type MatcherAdapter } from "@eidetic/matcher";
import { createMemoryRuntime } from "./runtime.js";
import { DEMO_ACTORS, seedReferenceData } from "./seed.js";

describe("an enrollment that fails in the matcher", () => {
  it("answers 502 MATCHER_UNAVAILABLE for a sidecar outage, keeps a known refusal, and records nothing", async () => {
    const store = new MemoryBiometricStore();
    const real = new MockMatcher(store);
    let failWith: unknown = null;
    const matcher: MatcherAdapter = {
      model: real.model,
      assess: (image) => real.assess(image),
      enroll: (image) => (failWith ? Promise.reject(failWith) : real.enroll(image)),
      purge: (ref) => real.purge(ref),
      match: (request) => real.match(request),
    };
    const runtime = createMemoryRuntime({ matcher });
    await seedReferenceData(runtime.repos, { demoMode: true });
    const admin = (await runtime.repos.actors.get(DEMO_ACTORS[0].id))!;
    const enroll = () =>
      runtime.service.enroll({
        actor: admin,
        cid: "cid://infinitum/fixture-avery-quinn",
        displayName: "Avery Quinn",
        image: syntheticFixture("avery-quinn"),
        legalBasis: "consent",
        purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
      });
    const before = (await runtime.service.listAudit()).length;

    // The sidecar timed out: fetch rejects with a TimeoutError that names nothing useful for the desk.
    failWith = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    const outage = await enroll().catch((error: unknown) => error);
    expect(outage).toBeInstanceOf(EideticError);
    expect(outage).toMatchObject({ code: "MATCHER_UNAVAILABLE", httpStatus: 502, matchRan: false });
    expect((outage as Error).message).not.toContain("timeout");

    failWith = new EideticError("CAPTURE_REJECTED", "YuNet did not find a face.", 422, false);
    await expect(enroll()).rejects.toMatchObject({ code: "CAPTURE_REJECTED", httpStatus: 422 });

    expect(await runtime.repos.subjects.get("cid://infinitum/fixture-avery-quinn")).toBeNull();
    expect((await runtime.service.listAudit()).length).toBe(before);

    failWith = null;
    await expect(enroll()).resolves.toMatchObject({ status: "active", templateStored: true });
  });
});
