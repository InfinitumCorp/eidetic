// © Infinitum Corporation®. All rights reserved.
// Publishing under an existing code replaces the purpose, so each audit entry carries the digest of the definition it
// published: a change to who may search what is visible in the log.

import { describe, expect, it } from "vitest";
import { canonicalJson, sha256Hex, type PurposeDefinition } from "@eidetic/contracts";
import { createMemoryRuntime } from "./runtime.js";
import { seedReferenceData } from "./seed.js";

describe("purpose audit", () => {
  it("records the digest of each published definition", async () => {
    const runtime = createMemoryRuntime();
    await seedReferenceData(runtime.repos, { demoMode: true });
    const admin = (await runtime.repos.actors.get("actor-admin"))!;
    const narrow: PurposeDefinition = {
      code: "visitor_check",
      title: "Visitor check",
      description: "Match a consenting visitor to their record.",
      edition: "business",
      legalBases: ["consent"],
      datasetIds: ["workforce_records"],
      allowedRoles: ["operator"],
      active: true,
    };
    const wide: PurposeDefinition = { ...narrow, allowedRoles: ["operator", "reviewer"] };
    await runtime.service.createPurpose(admin, narrow);
    await runtime.service.createPurpose(admin, wide);
    await runtime.service.createPurpose(admin, wide);

    const entries = (await runtime.service.listAudit()).filter((entry) => entry.action === "purpose_upsert");
    const hashes = entries.map((entry) => entry.attestation.definitionHash);
    expect(hashes).toEqual([sha256Hex(canonicalJson(narrow)), sha256Hex(canonicalJson(wide)), sha256Hex(canonicalJson(wide))]);
    expect(hashes[0]).not.toBe(hashes[1]);
    // The listed purpose hashes to the latest entry, so an auditor can tie the log to what is in force.
    const listed = (await runtime.service.listPurposes()).find((purpose) => purpose.code === "visitor_check");
    expect(sha256Hex(canonicalJson(listed))).toBe(hashes[2]);
    expect((await runtime.service.verifyAudit()).ok).toBe(true);
  });
});
