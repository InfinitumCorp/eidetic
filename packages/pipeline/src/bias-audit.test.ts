// © Infinitum Corporation®. All rights reserved.
// A bias evaluation stored again under the same release id replaces the report, so each audit entry carries the
// digest of the report it recorded (and of a different one it replaced): the log shows which report was current when.

import { describe, expect, it } from "vitest";
import { canonicalJson, sha256Hex } from "@eidetic/contracts";
import { createMemoryRuntime } from "./runtime.js";
import { seedReferenceData } from "./seed.js";

describe("bias evaluation audit", () => {
  it("records the digest of each stored report", async () => {
    const runtime = createMemoryRuntime();
    await seedReferenceData(runtime.repos, { demoMode: true });
    const admin = (await runtime.repos.actors.get("actor-admin"))!;
    const one = "cid://infinitum/one";
    const first = await runtime.service.runBias(admin, "rel-1", [
      { id: "a1", group: "cohort-a", expectedCid: one, predictedCid: one, confidence: 0.9 },
      { id: "b1", group: "cohort-b", expectedCid: one, predictedCid: one, confidence: 0.9 },
    ]);
    const second = await runtime.service.runBias(admin, "rel-1", [
      { id: "a1", group: "cohort-a", expectedCid: one, predictedCid: one, confidence: 0.9 },
      { id: "b1", group: "cohort-b", expectedCid: one, predictedCid: null, confidence: 0.2 },
    ]);
    const entries = (await runtime.service.listAudit()).filter((entry) => entry.action === "bias_evaluation");
    expect(entries.map((entry) => entry.attestation.reportHash)).toEqual([
      sha256Hex(canonicalJson(first)),
      sha256Hex(canonicalJson(second)),
    ]);
    expect(entries[0].attestation.reportHash).not.toBe(entries[1].attestation.reportHash);
    expect((await runtime.service.verifyAudit()).ok).toBe(true);
  });

  it("says when a different report was replaced, and whether it had passed", async () => {
    const runtime = createMemoryRuntime();
    await seedReferenceData(runtime.repos, { demoMode: true });
    const admin = (await runtime.repos.actors.get("actor-admin"))!;
    const one = "cid://infinitum/one";
    const cases = (predicted: string | null) =>
      ["a", "b"].flatMap((group) => [
        { id: `${group}1`, group, expectedCid: one, predictedCid: group === "b" ? predicted : one, confidence: 0.9 },
        { id: `${group}2`, group, expectedCid: null, predictedCid: null, confidence: 0.1 },
      ]);
    const failing = await runtime.service.runBias(admin, "rel-1", cases(null));
    const passing = await runtime.service.runBias(admin, "rel-1", cases(one));
    await runtime.service.runBias(admin, "rel-1", cases(one));
    await runtime.service.runBias(admin, "rel-1", cases(null));
    expect([failing.passesLocalThreshold, passing.passesLocalThreshold]).toEqual([false, true]);

    const entries = (await runtime.service.listAudit())
      .filter((entry) => entry.action === "bias_evaluation")
      .sort((a, b) => a.seq - b.seq);
    expect(entries.map((entry) => entry.attestation.replacedReportHash)).toEqual([
      undefined,
      sha256Hex(canonicalJson(failing)),
      undefined, // the same report again replaces nothing
      sha256Hex(canonicalJson(passing)),
    ]);
    expect(entries[1].attestation.message).toContain("It replaced a report that did not pass the local threshold.");
    expect(entries[3].attestation.message).toContain("It replaced a report that passed the local threshold.");
    expect(entries[2].attestation.message).not.toContain("replaced");
    expect((await runtime.service.verifyAudit()).ok).toBe(true);
  });
});
