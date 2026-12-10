// © Infinitum Corporation®. All rights reserved.
// Whatever a matcher returns, a search only ever names people in the consented gallery.

import { describe, expect, it } from "vitest";
import { MemoryBiometricStore, MockMatcher, syntheticFixture, type MatcherAdapter } from "@eidetic/matcher";
import { createMemoryRuntime } from "./runtime.js";
import { seedReferenceData } from "./seed.js";

const AVERY = "cid://infinitum/fixture-avery-quinn";
const OUTSIDER = "cid://infinitum/never-consented";

describe("search candidates", () => {
  it("keeps only consented gallery members, once each, ranked from 1", async () => {
    const mock = new MockMatcher(new MemoryBiometricStore());
    const faulty: MatcherAdapter = {
      model: mock.model,
      assess: (image) => mock.assess(image),
      enroll: (image) => mock.enroll(image),
      purge: (ref) => mock.purge(ref),
      async match(request) {
        const report = await mock.match(request);
        const real = report.candidates[0];
        return {
          ...report,
          candidates: [
            { ...real, cid: OUTSIDER, rank: 1, confidence: 0.99 },
            { ...real, rank: 2 },
            { ...real, rank: 3 },
          ],
        };
      },
    };
    const runtime = createMemoryRuntime({ matcher: faulty });
    await seedReferenceData(runtime.repos, { demoMode: true });
    const admin = (await runtime.repos.actors.get("actor-admin"))!;
    const operator = (await runtime.repos.actors.get("actor-operator"))!;
    await runtime.service.enroll({
      actor: admin,
      cid: AVERY,
      displayName: "Avery Quinn",
      image: syntheticFixture("avery-quinn"),
      legalBasis: "consent",
      purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
    });
    const result = await runtime.service.search({
      actor: operator,
      purposeCode: "record_reconciliation",
      legalBasis: "consent",
      datasetId: "workforce_records",
      edition: "business",
      image: syntheticFixture("avery-quinn"),
    });
    expect(result.candidates.map((candidate) => [candidate.cid, candidate.rank])).toEqual([[AVERY, 1]]);
    expect((await runtime.repos.candidates.listForSearch(result.searchId)).map((candidate) => candidate.cid)).toEqual([AVERY]);
    const entry = (await runtime.service.listAudit()).at(-1)!;
    expect(entry).toMatchObject({ action: "search", attestation: { candidateCount: 1 } });
    expect(JSON.stringify(await runtime.service.listAudit())).not.toContain(OUTSIDER);
  });
});

describe("candidate scores", () => {
  it("drops a candidate whose confidence is not a number from 0 to 1, without hiding a valid entry for the same person", async () => {
    const JORDAN = "cid://infinitum/fixture-jordan-blake";
    const mock = new MockMatcher(new MemoryBiometricStore());
    const faulty: MatcherAdapter = {
      model: mock.model,
      assess: (image) => mock.assess(image),
      enroll: (image) => mock.enroll(image),
      purge: (ref) => mock.purge(ref),
      async match(request) {
        const report = await mock.match(request);
        const real = report.candidates[0];
        return {
          ...report,
          candidates: [
            { ...real, cid: AVERY, rank: 1, confidence: Number.NaN },
            { ...real, cid: JORDAN, rank: 2, confidence: 7 },
            { ...real, cid: AVERY, rank: 3, confidence: "0.9" as unknown as number },
            { ...real, cid: JORDAN, rank: 4, confidence: 0.4 },
          ],
        };
      },
    };
    const runtime = createMemoryRuntime({ matcher: faulty });
    await seedReferenceData(runtime.repos, { demoMode: true });
    const admin = (await runtime.repos.actors.get("actor-admin"))!;
    const operator = (await runtime.repos.actors.get("actor-operator"))!;
    for (const [cid, fixture] of [[AVERY, "avery-quinn"], [JORDAN, "jordan-blake"]] as const) {
      await runtime.service.enroll({
        actor: admin,
        cid,
        displayName: fixture,
        image: syntheticFixture(fixture),
        legalBasis: "consent",
        purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
      });
    }
    const result = await runtime.service.search({
      actor: operator,
      purposeCode: "record_reconciliation",
      legalBasis: "consent",
      datasetId: "workforce_records",
      edition: "business",
      image: syntheticFixture("avery-quinn"),
    });
    expect(result.candidates.map((candidate) => [candidate.cid, candidate.rank, candidate.confidence])).toEqual([[JORDAN, 1, 0.4]]);
    expect((await runtime.repos.candidates.listForSearch(result.searchId)).map((candidate) => candidate.confidence)).toEqual([0.4]);
    expect((await runtime.service.listAudit()).at(-1)).toMatchObject({ action: "search", attestation: { candidateCount: 1, topConfidence: 0.4 } });
  });
});

describe("the gallery a search hands to the matcher", () => {
  it("is in CID order whatever order people enrolled in, so a tie in confidence ranks the same on every store", async () => {
    // The matchers sort by confidence with a stable sort, so on a tie the gallery order decides who is rank 1.
    // PostgreSQL returns the gallery in CID order; the memory store returned it in enrollment order.
    const mock = new MockMatcher(new MemoryBiometricStore());
    const seen: string[][] = [];
    const recording: MatcherAdapter = {
      model: mock.model,
      assess: (image) => mock.assess(image),
      enroll: (image) => mock.enroll(image),
      purge: (ref) => mock.purge(ref),
      async match(request) {
        seen.push(request.gallery.map((member) => member.cid));
        return mock.match(request);
      },
    };
    const runtime = createMemoryRuntime({ matcher: recording });
    await seedReferenceData(runtime.repos, { demoMode: true });
    const admin = (await runtime.repos.actors.get("actor-admin"))!;
    const operator = (await runtime.repos.actors.get("actor-operator"))!;
    for (const [cid, fixture] of [
      ["cid://infinitum/zeta", "jordan-blake"],
      ["cid://infinitum/alpha", "avery-quinn"],
      ["cid://infinitum/mid", "casey-morgan"],
    ] as const) {
      await runtime.service.enroll({
        actor: admin,
        cid,
        displayName: fixture,
        image: syntheticFixture(fixture),
        legalBasis: "consent",
        purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
      });
    }
    await runtime.service.search({
      actor: operator,
      purposeCode: "record_reconciliation",
      legalBasis: "consent",
      datasetId: "workforce_records",
      edition: "business",
      image: syntheticFixture("avery-quinn"),
    });
    expect(seen).toEqual([["cid://infinitum/alpha", "cid://infinitum/mid", "cid://infinitum/zeta"]]);
  });
});
