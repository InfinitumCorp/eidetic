// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { UnconfiguredFairlearnBridge, evaluateFairness, evaluateFixtureFairness } from "./index.js";

describe("fairness hook", () => {
  it("computes demographic parity and equalized odds from supplied cohort labels", () => {
    const report = evaluateFairness({
      releaseId: "mvp-0",
      model: "mock-statistical@1",
      cases: [
        { id: "a1", group: "cohort-a", expectedCid: "cid://infinitum/one", predictedCid: "cid://infinitum/one", confidence: 0.9 },
        { id: "a2", group: "cohort-a", expectedCid: null, predictedCid: null, confidence: 0.1 },
        { id: "b1", group: "cohort-b", expectedCid: "cid://infinitum/one", predictedCid: null, confidence: 0.2 },
        { id: "b2", group: "cohort-b", expectedCid: null, predictedCid: "cid://infinitum/two", confidence: 0.4 },
      ],
    });
    expect(report.inferredFromBiometrics).toBe(false);
    expect(report.fairlearn).toBe("not_invoked");
    expect(report.metrics.demographic_parity_difference).toBe(0);
    expect(report.metrics.equalized_odds_difference).toBe(1);
    expect(report.passesLocalThreshold).toBe(false);
    expect(report.byGroup["cohort-a"].truePositiveRate).toBe(1);
    expect(report.byGroup["cohort-b"].falsePositiveRate).toBe(1);
  });

  it("does not pass a release when cohorts cannot be compared", () => {
    const perfect = (group: string, n: string) => [
      { id: `${n}p`, group, expectedCid: "cid://infinitum/one", predictedCid: "cid://infinitum/one", confidence: 0.9 },
      { id: `${n}n`, group, expectedCid: null, predictedCid: null, confidence: 0.1 },
    ];
    const one = evaluateFairness({ releaseId: "one-cohort", model: "m@1", cases: perfect("cohort-a", "a") });
    expect(one).toMatchObject({ passesLocalThreshold: false, metrics: { demographic_parity_difference: 0, equalized_odds_difference: 0 } });
    expect(one.note).toMatch(/^Too few cohorts to compare/);
    // Two cohorts, but only one has expected non-matches: the false-positive gap cannot be measured.
    const noNegatives = evaluateFairness({
      releaseId: "no-negatives",
      model: "m@1",
      cases: [...perfect("cohort-a", "a"), { id: "b", group: "cohort-b", expectedCid: "cid://infinitum/one", predictedCid: "cid://infinitum/one", confidence: 0.9 }],
    });
    expect(noNegatives.passesLocalThreshold).toBe(false);
    const two = evaluateFairness({ releaseId: "two-cohorts", model: "m@1", cases: [...perfect("cohort-a", "a"), ...perfect("cohort-b", "b")] });
    expect(two.passesLocalThreshold).toBe(true);
    expect(two.note).toMatch(/^Within the local stub threshold/);
  });

  it("scores fixture cohorts from metadata and refuses an unknown fixture", () => {
    const report = evaluateFixtureFairness({
      releaseId: "mvp-1",
      model: "mock-statistical@1",
      cases: [
        { id: "1", fixtureId: "avery-quinn", expectedCid: "cid://infinitum/fixture-avery-quinn", predictedCid: "cid://infinitum/fixture-avery-quinn", confidence: 0.97 },
        { id: "2", fixtureId: "jordan-blake", expectedCid: null, predictedCid: null, confidence: 0.18 },
      ],
    });
    expect(report.source).toBe("fixture-metadata");
    expect(report.inferredFromBiometrics).toBe(false);
    expect(report.byGroup["cohort-a"].count).toBe(1);
    expect(report.byGroup["cohort-b"].count).toBe(1);
    expect(() =>
      evaluateFixtureFairness({
        releaseId: "mvp-1",
        model: "mock-statistical@1",
        cases: [{ id: "x", fixtureId: "a-real-person", expectedCid: null, predictedCid: null, confidence: 0 }],
      }),
    ).toThrow(/never inferred/);
  });

  it("does not shell out to Fairlearn", async () => {
    await expect(new UnconfiguredFairlearnBridge().evaluate({} as never)).rejects.toThrow(/not invoked/);
  });
});

describe("fixture fairness reports", () => {
  const AVERY = "cid://infinitum/fixture-avery-quinn";
  const JORDAN = "cid://infinitum/fixture-jordan-blake";

  it("keep the failure warning when the release does not pass", () => {
    // cohort-a always matches, cohort-b never does: a wide true-positive gap.
    const report = evaluateFixtureFairness({
      releaseId: "fixture-fail",
      model: "mock@1",
      cases: [
        { id: "1", fixtureId: "avery-quinn", expectedCid: AVERY, predictedCid: AVERY, confidence: 0.9 },
        { id: "2", fixtureId: "avery-quinn", expectedCid: null, predictedCid: null, confidence: 0.1 },
        { id: "3", fixtureId: "jordan-blake", expectedCid: JORDAN, predictedCid: null, confidence: 0.2 },
        { id: "4", fixtureId: "jordan-blake", expectedCid: null, predictedCid: null, confidence: 0.1 },
      ],
    });
    expect(report.passesLocalThreshold).toBe(false);
    expect(report.source).toBe("fixture-metadata");
    expect(report.note).toMatch(/Do not treat this release as cleared/);
    expect(report.note).toMatch(/synthetic fixture metadata/);
  });

  it("keep the too-few-cohorts warning", () => {
    const report = evaluateFixtureFairness({
      releaseId: "fixture-one-cohort",
      model: "mock@1",
      cases: [{ id: "1", fixtureId: "avery-quinn", expectedCid: AVERY, predictedCid: AVERY, confidence: 0.9 }],
    });
    expect(report.passesLocalThreshold).toBe(false);
    expect(report.note).toMatch(/Too few cohorts/);
  });

  it("refuse a fixture id that only names an object property", () => {
    for (const fixtureId of ["constructor", "__proto__", "toString"]) {
      expect(() =>
        evaluateFixtureFairness({
          releaseId: "fixture-proto",
          model: "mock@1",
          cases: [{ id: "1", fixtureId, expectedCid: null, predictedCid: null, confidence: 0 }],
        }),
      ).toThrow(/has no cohort metadata/);
    }
  });
});

describe("repeated case ids", () => {
  const ONE = "cid://infinitum/one";
  const hit = (id: string, group: string) => ({ id, group, expectedCid: ONE, predictedCid: ONE, confidence: 0.9 });
  const quiet = (id: string, group: string) => ({ id, group, expectedCid: null, predictedCid: null, confidence: 0.1 });

  it("are refused, so copies of an easy case cannot dilute a failure into a pass", () => {
    const cases = [hit("a1", "cohort-a"), quiet("a2", "cohort-a"), hit("b1", "cohort-b"), quiet("b2", "cohort-b"),
      { id: "b-miss", group: "cohort-b", expectedCid: ONE, predictedCid: null, confidence: 0.2 }];
    expect(evaluateFairness({ releaseId: "honest", model: "m@1", cases }).passesLocalThreshold).toBe(false);
    const padded = [...cases, ...Array.from({ length: 20 }, () => hit("b1", "cohort-b"))];
    expect(() => evaluateFairness({ releaseId: "padded", model: "m@1", cases: padded })).toThrow(/needs its own id/);
  });

  it("are refused for fixture cases too, also across cohorts", () => {
    const item = { id: "1", fixtureId: "avery-quinn", expectedCid: null, predictedCid: null, confidence: 0 };
    expect(() =>
      evaluateFixtureFairness({ releaseId: "twice", model: "m@1", cases: [item, { ...item, fixtureId: "jordan-blake" }] }),
    ).toThrow(/needs its own id/);
  });
});
