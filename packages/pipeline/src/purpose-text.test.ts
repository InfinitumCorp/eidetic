// © Infinitum Corporation®. All rights reserved.
// A purpose's title and description are what people consent to and reviewers read, so they have to show as typed,
// and characters that leave no mark must not carry a refused use past the scope check.

import { describe, expect, it } from "vitest";
import { isOutOfScope, type PurposeDefinition } from "@eidetic/contracts";
import { createMemoryRuntime } from "./runtime.js";
import { seedReferenceData } from "./seed.js";

const purpose: PurposeDefinition = {
  code: "visitor_check",
  title: "Visitor check",
  description: "Match a consenting visitor to their record.",
  edition: "business",
  legalBases: ["consent"],
  datasetIds: ["workforce_records"],
  allowedRoles: ["operator"],
  active: true,
};

async function publisher() {
  const runtime = createMemoryRuntime();
  await seedReferenceData(runtime.repos, { demoMode: true });
  const admin = (await runtime.repos.actors.get("actor-admin"))!;
  return { runtime, publish: (change: Partial<PurposeDefinition>) => runtime.service.createPurpose(admin, { ...purpose, ...change }) };
}

describe("purpose text", () => {
  it.each([
    ["a blank title", { title: "   " }],
    ["a zero-width title", { title: "​​​" }],
    ["a reordering title", { title: "Visitor ‮check" }],
    ["a title on two lines", { title: "Visitor\ncheck" }],
    ["a blank description", { description: " \n \n \n \n " }],
    ["an isolate in the description", { description: "Match a ⁧visitor⁩ record." }],
    ["a control character in the description", { description: "Match a visitor\u0007 record." }],
  ])("refuses %s and publishes nothing", async (_label, change) => {
    const { runtime, publish } = await publisher();
    await expect(publish(change)).rejects.toMatchObject({ code: "VALIDATION", httpStatus: 422 });
    expect((await runtime.service.listPurposes()).some((listed) => listed.code === purpose.code)).toBe(false);
  });

  it("accepts a description with line breaks and the joiners some scripts need", async () => {
    const { publish } = await publisher();
    const change = { title: "می‌خواهم", description: "Match a visitor.\r\nDesk\tonly." };
    await expect(publish(change)).resolves.toMatchObject(change);
  });

  it.each(["‎", "͏", "️", "᠎", "⁢", "­", "⁠", "\u{e0020}"])(
    "sees a refused word split by an invisible character (%j)",
    async (mark) => {
      expect(isOutOfScope(`pol${mark}ice lookup`)).toBe(true);
      const { publish } = await publisher();
      await expect(publish({ description: `Match against pol${mark}ice files.` })).rejects.toMatchObject({ code: "FORBIDDEN" });
    },
  );

  it.each([
    "pol\u00edce",
    "poli\u0301ce",
    "pol\u0131ce",
    "w\u00e9apon",
    "b\u00f8rder",
    "st\u00e1\u0142k",
    "\u03c1\u03bf\u0301lice",
  ])("sees a refused word spelled with accents or stroked letters (%j)", async (word) => {
    expect(isOutOfScope(`${word} lookup`)).toBe(true);
    const { publish } = await publisher();
    await expect(publish({ title: `Visitor ${word} check` })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("still publishes accented text that names no refused use", async () => {
    const { publish } = await publisher();
    const change = { title: "Contr\u00f4le d'acc\u00e8s", description: "V\u00e9rifier un visiteur consentant \u00e0 l'entr\u00e9e." };
    await expect(publish(change)).resolves.toMatchObject(change);
  });
});
