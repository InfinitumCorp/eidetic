// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { EideticError, type Actor } from "@eidetic/contracts";
import { seedSyntheticQueue, SYNTHETIC_SUBJECTS } from "./demo.js";
import { createMemoryRuntime } from "./runtime.js";
import { DEMO_ACTORS, seedReferenceData } from "./seed.js";

async function desk() {
  const runtime = createMemoryRuntime();
  await seedReferenceData(runtime.repos, {
    demoMode: true,
    actors: [{ id: "actor-reviewer-2", displayName: "Second Reviewer", role: "reviewer", token: "dev-reviewer-2" }],
  });
  const get = async (id: string): Promise<Actor> => {
    const actor = await runtime.repos.actors.get(id);
    if (!actor) throw new Error(`${id} missing`);
    return actor;
  };
  return {
    ...runtime,
    admin: await get(DEMO_ACTORS[0].id),
    operator: await get(DEMO_ACTORS[1].id),
    reviewer: await get(DEMO_ACTORS[2].id),
    second: await get("actor-reviewer-2"),
  };
}

describe("one human decision per review", () => {
  it("lets only one of two reviewers deciding at once win, and audits only the winner", async () => {
    const { service, repos, admin, operator, reviewer, second } = await desk();
    const { reviewId } = await seedSyntheticQueue(service, { admin, operator });
    const before = (await repos.audit.list()).length;

    const outcomes = await Promise.allSettled([
      service.decide({ actor: reviewer, reviewId, decision: "confirm", selectedCid: SYNTHETIC_SUBJECTS[0].cid, notes: "Gallery agreement is strong." }),
      service.decide({ actor: second, reviewId, decision: "reject", notes: "Evidence does not support a match." }),
    ]);

    const won = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const lost = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0].reason).toBeInstanceOf(EideticError);
    expect((lost[0].reason as EideticError).code).toBe("REVIEW_ALREADY_DECIDED");

    const after = await repos.audit.list();
    const decisions = after.slice(before).filter((entry) => entry.action === "review");
    expect(decisions).toHaveLength(1);
    const stored = await service.getReview(reviewId);
    expect(stored.finalDecision).toBe(decisions[0].attestation.decision);
    expect((await service.verifyAudit()).ok).toBe(true);
  });

  it("returns the receipt of the entry the call wrote, even when other entries land after it", async () => {
    const { service, repos, admin, operator, reviewer } = await desk();
    const { reviewId } = await seedSyntheticQueue(service, { admin, operator });
    const decided = await service.decide({ actor: reviewer, reviewId, decision: "inconclusive", notes: "Capture is too soft to call." });
    await service.exportAudit(admin);

    const entries = await repos.audit.list();
    const own = entries.find((entry) => entry.seq === decided.audit.seq);
    expect(own?.action).toBe("review");
    expect(own?.hash).toBe(decided.audit.hash);
    expect(entries.at(-1)?.action).toBe("audit_export");
  });
});

describe("review notes", () => {
  it("are shown as written to reviewers and redacted for the operator who ran the search", async () => {
    const { service, admin, operator, reviewer } = await desk();
    const { reviewId } = await seedSyntheticQueue(service, { admin, operator });
    await service.decide({ actor: reviewer, reviewId, decision: "reject", notes: "Called the badge office at avery@example.com, no match." });
    expect((await service.getReview(reviewId, "reviewer")).notes).toContain("avery@example.com");
    expect((await service.getReview(reviewId, "auditor")).notes).toContain("avery@example.com");
    const seen = (await service.getReview(reviewId, "operator")).notes;
    expect(seen).not.toContain("avery@example.com");
    expect(seen).toContain("[redacted-email]");
  });
});

describe("a machine identity with the reviewer role", () => {
  it("cannot record the human decision", async () => {
    const runtime = createMemoryRuntime();
    await seedReferenceData(runtime.repos, { demoMode: true });
    const admin = (await runtime.repos.actors.get("actor-admin"))!;
    const operator = (await runtime.repos.actors.get("actor-operator"))!;
    const seeded = await seedSyntheticQueue(runtime.service, { admin, operator });
    const machine = { id: "service-account-hr-sync", displayName: "service-account-hr-sync", role: "reviewer" as const, machine: true as const };
    await expect(
      runtime.service.decide({ actor: machine, reviewId: seeded.reviewId, decision: "confirm", selectedCid: SYNTHETIC_SUBJECTS[0].cid, notes: "Automated confirmation attempt." }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", httpStatus: 403 });
    expect((await runtime.service.getReview(seeded.reviewId)).status).toBe("pending");
  });
});
