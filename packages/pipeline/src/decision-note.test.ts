// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { seedSyntheticQueue, SYNTHETIC_SUBJECTS } from "./demo.js";
import { createMemoryRuntime } from "./runtime.js";
import { DEMO_ACTORS, seedReferenceData } from "./seed.js";

async function desk() {
  const runtime = createMemoryRuntime();
  await seedReferenceData(runtime.repos, { demoMode: true });
  const [admin, operator, reviewer] = await Promise.all(DEMO_ACTORS.slice(0, 3).map((actor) => runtime.repos.actors.get(actor.id)));
  if (!admin || !operator || !reviewer) throw new Error("demo actors missing");
  const { reviewId } = await seedSyntheticQueue(runtime.service, { admin, operator });
  const decide = (notes: string) =>
    runtime.service.decide({ actor: reviewer, reviewId, decision: "confirm", selectedCid: SYNTHETIC_SUBJECTS[0].cid, notes });
  return { runtime, reviewId, decide };
}

describe("decision note text", () => {
  // The note is the reviewer's reason for naming a person; auditors read it back from the desk and the audit log.
  it.each([
    ["only zero-width characters", "​".repeat(12), "A decision needs a note between 8 and 2000 characters."],
    ["a short word padded with zero-width characters", `ok${"​".repeat(10)}`, "A decision needs a note between 8 and 2000 characters."],
    ["only fillers and variation selectors", "ㅤ️".repeat(8), "A decision needs a note between 8 and 2000 characters."],
    ["only combining marks", "́".repeat(12), "A decision note must be readable text."],
    ["a bidi override", "Do not confirm ‮this match", "A decision note must be readable text."],
    ["a bidi isolate", "Badge photo ⁧agrees⁩ here.", "A decision note must be readable text."],
    ["a control character", "Badge photo agrees.\u001b[8m", "A decision note must be readable text."],
  ])("refuses %s and leaves the review open", async (_name, notes, message) => {
    const { runtime, reviewId, decide } = await desk();
    const before = (await runtime.service.listAudit()).length;
    await expect(decide(notes)).rejects.toMatchObject({ code: "DECISION_INVALID", httpStatus: 422, message });
    expect((await runtime.service.getReview(reviewId)).status).toBe("pending");
    expect(await runtime.service.listAudit()).toHaveLength(before);
  });

  it.each([
    ["line breaks and tabs", "Badge photo agrees.\r\n\tRecord number too."],
    ["joiners and direction marks", "می‌شود ‏— checked against the badge."],
    ["vowel marks", "हिन्दी नोट"],
  ])("accepts a note with %s as written", async (_name, notes) => {
    const { runtime, reviewId, decide } = await desk();
    await decide(notes);
    expect((await runtime.service.getReview(reviewId)).notes).toBe(notes.trim());
  });
});
