// © Infinitum Corporation®. All rights reserved.
// The InsightFace sidecar can only name people it was given in the consented gallery.

import { describe, expect, it } from "vitest";
import { InsightFaceSidecar, MemoryBiometricStore, syntheticFixture } from "./index.js";

describe("InsightFace sidecar match", () => {
  it("drops candidates outside the gallery, duplicates and scores outside [0, 1]", async () => {
    const store = new MemoryBiometricStore();
    let call = 0;
    const sidecar = new InsightFaceSidecar({
      endpoint: "http://sidecar.invalid/match",
      store,
      ids: () => `t${(call += 1)}`,
      fetchImpl: async (_url, init) => {
        // Biometric requests never follow a redirect away from the configured sidecar.
        expect(init?.redirect).toBe("error");
        const body = JSON.parse(String(init?.body)) as { op: string };
        const payload =
          body.op === "enroll"
            ? { quality: 0.9 }
            : {
                scores: [
                  { cid: "cid://infinitum/not-consented", confidence: 0.99 },
                  { cid: "cid://infinitum/consented", confidence: 0.8 },
                  { cid: "cid://infinitum/consented", confidence: 0.7 },
                  { cid: "cid://infinitum/also-consented", confidence: Number.NaN },
                  { cid: "cid://infinitum/also-consented", confidence: 1.5 },
                ],
              };
        return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    const one = await sidecar.enroll(syntheticFixture("avery-quinn"));
    const two = await sidecar.enroll(syntheticFixture("jordan-blake"));
    const report = await sidecar.match({
      probe: syntheticFixture("avery-quinn"),
      gallery: [
        { cid: "cid://infinitum/consented", templateRef: one.templateRef, recordAttributes: {} },
        { cid: "cid://infinitum/also-consented", templateRef: two.templateRef, recordAttributes: {} },
      ],
      topK: 3,
    });
    expect(report.candidates.map((candidate) => [candidate.cid, candidate.confidence, candidate.rank])).toEqual([
      ["cid://infinitum/consented", 0.8, 1],
    ]);
  });
});
