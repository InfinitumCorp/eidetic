// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { sha256Hex } from "@eidetic/contracts";
import { createMemoryRuntime, seedReferenceData } from "@eidetic/pipeline";
import { createApp } from "./app.js";

async function testApp() {
  const runtime = createMemoryRuntime({});
  await seedReferenceData(runtime.repos, { demoMode: true });
  return createApp({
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
}

const as = (token: string, init: RequestInit = {}): RequestInit => ({
  ...init,
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) },
});

const fixtureEvaluation = {
  releaseId: "release-2026-12",
  cases: [{ id: "c1", fixtureId: "avery-quinn", expectedCid: "cid:subject-0001", predictedCid: "cid:subject-0001", confidence: 0.9 }],
};

describe("admin routes: consent sweep, fixture bias, seams, sites", () => {
  it("lets only an admin purge templates for lapsed consent", async () => {
    const app = await testApp();
    for (const token of ["dev-operator", "dev-reviewer", "dev-auditor"]) {
      const res = await app.request("/v1/consents/sweep", as(token, { method: "POST" }));
      expect(res.status, token).toBe(403);
    }
    expect((await app.request("/v1/consents/sweep", { method: "POST" })).status).toBe(401);
    const ok = await app.request("/v1/consents/sweep", as("dev-admin", { method: "POST" }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toHaveProperty("purged");
  });

  it("lets only an admin record a fixture bias evaluation, and refuses a malformed one", async () => {
    const app = await testApp();
    const post = (token: string, body: unknown) =>
      app.request("/v1/bias/fixture-evaluations", as(token, { method: "POST", body: JSON.stringify(body) }));
    for (const token of ["dev-operator", "dev-reviewer", "dev-auditor"]) {
      expect((await post(token, fixtureEvaluation)).status, token).toBe(403);
    }
    expect((await post("dev-admin", { releaseId: "Bad Id", cases: [] })).status).toBe(422);
    expect((await post("dev-admin", { releaseId: "release-2026-12", cases: [] })).status).toBe(422);
    const ok = await post("dev-admin", fixtureEvaluation);
    expect(ok.status).toBe(201);
  });

  it("lists seams for a signed-in caller only", async () => {
    const app = await testApp();
    expect((await app.request("/v1/seams")).status).toBe(401);
    const res = await app.request("/v1/seams", as("dev-operator"));
    expect(res.status).toBe(200);
    expect(Array.isArray((await res.json()).seams)).toBe(true);
  });

  it("describes a known site, and refuses person tracking and unknown assets", async () => {
    const app = await testApp();
    expect((await app.request("/v1/sites/hq-washington")).status).toBe(401);
    const known = await app.request("/v1/sites/hq-washington", as("dev-operator"));
    expect(known.status).toBe(200);
    expect((await known.json()).assetId).toBe("hq-washington");
    const unknown = await app.request("/v1/sites/no-such-site", as("dev-operator"));
    expect(unknown.status).toBe(501);
    const tracking = await app.request("/v1/sites/track-person-drone", as("dev-operator"));
    expect([403, 501]).toContain(tracking.status);
    // Names an empty object inherits are not catalog entries.
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      const inherited = await app.request(`/v1/sites/${name}`, as("dev-operator"));
      expect(inherited.status).toBe(501);
    }
  });
});
