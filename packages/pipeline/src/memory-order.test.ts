// © Infinitum Corporation®. All rights reserved.
// The in-memory store lists purposes and subjects in the order PostgreSQL does (apps/api/src/pg/stores.ts), so the
// admin desk lists the tests see are the ones production shows.

import { describe, expect, it } from "vitest";
import type { PurposeDefinition, SubjectRecord } from "@eidetic/contracts";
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
});
