// © Infinitum Corporation®. All rights reserved.
// A bias evaluation stored again under the same release id replaces the report, so each audit entry carries the
// digest of the report it recorded: the log shows which report was current when.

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
});
