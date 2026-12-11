// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { syntheticFixture } from "@eidetic/matcher";
import { createMemoryRuntime } from "./runtime.js";
import { DEMO_ACTORS, seedReferenceData } from "./seed.js";

// The purpose code, dataset id and subject CID of a refused search went into the append-only audit log as typed, so
// a name or birth date typed into one of them was kept forever: erasure cannot take an audit entry out.
describe("search identifiers", () => {
  it("refuses a purpose, dataset or CID that is not a code or a CID, and records nothing", async () => {
    const runtime = createMemoryRuntime({ now: () => new Date("2026-11-07T12:00:00.000Z") });
    await seedReferenceData(runtime.repos, { demoMode: true });
    const operator = await runtime.repos.actors.get(DEMO_ACTORS[1].id);
    if (!operator) throw new Error("demo operator missing");
    const search = (fields: { purposeCode?: string; datasetId?: string; subjectCid?: string }) =>
      runtime.service.search({
        actor: operator,
        purposeCode: "record_reconciliation",
        legalBasis: "consent",
        datasetId: "workforce_records",
        edition: "business",
        image: syntheticFixture("avery-quinn"),
        ...fields,
      });
    const before = (await runtime.service.listAudit()).length;

    for (const fields of [
      { purposeCode: "Jane Doe 1980-02-03" },
      { purposeCode: "Record_Reconciliation" },
      { datasetId: "Jane Doe, 12 High St" },
      { subjectCid: "Jane Doe 1980-02-03" },
    ]) {
      await expect(search(fields)).rejects.toMatchObject({ code: "VALIDATION", httpStatus: 422, matchRan: false });
    }
    const after = await runtime.service.listAudit();
    expect(after.length).toBe(before);
    expect(JSON.stringify(after)).not.toMatch(/Jane Doe/);

    // A well-formed unknown purpose is still a refusal that is audited, and a blank one is still PURPOSE_REQUIRED.
    await expect(search({ purposeCode: "open_web_lookup" })).rejects.toMatchObject({ code: "PURPOSE_UNKNOWN" });
    await expect(search({ purposeCode: "  " })).rejects.toMatchObject({ code: "PURPOSE_REQUIRED" });
    expect((await runtime.service.listAudit()).length).toBe(before + 2);
  });
});
