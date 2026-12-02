// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { syntheticFixture } from "@eidetic/matcher";
import { seedSyntheticQueue, SYNTHETIC_SUBJECTS } from "./demo.js";
import { createMemoryRuntime } from "./runtime.js";
import { DEMO_ACTORS, seedReferenceData } from "./seed.js";

describe("review queue", () => {
  it("lists newest first, filters by status, and matches each review's own summary", async () => {
    const runtime = createMemoryRuntime();
    await seedReferenceData(runtime.repos, { demoMode: true });
    const [admin, operator, reviewer] = await Promise.all(DEMO_ACTORS.slice(0, 3).map((actor) => runtime.repos.actors.get(actor.id)));
    if (!admin || !operator || !reviewer) throw new Error("demo actors missing");
    const { service } = runtime;

    const first = await seedSyntheticQueue(service, { admin, operator });
    const second = await service.search({
      actor: operator,
      purposeCode: "record_reconciliation",
      legalBasis: "consent",
      datasetId: "workforce_records",
      edition: "business",
      image: syntheticFixture("avery-quinn"),
    });
    await service.decide({ actor: reviewer, reviewId: first.reviewId, decision: "confirm", selectedCid: SYNTHETIC_SUBJECTS[0].cid, notes: "Agreement across evidence." });

    const all = await service.listReviews();
    expect(all.map((review) => review.reviewId)).toEqual([second.reviewId, first.reviewId]);
    expect((await service.listReviews("pending")).map((review) => review.reviewId)).toEqual([second.reviewId]);
    expect((await service.listReviews("decided")).map((review) => review.reviewId)).toEqual([first.reviewId]);

    for (const summary of all) {
      const { notes: _notes, selectedCid: _selected, candidates: _candidates, ...own } = await service.getReview(summary.reviewId);
      expect(summary).toEqual(own);
    }
    expect(all[1]).toMatchObject({ finalDecision: "confirm", subjectName: "Avery Quinn", searchedBy: { id: operator.id, displayName: operator.displayName } });
  });

  it("keeps the newest reviews under a limit and one searcher's own under searchedBy", async () => {
    const runtime = createMemoryRuntime();
    await seedReferenceData(runtime.repos, { demoMode: true });
    const [admin, operator] = await Promise.all(DEMO_ACTORS.slice(0, 2).map((actor) => runtime.repos.actors.get(actor.id)));
    if (!admin || !operator) throw new Error("demo actors missing");
    const { service } = runtime;
    const first = await seedSyntheticQueue(service, { admin, operator });
    const second = await service.search({
      actor: operator,
      purposeCode: "record_reconciliation",
      legalBasis: "consent",
      datasetId: "workforce_records",
      edition: "business",
      image: syntheticFixture("avery-quinn"),
    });

    expect((await service.listReviews(undefined, { limit: 1 })).map((review) => review.reviewId)).toEqual([second.reviewId]);
    expect((await service.listReviews("pending", { searchedBy: operator.id })).map((review) => review.reviewId)).toEqual([
      second.reviewId,
      first.reviewId,
    ]);
    expect(await service.listReviews("pending", { searchedBy: admin.id })).toEqual([]);
  });
});
