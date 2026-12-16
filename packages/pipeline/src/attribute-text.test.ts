// © Infinitum Corporation®. All rights reserved.

import { syntheticFixture } from "@eidetic/matcher";
import { describe, expect, it } from "vitest";
import { createMemoryRuntime } from "./runtime.js";
import { DEMO_ACTORS, seedReferenceData } from "./seed.js";

async function desk() {
  const runtime = createMemoryRuntime();
  await seedReferenceData(runtime.repos, { demoMode: true });
  const admin = await runtime.repos.actors.get(DEMO_ACTORS[0].id);
  if (!admin) throw new Error("demo admin missing");
  const enroll = (site: string) =>
    runtime.service.enroll({
      actor: admin,
      cid: "cid://infinitum/attribute-check",
      displayName: "Attribute Check",
      image: syntheticFixture("avery-quinn"),
      purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
      legalBasis: "consent",
      recordAttributes: { site },
    });
  return { runtime, enroll };
}

describe("record attribute text", () => {
  // Reviewers read these values as evidence before they confirm who someone is.
  it.each([
    ["only spaces", "   "],
    ["only zero-width characters", "\u200b\u200b"],
    ["only combining marks", "\u0301"],
    ["a bidi override", "Building \u202eA 21"],
    ["a bidi isolate", "Building \u2067A"],
    ["a control character", "Washington\u001b[8m"],
    ["a tab", "Washington\tHQ"],
    ["a line separator", "Washington\u2028HQ"],
  ])("refuses a value with %s and stores nothing", async (_name, site) => {
    const { runtime, enroll } = await desk();
    const before = (await runtime.service.listAudit()).length;
    await expect(enroll(site)).rejects.toMatchObject({
      code: "SENSITIVE_ATTRIBUTE",
      httpStatus: 422,
      message: 'Attribute "site" has an unsupported value.',
    });
    expect(await runtime.repos.subjects.get("cid://infinitum/attribute-check")).toBeFalsy();
    expect(await runtime.service.listAudit()).toHaveLength(before);
  });

  it.each([
    ["joiners and direction marks", "می\u200cشود \u200f12"],
    ["accents and vowel marks", "Zürich हिन्दी"],
  ])("keeps a value with %s as written", async (_name, site) => {
    const { runtime, enroll } = await desk();
    await enroll(site);
    expect((await runtime.repos.subjects.get("cid://infinitum/attribute-check"))?.recordAttributes).toEqual({ site });
  });
});
