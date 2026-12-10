// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { sha256Hex } from "@eidetic/contracts";
import { createMemoryRuntime, seedReferenceData } from "@eidetic/pipeline";
import { createApp, MAX_BODY_BYTES } from "./app.js";
import { readAllowedOrigins } from "./env.js";

async function testApp(allowedOrigins?: string[], searchLimitPerHour?: number) {
  const runtime = createMemoryRuntime({ searchLimitPerHour });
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
    allowedOrigins,
  });
}

describe("HTTP hardening", () => {
  it("sends security headers and keeps API responses out of caches", async () => {
    const app = await testApp();
    const res = await app.request("/v1/purposes", { headers: { authorization: "Bearer dev-admin" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("tells a rate-limited caller when to retry", async () => {
    const app = await testApp(undefined, 1);
    const search = () =>
      app.request("/v1/searches", {
        method: "POST",
        headers: { authorization: "Bearer dev-operator", "content-type": "application/json" },
        body: JSON.stringify({ purposeCode: "record_reconciliation", legalBasis: "consent", datasetId: "workforce_records", fixtureId: "avery-quinn" }),
      });
    // The first search is refused for want of consent, and still counts towards the hour.
    expect((await search()).status).toBe(403);
    const refused = await search();
    expect(refused.status).toBe(429);
    const wait = Number(refused.headers.get("retry-after"));
    expect(wait).toBeGreaterThan(3500);
    expect(wait).toBeLessThanOrEqual(3601);
    expect((await refused.json()).error).toMatchObject({ code: "RATE_LIMITED", matchRan: false });
  });

  it("refuses a body over the limit before reading it as JSON", async () => {
    const app = await testApp();
    const res = await app.request("/v1/searches", {
      method: "POST",
      headers: { authorization: "Bearer dev-operator", "content-type": "application/json" },
      body: "x".repeat(MAX_BODY_BYTES + 1),
    });
    expect(res.status).toBe(413);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await res.json()).error).toMatchObject({ code: "VALIDATION", matchRan: false });
  });

  it("refuses a body with a lone surrogate as malformed JSON, before anything is recorded", async () => {
    const app = await testApp();
    // Written by hand: JSON.stringify would escape it the same way, and JSON.parse turns it back into half an emoji.
    const body = '{"code":"half_emoji_purpose","title":"Half \\ud83d","description":"A purpose with a broken title.","edition":"business","legalBases":["consent"],"datasetIds":["workforce_records"],"allowedRoles":["operator"]}';
    const res = await app.request("/v1/purposes", {
      method: "POST",
      headers: { authorization: "Bearer dev-admin", "content-type": "application/json" },
      body,
    });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toMatchObject({ code: "VALIDATION", message: "Request body must be JSON." });
    const purposes = (await (await app.request("/v1/purposes", { headers: { authorization: "Bearer dev-admin" } })).json()) as { purposes: { code: string }[] };
    expect(purposes.purposes.some((purpose) => purpose.code === "half_emoji_purpose")).toBe(false);
  });

  it("refuses a body with a NUL character as malformed JSON, before anything is recorded", async () => {
    const app = await testApp();
    // PostgreSQL stores no NUL in text or jsonb: without this check the purpose write failed as a 500.
    const body = '{"code":"nul_purpose","title":"Nul \\u0000 title","description":"A purpose with a NUL in its title.","edition":"business","legalBases":["consent"],"datasetIds":["workforce_records"],"allowedRoles":["operator"]}';
    const res = await app.request("/v1/purposes", {
      method: "POST",
      headers: { authorization: "Bearer dev-admin", "content-type": "application/json" },
      body,
    });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toMatchObject({ code: "VALIDATION", message: "Request body must be JSON." });
    const purposes = (await (await app.request("/v1/purposes", { headers: { authorization: "Bearer dev-admin" } })).json()) as { purposes: { code: string }[] };
    expect(purposes.purposes.some((purpose) => purpose.code === "nul_purpose")).toBe(false);
  });

  it("refuses a NUL character in the path or the query before any store reads it", async () => {
    const app = await testApp();
    const admin = { authorization: "Bearer dev-admin" };
    for (const path of ["/v1/subjects/cid%00x/access-report", "/v1/reviews/rev%00", "/v1/audit?action=search%00", "/v1/audit?act%00ion=search"]) {
      const res = await app.request(path, { headers: admin });
      expect(res.status, path).toBe(422);
      expect((await res.json()).error, path).toMatchObject({ code: "VALIDATION", matchRan: false });
    }
    const withdraw = await app.request("/v1/subjects/cid%00x/withdraw", { method: "POST", headers: admin });
    expect(withdraw.status).toBe(422);
    // Nothing was audited for any of them.
    const audit = (await (await app.request("/v1/audit?action=subject_access", { headers: admin })).json()) as { entries: unknown[] };
    expect(audit.entries).toHaveLength(0);
  });

  it("allows only the configured browser origins", async () => {
    const app = await testApp(["https://desk.example.com"]);
    const allowed = await app.request("/v1/health", { headers: { origin: "https://desk.example.com" } });
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://desk.example.com");
    const local = await app.request("/v1/health", { headers: { origin: "http://127.0.0.1:43111" } });
    expect(local.headers.get("access-control-allow-origin")).toBeNull();

    const defaults = await testApp();
    const desk = await defaults.request("/v1/health", { headers: { origin: "http://127.0.0.1:43111" } });
    expect(desk.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:43111");
  });

  it("parses ALLOWED_ORIGINS and rejects anything that is not a bare origin", () => {
    expect(readAllowedOrigins(undefined)).toBeUndefined();
    expect(readAllowedOrigins(" ")).toBeUndefined();
    expect(readAllowedOrigins("https://a.example.com, http://127.0.0.1:43111")).toEqual([
      "https://a.example.com",
      "http://127.0.0.1:43111",
    ]);
    expect(() => readAllowedOrigins("https://a.example.com/desk")).toThrow(/bare origins/);
    expect(() => readAllowedOrigins("*")).toThrow(/not a URL/);
    expect(() => readAllowedOrigins("ftp://a.example.com")).toThrow(/bare origins/);
  });

  it("refuses an image that is not base64 before it reaches the matcher or the log", async () => {
    const app = await testApp();
    const admin = { authorization: "Bearer dev-admin", "content-type": "application/json" };
    const auditLength = async () => {
      const res = await app.request("/v1/audit?limit=500", { headers: { authorization: "Bearer dev-admin" } });
      return ((await res.json()) as { entries: unknown[] }).entries.length;
    };
    const enroll = (imageBase64: string, cid: string) =>
      app.request("/v1/subjects", {
        method: "POST",
        headers: admin,
        body: JSON.stringify({
          displayName: "Rowan Vale",
          cid,
          legalBasis: "consent",
          purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
          imageBase64,
        }),
      });
    const before = await auditLength();
    // Node's decoder skips characters it does not know, so each of these used to decode to damaged bytes and could
    // be sealed as someone's template: a data URL left whole, URL-safe base64, stray text, and impossible lengths.
    for (const bad of ["data:image/png;base64,iVBORw0KGgo=", "iVBO-w0K_go=", "iVBORw0KGgo= not an image", "iVBORw0KG", "iVBORw0KGgo==", "===="]) {
      const res = await enroll(bad, "cid://infinitum/rowan-vale");
      expect(res.status, bad).toBe(422);
      expect((await res.json()).error).toMatchObject({ code: "VALIDATION", matchRan: false });
    }
    const search = await app.request("/v1/searches", {
      method: "POST",
      headers: { authorization: "Bearer dev-operator", "content-type": "application/json" },
      body: JSON.stringify({ purposeCode: "record_reconciliation", legalBasis: "consent", datasetId: "workforce_records", imageBase64: "data:image/jpeg;base64,/9j/4AAQ" }),
    });
    expect(search.status).toBe(422);
    expect((await search.json()).error.code).toBe("VALIDATION");
    expect(await auditLength()).toBe(before);
    const subjects = await app.request("/v1/subjects", { headers: { authorization: "Bearer dev-admin" } });
    expect(JSON.stringify(await subjects.json())).not.toContain("rowan-vale");

    // Base64 wrapped at 76 columns (as the base64 command writes it) is still base64, padded or not.
    const probe = Buffer.from("synthetic probe bytes, not a photograph of anyone".repeat(4) + "!");
    const wrapped = probe.toString("base64").replace(/(.{76})/g, "$1\n");
    expect((await enroll(wrapped, "cid://infinitum/rowan-vale")).status).toBe(201);
    const unpadded = probe.toString("base64").replace(/=+$/, "");
    expect(unpadded.length % 4).not.toBe(0);
    expect((await enroll(unpadded, "cid://infinitum/rowan-vale-2")).status).toBe(201);
  });

  it("bounds record attributes and the purpose and dataset lists before anything is stored", async () => {
    const app = await testApp();
    const admin = { authorization: "Bearer dev-admin", "content-type": "application/json" };
    const enroll = (extra: Record<string, unknown>) =>
      app.request("/v1/subjects", {
        method: "POST",
        headers: admin,
        body: JSON.stringify({
          displayName: "Rowan Vale",
          legalBasis: "consent",
          purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
          fixtureId: "synthetic-face-001",
          ...extra,
        }),
      });
    const manyKeys = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, "v"]));
    for (const extra of [
      { recordAttributes: manyKeys },
      { recordAttributes: { ["k".repeat(65)]: "v" } },
      { recordAttributes: { "": "v" } },
      { purposes: Array.from({ length: 51 }, () => ({ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] })) },
      { purposes: [{ purposeCode: "record_reconciliation", datasetIds: Array.from({ length: 51 }, (_, i) => `dataset_${i}`) }] },
    ]) {
      const res = await enroll(extra);
      expect(res.status, JSON.stringify(extra).slice(0, 60)).toBe(422);
      expect((await res.json()).error).toMatchObject({ code: "VALIDATION", matchRan: false });
    }
    const subjects = await app.request("/v1/subjects", { headers: { authorization: "Bearer dev-admin" } });
    expect(JSON.stringify(await subjects.json())).not.toContain("Rowan Vale");
  });
});
