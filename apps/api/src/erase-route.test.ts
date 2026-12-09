// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { sha256Hex } from "@eidetic/contracts";
import { syntheticFixture } from "@eidetic/matcher";
import { createMemoryRuntime, seedReferenceData } from "@eidetic/pipeline";
import { createApp } from "./app.js";

const AVERY = "cid://infinitum/fixture-avery-quinn";
const path = `/v1/subjects/${encodeURIComponent(AVERY)}/erase`;

async function testApp() {
  const runtime = createMemoryRuntime({});
  await seedReferenceData(runtime.repos, { demoMode: true });
  const admin = await runtime.repos.actors.get("actor-admin");
  if (!admin) throw new Error("missing admin");
  await runtime.service.enroll({
    actor: admin,
    cid: AVERY,
    displayName: "Avery Quinn",
    image: syntheticFixture("avery-quinn"),
    legalBasis: "consent",
    recordAttributes: { employeeId: "E-1001" },
    purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
  });
  const app = createApp({
    service: runtime.service,
    repos: runtime.repos,
    authenticate: async (header) => {
      if (!header?.startsWith("Bearer ")) return null;
      return runtime.repos.actors.findByTokenHash(sha256Hex(header.slice("Bearer ".length).trim()));
    },
    demoMode: true,
    matcherMode: "mock",
    milEnabled: false,
    dbPing: async () => true,
    adapters: { policy: "local" },
  });
  return { app, runtime };
}

const post = (token?: string): RequestInit => ({
  method: "POST",
  headers: token ? { authorization: `Bearer ${token}` } : {},
});

describe("POST /v1/subjects/:cid/erase", () => {
  it("refuses anyone but an admin and leaves the record alone", async () => {
    const { app, runtime } = await testApp();
    expect((await app.request(path, post())).status).toBe(401);
    for (const token of ["dev-operator", "dev-reviewer", "dev-auditor"]) {
      expect((await app.request(path, post(token))).status, token).toBe(403);
    }
    const subject = await runtime.repos.subjects.get(AVERY);
    expect(subject?.displayName).toBe("Avery Quinn");
    expect((await runtime.service.listAudit()).some((entry) => entry.action === "erase")).toBe(false);
  });

  it("returns 404 for an unknown CID", async () => {
    const { app } = await testApp();
    const res = await app.request(`/v1/subjects/${encodeURIComponent("cid://infinitum/nobody")}/erase`, post("dev-admin"));
    expect(res.status).toBe(404);
  });

  it("erases the name, attributes and template for an admin, and the response carries no personal data", async () => {
    const { app, runtime } = await testApp();
    const res = await app.request(path, post("dev-admin"));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("Avery");
    expect(text).not.toContain("E-1001");
    const { subject } = JSON.parse(text) as { subject: { cid: string; status: string; template: { present: boolean } } };
    expect(subject).toMatchObject({ cid: AVERY, status: "withdrawn", template: { present: false } });
    const stored = await runtime.repos.subjects.get(AVERY);
    expect(stored?.recordAttributes).toEqual({});
    expect((await runtime.service.verifyAudit()).ok).toBe(true);
  });
});
