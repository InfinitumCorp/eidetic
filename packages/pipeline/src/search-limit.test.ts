// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { EideticError } from "@eidetic/contracts";
import { MemoryBiometricStore, MockMatcher, syntheticFixture, type MatcherAdapter } from "@eidetic/matcher";
import { createMemoryRuntime } from "./runtime.js";
import { DEMO_ACTORS, seedReferenceData } from "./seed.js";

async function desk(searchLimitPerHour: number | undefined) {
  let clock = new Date("2026-11-07T12:00:00.000Z");
  const runtime = createMemoryRuntime({ now: () => clock, searchLimitPerHour });
  await seedReferenceData(runtime.repos, { demoMode: true });
  const admin = await runtime.repos.actors.get(DEMO_ACTORS[0].id);
  const operator = await runtime.repos.actors.get(DEMO_ACTORS[1].id);
  if (!admin || !operator) throw new Error("demo actors missing");
  await runtime.service.enroll({
    actor: admin,
    cid: "cid://infinitum/fixture-avery-quinn",
    displayName: "Avery Quinn",
    image: syntheticFixture("avery-quinn"),
    legalBasis: "consent",
    purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
  });
  const search = (actor = operator, purposeCode = "record_reconciliation") =>
    runtime.service.search({
      actor,
      purposeCode,
      legalBasis: "consent",
      datasetId: "workforce_records",
      edition: "business",
      image: syntheticFixture("avery-quinn"),
    });
  return { ...runtime, admin, operator, search, advance: (ms: number) => void (clock = new Date(clock.getTime() + ms)) };
}

const searchesOf = async (service: Awaited<ReturnType<typeof desk>>["service"]) =>
  (await service.listAudit()).filter((entry) => entry.action === "search");

describe("per-actor search limit", () => {
  it("refuses past the limit, audits only the first refusal, and frees up after an hour", async () => {
    const { service, search, advance } = await desk(3);
    await search();
    await search();
    // A policy refusal still counts: it is a search the account asked for.
    await expect(search(undefined, "open_web_lookup")).rejects.toMatchObject({ code: "PURPOSE_UNKNOWN" });
    const before = (await searchesOf(service)).length;

    await expect(search()).rejects.toMatchObject({ code: "RATE_LIMITED", httpStatus: 429, matchRan: false });
    await expect(search()).rejects.toMatchObject({ code: "RATE_LIMITED" });
    await expect(search()).rejects.toMatchObject({ code: "RATE_LIMITED" });
    const audited = await searchesOf(service);
    expect(audited.length).toBe(before + 1);
    expect(audited.at(-1)!.attestation).toMatchObject({ outcome: "denied", code: "RATE_LIMITED", matchRan: false });
    expect((await service.verifyAudit()).ok).toBe(true);

    advance(61 * 60 * 1000);
    expect((await search()).matchRan).toBe(true);
  });

  it("says how long until the oldest counted search leaves the hour", async () => {
    const { search, advance } = await desk(3);
    await search();
    advance(10 * 60 * 1000);
    await search();
    advance(10 * 60 * 1000);
    await search();
    // Now 12:20; the 12:00 search is still in the window at exactly 13:00:00, and out of it a second later.
    await expect(search()).rejects.toMatchObject({ code: "RATE_LIMITED", retryAfterSeconds: 40 * 60 + 1 });
    advance(40 * 60 * 1000);
    await expect(search()).rejects.toMatchObject({ code: "RATE_LIMITED", retryAfterSeconds: 1 });
    advance(1000);
    expect((await search()).matchRan).toBe(true);
  });

  it("holds the limit when one account fires many searches at once", async () => {
    const { service, search } = await desk(3);
    const outcomes = await Promise.allSettled(Array.from({ length: 8 }, () => search()));
    const ran = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const refused = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    expect(ran).toHaveLength(3);
    expect(refused.map((outcome) => (outcome.reason as { code?: string }).code)).toEqual(Array(5).fill("RATE_LIMITED"));
    expect((await searchesOf(service)).filter((entry) => entry.attestation.outcome === "allowed")).toHaveLength(3);
    expect((await service.verifyAudit()).ok).toBe(true);
  });

  it("counts each actor separately", async () => {
    const { search, admin } = await desk(1);
    await search();
    await expect(search()).rejects.toMatchObject({ code: "RATE_LIMITED" });
    // The seeded admin is not on the purpose's role list, so it is refused by policy, not by the limit.
    await expect(search(admin)).rejects.not.toMatchObject({ code: "RATE_LIMITED" });
  });

  it("reports the allowance left, counting refusals, and frees up after an hour", async () => {
    const { service, search, operator, admin, advance } = await desk(3);
    expect(await service.searchAllowance(operator)).toEqual({ limit: 3, used: 0, remaining: 3, windowMinutes: 60 });
    await search();
    await expect(search(undefined, "open_web_lookup")).rejects.toMatchObject({ code: "PURPOSE_UNKNOWN" });
    expect(await service.searchAllowance(operator)).toMatchObject({ used: 2, remaining: 1 });
    expect(await service.searchAllowance(admin)).toMatchObject({ used: 0, remaining: 3 });
    await search();
    await expect(search()).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(await service.searchAllowance(operator)).toMatchObject({ remaining: 0 });
    advance(61 * 60 * 1000);
    expect(await service.searchAllowance(operator)).toMatchObject({ used: 0, remaining: 3 });
  });

  it("reports no limit when none is set", async () => {
    const { service, search, operator } = await desk(undefined);
    await search();
    expect(await service.searchAllowance(operator)).toEqual({ limit: null, used: 1, remaining: null, windowMinutes: 60 });
  });

  it("is off when the limit is unset or 0", async () => {
    for (const limit of [undefined, 0]) {
      const { search } = await desk(limit);
      for (let i = 0; i < 5; i += 1) expect((await search()).matchRan).toBe(true);
    }
  });
});

describe("a search that fails in the matcher", () => {
  it("is audited and counts towards the hour", async () => {
    const store = new MemoryBiometricStore();
    const real = new MockMatcher(store);
    let failWith: Error | null = null;
    const matcher: MatcherAdapter = {
      model: real.model,
      assess: (image) => real.assess(image),
      enroll: (image) => real.enroll(image),
      purge: (ref) => real.purge(ref),
      match: (request) => (failWith ? Promise.reject(failWith) : real.match(request)),
    };
    const runtime = createMemoryRuntime({ matcher, searchLimitPerHour: 2 });
    await seedReferenceData(runtime.repos, { demoMode: true });
    const admin = (await runtime.repos.actors.get(DEMO_ACTORS[0].id))!;
    const operator = (await runtime.repos.actors.get(DEMO_ACTORS[1].id))!;
    await runtime.service.enroll({
      actor: admin,
      cid: "cid://infinitum/fixture-avery-quinn",
      displayName: "Avery Quinn",
      image: syntheticFixture("avery-quinn"),
      legalBasis: "consent",
      purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
    });
    const search = () =>
      runtime.service.search({ actor: operator, purposeCode: "record_reconciliation", legalBasis: "consent", datasetId: "workforce_records", edition: "business", image: syntheticFixture("avery-quinn") });

    failWith = new Error("sidecar connection refused at 10.0.0.9");
    await expect(search()).rejects.toMatchObject({ code: "MATCHER_UNAVAILABLE", httpStatus: 502, matchRan: false });
    failWith = new EideticError("CAPTURE_REJECTED", "YuNet did not find a face.", 422, false);
    await expect(search()).rejects.toMatchObject({ code: "CAPTURE_REJECTED", httpStatus: 422 });
    failWith = null;
    await expect(search()).rejects.toMatchObject({ code: "RATE_LIMITED" });

    const denied = (await searchesOf(runtime.service)).filter((entry) => entry.attestation.outcome === "denied");
    expect(denied.map((entry) => entry.attestation.code)).toEqual(["MATCHER_UNAVAILABLE", "CAPTURE_REJECTED", "RATE_LIMITED"]);
    // The raw error (which may name an internal host) stays out of the audit log.
    expect(JSON.stringify(denied)).not.toContain("10.0.0.9");
    expect((await runtime.service.verifyAudit()).ok).toBe(true);
  });
});

describe("a search whose capture-quality check fails", () => {
  it("is audited as a matcher failure instead of an unrecorded 500", async () => {
    const store = new MemoryBiometricStore();
    const real = new MockMatcher(store);
    let failAssess: Error | null = null;
    const matcher: MatcherAdapter = {
      model: real.model,
      assess: (image) => (failAssess ? Promise.reject(failAssess) : real.assess(image)),
      enroll: (image) => real.enroll(image),
      purge: (ref) => real.purge(ref),
      match: (request) => real.match(request),
    };
    const runtime = createMemoryRuntime({ matcher });
    await seedReferenceData(runtime.repos, { demoMode: true });
    const admin = (await runtime.repos.actors.get(DEMO_ACTORS[0].id))!;
    const operator = (await runtime.repos.actors.get(DEMO_ACTORS[1].id))!;
    await runtime.service.enroll({
      actor: admin,
      cid: "cid://infinitum/fixture-avery-quinn",
      displayName: "Avery Quinn",
      image: syntheticFixture("avery-quinn"),
      legalBasis: "consent",
      purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
    });
    // The quality sidecar timed out (fetch rejects with a TimeoutError naming nothing useful).
    failAssess = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    await expect(
      runtime.service.search({ actor: operator, purposeCode: "record_reconciliation", legalBasis: "consent", datasetId: "workforce_records", edition: "business", image: syntheticFixture("avery-quinn") }),
    ).rejects.toMatchObject({ code: "MATCHER_UNAVAILABLE", httpStatus: 502, matchRan: false });
    const denied = (await searchesOf(runtime.service)).filter((entry) => entry.attestation.outcome === "denied");
    expect(denied.map((entry) => entry.attestation.code)).toEqual(["MATCHER_UNAVAILABLE"]);
    expect((await runtime.service.verifyAudit()).ok).toBe(true);
  });
});
