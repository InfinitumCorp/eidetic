// © Infinitum Corporation®. All rights reserved.
// One enrollment stores one grant per purpose, and two API instances enrolling the same new person at once leave
// one subject, one template and a Fides record that matches the ledger.

import { describe, expect, it, vi } from "vitest";
import { LocalTrillianCheckpointPort } from "@eidetic/audit";
import type { ConsentReceiptCredential, FidesConsentPort } from "@eidetic/consent";
import { LocalPatternRedactor } from "@eidetic/contracts";
import { MemoryBiometricStore, MockMatcher, syntheticFixture } from "@eidetic/matcher";
import { LocalPolicyDecider } from "@eidetic/policy";
import { MemoryDatabase } from "./memory.js";
import type { Repositories } from "./repositories.js";
import { createIdFactory } from "./runtime.js";
import { seedReferenceData } from "./seed.js";
import { EideticService } from "./service.js";

const NEW_CID = "cid://infinitum/fixture-new-person";

async function setup() {
  const db = new MemoryDatabase();
  const matcher = new MockMatcher(new MemoryBiometricStore());
  const sent: ConsentReceiptCredential["credentialSubject"][] = [];
  const fides: FidesConsentPort = {
    system: "fides",
    async pushPreference(receipt) {
      sent.push(receipt.credentialSubject);
      return { status: "queued", authoritative: "local" };
    },
  };
  const instance = (transaction?: <T>(fn: (repos: Repositories) => Promise<T>) => Promise<T>) =>
    new EideticService({
      repos: db.repos,
      transaction: transaction ?? ((fn) => db.transaction(fn)),
      matcher,
      policy: new LocalPolicyDecider(),
      redactor: new LocalPatternRedactor(),
      fides,
      trillian: new LocalTrillianCheckpointPort(),
      milEnabled: false,
      now: () => new Date("2026-11-07T12:00:00.000Z"),
      ids: createIdFactory(),
    });
  await seedReferenceData(db.repos, { demoMode: true });
  const admin = (await db.repos.actors.get("actor-admin"))!;
  return { db, matcher, sent, instance, admin };
}

describe("enrollment input", () => {
  it("refuses a purpose listed twice, before anything is stored or sent to Fides", async () => {
    const { db, sent, instance, admin } = await setup();
    const service = instance();
    const before = (await service.listAudit()).length;
    await expect(
      service.enroll({
        actor: admin,
        cid: NEW_CID,
        displayName: "New Person",
        image: syntheticFixture("avery-quinn"),
        legalBasis: "consent",
        purposes: [
          { purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] },
          { purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] },
        ],
      }),
    ).rejects.toMatchObject({ code: "VALIDATION", httpStatus: 422 });
    expect(await db.repos.subjects.get(NEW_CID)).toBeNull();
    expect(sent).toEqual([]);
    expect((await service.listAudit()).length).toBe(before);
  });

  it("stores a dataset listed twice once, so enrolling again with the same consent adds no grant", async () => {
    const { db, instance, admin } = await setup();
    const service = instance();
    const enroll = (datasetIds: string[]) =>
      service.enroll({
        actor: admin,
        cid: NEW_CID,
        displayName: "New Person",
        image: syntheticFixture("avery-quinn"),
        legalBasis: "consent",
        purposes: [{ purposeCode: "record_reconciliation", datasetIds }],
      });
    await enroll(["workforce_records", "workforce_records"]);
    const grants = await db.repos.consents.listForSubject(NEW_CID);
    expect(grants.map((grant) => grant.datasetIds)).toEqual([["workforce_records"]]);
    const again = await enroll(["workforce_records"]);
    expect(again.receipts).toEqual([]);
    expect(await db.repos.consents.listForSubject(NEW_CID)).toHaveLength(1);
  });
});

describe("two instances enrolling the same new person", () => {
  it("the second refuses with a 409, purges its own template, and Fides keeps the grant that stands", async () => {
    const { db, matcher, sent, instance, admin } = await setup();
    const purge = vi.spyOn(matcher, "purge");
    const winner = instance();
    // The loser's transaction runs after the winner committed, but (as two Postgres transactions that both began
    // before either insert) its lock sees no row: only the insert can tell it that the person is already there.
    const loser = instance(async (fn) => {
      await winner.enroll({
        actor: admin,
        cid: NEW_CID,
        displayName: "New Person",
        image: syntheticFixture("avery-quinn"),
        legalBasis: "consent",
        purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
      });
      return db.transaction((tx) => fn({ ...tx, subjects: { ...tx.subjects, lock: async () => null } }));
    });
    await expect(
      loser.enroll({
        actor: admin,
        cid: NEW_CID,
        displayName: "New Person",
        image: syntheticFixture("avery-quinn"),
        legalBasis: "consent",
        purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
      }),
    ).rejects.toMatchObject({ code: "CONSENT_WITHDRAWN", httpStatus: 409 });

    expect((await db.repos.subjects.list()).filter((subject) => subject.cid === NEW_CID)).toHaveLength(1);
    const pointer = await db.repos.templates.activeForCid(NEW_CID);
    expect(pointer).not.toBeNull();
    // The loser purged its own template, never the winner's.
    expect(purge).toHaveBeenCalledTimes(1);
    expect(purge.mock.calls[0]?.[0]).not.toBe(pointer?.storeKey);
    expect(await db.repos.consents.listForSubject(NEW_CID)).toHaveLength(1);
    // Fides last hears the grant the ledger holds, not a withdrawal of it.
    expect(sent.at(-1)).toMatchObject({ purposeCode: "record_reconciliation", status: "granted" });
    expect(sent.some((receipt) => receipt.status === "withdrawn")).toBe(false);
    expect((await winner.verifyAudit()).ok).toBe(true);
  });
});

describe("display name", () => {
  const enroll = async (displayName: string) => {
    const context = await setup();
    const result = context.instance().enroll({
      actor: context.admin,
      cid: NEW_CID,
      displayName,
      image: syntheticFixture("avery-quinn"),
      legalBasis: "consent",
      purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
    });
    return { ...context, result };
  };

  it.each([
    ["only zero-width characters", "​​⁠"],
    ["only invisible fillers and marks", "ㅤ ‍́"],
    ["a right-to-left override", "Avery ‮nniuQ"],
    ["a bidi isolate", "Avery ⁧Quinn⁩"],
    ["a DEL character", "Avery\u007fQuinn"],
    ["a C1 control", "Avery\u0085Quinn"],
    ["a line separator", "Avery Quinn"],
  ])("refuses a name with %s, and stores nothing", async (_label, displayName) => {
    const { db, sent, result } = await enroll(displayName);
    await expect(result).rejects.toMatchObject({ code: "VALIDATION", httpStatus: 422 });
    expect(await db.repos.subjects.get(NEW_CID)).toBeNull();
    expect(sent).toEqual([]);
  });

  it.each([
    ["Persian with a zero-width non-joiner", "می‌رزا"],
    ["Hebrew with a right-to-left mark", "דנה‏ Levi"],
    ["a decomposed accent", "Renée"],
    ["Chinese", "王芳"],
  ])("keeps a name in %s as written", async (_label, displayName) => {
    const { db, result } = await enroll(displayName);
    await expect(result).resolves.toMatchObject({ displayName });
    expect((await db.repos.subjects.get(NEW_CID))?.displayName).toBe(displayName);
  });
});
