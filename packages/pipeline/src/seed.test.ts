// © Infinitum Corporation®. All rights reserved.
// Startup seeding adds the default purposes once. What an admin later does to them is kept across restarts.

import { describe, expect, it } from "vitest";
import { createMemoryRuntime } from "./runtime.js";
import { DEFAULT_PURPOSES, seedReferenceData } from "./seed.js";

describe("reference data seeding", () => {
  it("keeps a default purpose an admin retired and narrowed when the API starts again", async () => {
    const runtime = createMemoryRuntime();
    await seedReferenceData(runtime.repos, { demoMode: true });
    const admin = (await runtime.repos.actors.get("actor-admin"))!;
    const original = DEFAULT_PURPOSES.find((purpose) => purpose.code === "record_reconciliation")!;
    await runtime.service.createPurpose(admin, { ...original, legalBases: ["consent"], active: false });
    const audited = (await runtime.service.listAudit()).length;

    // A restart runs the seed again.
    await seedReferenceData(runtime.repos, { demoMode: true });

    const after = (await runtime.service.listPurposes()).find((purpose) => purpose.code === original.code);
    expect(after).toMatchObject({ active: false, legalBases: ["consent"] });
    expect((await runtime.service.listAudit()).length).toBe(audited);
  });

  it("adds a default purpose that is missing", async () => {
    const runtime = createMemoryRuntime();
    await seedReferenceData(runtime.repos, { demoMode: true });
    expect((await runtime.service.listPurposes()).map((purpose) => purpose.code).sort()).toEqual(
      DEFAULT_PURPOSES.map((purpose) => purpose.code).sort(),
    );
  });
});
