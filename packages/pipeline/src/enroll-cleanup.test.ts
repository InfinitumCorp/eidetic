// © Infinitum Corporation®. All rights reserved.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConsentReceiptCredential, FidesConsentPort } from "@eidetic/consent";
import { EideticError, LocalPatternRedactor } from "@eidetic/contracts";
import { MemoryBiometricStore, MockMatcher, syntheticFixture } from "@eidetic/matcher";
import { LocalPolicyDecider } from "@eidetic/policy";
import { MemoryDatabase } from "./memory.js";
import { createIdFactory, createMemoryRuntime } from "./runtime.js";
import { seedReferenceData } from "./seed.js";
import { EideticService } from "./service.js";

const AVERY = "cid://infinitum/fixture-avery-quinn";

afterEach(() => {
  vi.restoreAllMocks();
});

/** A service whose next transaction fails in the given way, with a store whose purge can be made to fail. */
async function desk(fail: "after-commit" | "before-commit", purgeFails = false) {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const db = new MemoryDatabase();
  const store = new MemoryBiometricStore();
  if (purgeFails) store.delete = () => Promise.reject(Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }));
  const matcher = new MockMatcher(store);
  const told: ConsentReceiptCredential["credentialSubject"][] = [];
  const fides: FidesConsentPort = {
    system: "fides",
    async pushPreference(receipt) {
      told.push(receipt.credentialSubject);
      return { status: "queued", authoritative: "local" };
    },
  };
  let failNext = false;
  const service = new EideticService({
    repos: db.repos,
    transaction: async (fn) => {
      if (!failNext) return db.transaction(fn);
      failNext = false;
      if (fail === "before-commit") throw new Error("Connection terminated unexpectedly");
      // The commit happened, but its reply was lost.
      await db.transaction(fn);
      throw new Error("Connection terminated unexpectedly");
    },
    matcher,
    policy: new LocalPolicyDecider(),
    redactor: new LocalPatternRedactor(),
    fides,
    trillian: { submit: async () => ({ status: "not_configured" as const }) },
    milEnabled: false,
    now: () => new Date("2026-12-01T00:00:00.000Z"),
    ids: createIdFactory(),
  });
  await seedReferenceData(db.repos, { demoMode: true });
  const admin = (await db.repos.actors.get("actor-admin"))!;
  const enroll = () => {
    failNext = true;
    return service.enroll({
      actor: admin,
      cid: AVERY,
      displayName: "Avery Quinn",
      image: syntheticFixture("avery-quinn"),
      legalBasis: "consent",
      purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
    });
  };
  return { db, store, told, enroll };
}

describe("enrollment cleanup after a failed transaction", () => {
  it("keeps the template and the grants when the commit went through but its reply was lost", async () => {
    const { db, store, told, enroll } = await desk("after-commit");
    await expect(enroll()).rejects.toThrow(/Connection terminated/);
    const pointer = await db.repos.templates.activeForCid(AVERY);
    expect(pointer).not.toBeNull();
    // The file the database points at is still there.
    await expect(store.get(pointer!.storeKey)).resolves.toBeInstanceOf(Uint8Array);
    // Fides heard the grant and nothing that contradicts the ledger.
    expect(told.map((subject) => subject.status)).toEqual(["granted"]);
  });

  it("purges the template and withdraws the grants at Fides when nothing was stored", async () => {
    const { db, told, enroll } = await desk("before-commit");
    await expect(enroll()).rejects.toThrow(/Connection terminated/);
    expect(await db.repos.templates.activeForCid(AVERY)).toBeNull();
    expect(told.map((subject) => subject.status)).toEqual(["granted", "withdrawn"]);
  });

  it("still tells Fides, and keeps the original error, when the purge itself fails", async () => {
    const { told, enroll } = await desk("before-commit", true);
    await expect(enroll()).rejects.toThrow(/Connection terminated/);
    expect(told.map((subject) => subject.status)).toEqual(["granted", "withdrawn"]);
  });
});

describe("enrollment when the matcher fails", () => {
  const enroll = async (failure: Error) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const runtime = createMemoryRuntime();
    await seedReferenceData(runtime.repos, { demoMode: true });
    const admin = (await runtime.repos.actors.get("actor-admin"))!;
    vi.spyOn(MockMatcher.prototype, "enroll").mockRejectedValue(failure);
    const result = runtime.service.enroll({
      actor: admin,
      cid: AVERY,
      displayName: "Avery Quinn",
      legalBasis: "consent",
      purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
      image: syntheticFixture("avery-quinn"),
    });
    return { runtime, result };
  };

  it("answers an unreachable or timed-out sidecar with a 502 refusal, not an unexplained error", async () => {
    const { runtime, result } = await enroll(new TypeError("fetch failed"));
    await expect(result).rejects.toMatchObject({ code: "MATCHER_UNAVAILABLE", httpStatus: 502, matchRan: false });
    expect(await runtime.repos.subjects.get(AVERY)).toBeNull();
  });

  it("keeps the matcher's own refusal as it is", async () => {
    const refusal = new EideticError("CAPTURE_REJECTED", "OpenCV could not decode the capture.", 422, false);
    const { result } = await enroll(refusal);
    await expect(result).rejects.toBe(refusal);
  });
});
