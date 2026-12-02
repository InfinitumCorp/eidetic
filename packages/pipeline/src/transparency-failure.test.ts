// © Infinitum Corporation®. All rights reserved.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConsentReceiptCredential, FidesConsentPort } from "@eidetic/consent";
import { LocalPatternRedactor } from "@eidetic/contracts";
import { MemoryBiometricStore, MockMatcher, syntheticFixture } from "@eidetic/matcher";
import { LocalPolicyDecider } from "@eidetic/policy";
import { MemoryDatabase } from "./memory.js";
import { createIdFactory } from "./runtime.js";
import { seedReferenceData } from "./seed.js";
import { EideticService } from "./service.js";

const AVERY = "cid://infinitum/fixture-avery-quinn";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a transparency log that is down", () => {
  it("does not undo an enrollment that already committed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const db = new MemoryDatabase();
    const matcher = new MockMatcher(new MemoryBiometricStore());
    const pushed: ConsentReceiptCredential["credentialSubject"][] = [];
    const fides: FidesConsentPort = {
      system: "fides",
      async pushPreference(receipt) {
        pushed.push(receipt.credentialSubject);
        return { status: "queued", authoritative: "local" };
      },
    };
    const service = new EideticService({
      repos: db.repos,
      transaction: (fn) => db.transaction(fn),
      matcher,
      policy: new LocalPolicyDecider(),
      redactor: new LocalPatternRedactor(),
      fides,
      trillian: {
        submit: () => Promise.reject(new Error("transparency log unreachable")),
      },
      milEnabled: false,
      now: () => new Date("2026-12-01T00:00:00.000Z"),
      ids: createIdFactory(),
    });
    await seedReferenceData(db.repos, { demoMode: true });
    const admin = (await db.repos.actors.get("actor-admin"))!;
    const operator = (await db.repos.actors.get("actor-operator"))!;

    const enrolled = await service.enroll({
      actor: admin,
      cid: AVERY,
      displayName: "Avery Quinn",
      image: syntheticFixture("avery-quinn"),
      legalBasis: "consent",
      purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
    });
    expect(enrolled.templateStored).toBe(true);

    // The template the database points at is still there, so the person is still matchable.
    const found = await service.search({
      actor: operator,
      purposeCode: "record_reconciliation",
      legalBasis: "consent",
      datasetId: "workforce_records",
      edition: "business",
      image: syntheticFixture("avery-quinn"),
    });
    expect(found.candidates.map((candidate) => candidate.cid)).toContain(AVERY);
    // Fides was never told the grant was withdrawn.
    expect(pushed.map((subject) => subject.status)).toEqual(["granted"]);
    expect((await service.verifyAudit()).ok).toBe(true);
  });
});
