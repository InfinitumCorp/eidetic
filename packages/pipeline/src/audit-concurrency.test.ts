// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { syntheticFixture } from "@eidetic/matcher";
import { createMemoryRuntime } from "./runtime.js";
import { DEMO_ACTORS, seedReferenceData } from "./seed.js";

describe("audit log under concurrent writers", () => {
  it("keeps one gapless, verifiable chain when many searches are recorded at once", async () => {
    const runtime = createMemoryRuntime();
    await seedReferenceData(runtime.repos, { demoMode: true });
    const [admin, operator] = await Promise.all(DEMO_ACTORS.slice(0, 2).map((actor) => runtime.repos.actors.get(actor.id)));
    if (!admin || !operator) throw new Error("demo actors missing");
    await runtime.service.enroll({
      actor: admin,
      cid: "cid://infinitum/fixture-avery-quinn",
      displayName: "Avery Quinn",
      image: syntheticFixture("avery-quinn"),
      legalBasis: "consent",
      purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
    });
    const before = (await runtime.service.listAudit()).length;

    const outcomes = await Promise.allSettled(
      Array.from({ length: 25 }, () =>
        runtime.service.search({
          actor: operator,
          purposeCode: "record_reconciliation",
          legalBasis: "consent",
          datasetId: "workforce_records",
          edition: "business",
          image: syntheticFixture("avery-quinn"),
        }),
      ),
    );
    expect(outcomes.every((outcome) => outcome.status === "fulfilled")).toBe(true);

    const entries = await runtime.service.listAudit();
    expect(entries.length).toBeGreaterThanOrEqual(before + 25);
    // Sequence numbers are contiguous from 1 and every entry links to the hash of the one before it.
    entries.forEach((entry, index) => {
      expect(entry.seq).toBe(index + 1);
      if (index > 0) expect(entry.prevHash).toBe(entries[index - 1].hash);
    });
    expect((await runtime.service.verifyAudit()).ok).toBe(true);
  });
});
