// © Infinitum Corporation®. All rights reserved.
// The in-memory store lists purposes and subjects in the order PostgreSQL does (apps/api/src/pg/stores.ts), so the
// admin desk lists the tests see are the ones production shows.

import { describe, expect, it } from "vitest";
import type { ConsentGrant, PurposeDefinition, SubjectRecord } from "@eidetic/contracts";
import { MemoryDatabase } from "./memory.js";

const purpose = (code: string): PurposeDefinition => ({
  code,
  title: code,
  description: code,
  edition: "civilian",
  legalBases: ["consent"],
  datasetIds: ["ds"],
  allowedRoles: ["admin"],
  active: true,
});

const subject = (cid: string, enrolledAt: string): SubjectRecord => ({
  cid,
  displayName: cid,
  status: "active",
  recordAttributes: {},
  enrolledAt,
  withdrawnAt: null,
});

describe("memory store list order", () => {
  it("lists purposes by code, byte order (ORDER BY code COLLATE \"C\")", async () => {
    const db = new MemoryDatabase();
    for (const code of ["zeta", "Beta", "alpha"]) await db.repos.purposes.upsert(purpose(code));
    expect((await db.repos.purposes.list()).map((item) => item.code)).toEqual(["Beta", "alpha", "zeta"]);
  });

  it("lists subjects oldest enrolment first, then by CID (ORDER BY enrolled_at, cid)", async () => {
    const db = new MemoryDatabase();
    await db.repos.subjects.insert(subject("cid-b", "2026-12-02T00:00:00.000Z"));
    await db.repos.subjects.insert(subject("cid-c", "2026-12-01T00:00:00.000Z"));
    await db.repos.subjects.insert(subject("cid-a", "2026-12-02T00:00:00.000Z"));
    expect((await db.repos.subjects.list()).map((item) => item.cid)).toEqual(["cid-c", "cid-a", "cid-b"]);
  });

  it("lists eligible subjects by CID, byte order (ORDER BY s.cid COLLATE \"C\"), not consent order", async () => {
    const db = new MemoryDatabase();
    const grant = (cid: string, id: string): ConsentGrant => ({
      id,
      cid,
      purposeCode: "alpha",
      datasetIds: ["ds"],
      legalBasis: "consent",
      status: "granted",
      grantedAt: "2026-12-01T00:00:00.000Z",
      withdrawnAt: null,
      expiresAt: null,
      receiptHash: "h",
    });
    for (const cid of ["cid://infinitum/ab-c", "cid://infinitum/a-bd", "cid://infinitum/abb"]) {
      await db.repos.subjects.insert(subject(cid, "2026-12-01T00:00:00.000Z"));
    }
    await db.repos.consents.insert(grant("cid://infinitum/ab-c", "g1"));
    await db.repos.consents.insert(grant("cid://infinitum/abb", "g2"));
    await db.repos.consents.insert(grant("cid://infinitum/a-bd", "g3"));
    await db.repos.consents.insert(grant("cid://infinitum/abb", "g4"));
    const eligible = await db.repos.consents.listEligible("alpha", "ds", "consent", "2026-12-02T00:00:00.000Z");
    expect(eligible.map((item) => item.cid)).toEqual(["cid://infinitum/a-bd", "cid://infinitum/ab-c", "cid://infinitum/abb"]);
  });

  it("lists a subject's grants oldest first, then by purpose code in byte order", async () => {
    const db = new MemoryDatabase();
    const at = "2026-12-01T00:00:00.000Z";
    const base = { cid: "cid://infinitum/one", datasetIds: ["ds"], legalBasis: "consent" as const, status: "granted" as const, withdrawnAt: null, expiresAt: null, receiptHash: "h" };
    await db.repos.subjects.insert(subject(base.cid, at));
    await db.repos.consents.insert({ ...base, id: "g1", purposeCode: "ab", grantedAt: at });
    await db.repos.consents.insert({ ...base, id: "g2", purposeCode: "a_c", grantedAt: at });
    await db.repos.consents.insert({ ...base, id: "g3", purposeCode: "zz", grantedAt: "2026-11-30T00:00:00.000Z" });
    expect((await db.repos.consents.listForSubject(base.cid)).map((item) => item.purposeCode)).toEqual(["zz", "a_c", "ab"]);
  });
});
