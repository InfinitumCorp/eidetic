// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { sha256Hex } from "@eidetic/contracts";
import { createMemoryRuntime, seedReferenceData } from "@eidetic/pipeline";
import { createApp } from "./app.js";

interface Page {
  entries: { seq: number; action: string }[];
  nextBefore: number | null;
}

async function testApp() {
  const runtime = createMemoryRuntime();
  await seedReferenceData(runtime.repos, { demoMode: true });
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

describe("audit paging", () => {
  it("pages the log newest first and walks back to the start", async () => {
    const { app, runtime } = await testApp();
    const admin = { authorization: "Bearer dev-admin", "content-type": "application/json" };
    for (let index = 0; index < 5; index += 1) {
      const response = await app.request("/v1/purposes", {
        method: "POST",
        headers: admin,
        body: JSON.stringify({
          code: `paging_check_${index}`,
          title: `Paging check ${index}`,
          description: "A purpose published to fill the audit log for the paging test.",
          edition: "business",
          legalBases: ["consent"],
          datasetIds: ["workforce_records"],
          allowedRoles: ["operator"],
          active: true,
        }),
      });
      expect(response.status).toBe(201);
    }
    const total = (await runtime.service.listAudit()).length;
    expect(total).toBeGreaterThanOrEqual(5);

    const seen: number[] = [];
    let before: number | null = null;
    do {
      const query: string = before === null ? "?limit=2" : `?limit=2&before=${before}`;
      const response = await app.request(`/v1/audit${query}`, { headers: admin });
      expect(response.status).toBe(200);
      const page = (await response.json()) as Page;
      expect(page.entries.length).toBeLessThanOrEqual(2);
      seen.push(...page.entries.map((entry) => entry.seq));
      before = page.nextBefore;
    } while (before !== null);

    expect(seen).toHaveLength(total);
    expect(seen).toEqual([...seen].sort((a, b) => b - a));
    expect(seen.at(-1)).toBe(1);
  });

  it("filters by who acted and when, and keeps the filters across pages", async () => {
    const { app, runtime } = await testApp();
    const admin = { authorization: "Bearer dev-admin" };
    const operator = await runtime.repos.actors.get("actor-operator");
    const boss = await runtime.repos.actors.get("actor-admin");
    for (let index = 0; index < 3; index += 1) {
      await runtime.service.recordAssistantCall(operator!, "@search");
      await runtime.service.recordAssistantCall(boss!, "@search");
    }
    const read = async (query: string) => {
      const response = await app.request(`/v1/audit?${query}`, { headers: admin });
      expect(response.status).toBe(200);
      return (await response.json()) as { entries: { seq: number; actorId: string; recordedAt: string }[]; nextBefore: number | null };
    };
    const all = await runtime.service.listAudit();
    const mine = all.filter((entry) => entry.actorId === "actor-operator").map((entry) => entry.seq).reverse();
    expect(mine).toHaveLength(3);

    const first = await read("actor=actor-operator&limit=2");
    expect(first.entries.map((entry) => entry.seq)).toEqual(mine.slice(0, 2));
    const second = await read(`actor=actor-operator&limit=2&before=${first.nextBefore}`);
    expect(second.entries.map((entry) => entry.seq)).toEqual(mine.slice(2));
    expect(second.nextBefore).toBeNull();
    expect((await read("actor=nobody")).entries).toEqual([]);

    // from is inclusive, to is exclusive, and a time in another zone means the same instant.
    const newest = all.at(-1)!.recordedAt;
    const oldest = all[0].recordedAt;
    expect((await read(`from=${oldest}`)).entries).toHaveLength(all.length);
    expect((await read(`from=${newest}`)).entries.every((entry) => entry.recordedAt === newest)).toBe(true);
    expect((await read(`to=${oldest}`)).entries).toEqual([]);
    const later = new Date(Date.parse(newest) + 1);
    expect((await read(`from=${oldest}&to=${later.toISOString()}`)).entries).toHaveLength(all.length);
    const moscow = new Date(later.getTime() + 3 * 60 * 60 * 1000).toISOString().replace("Z", "+03:00");
    expect((await read(`to=${encodeURIComponent(moscow)}`)).entries).toHaveLength(all.length);

    for (const bad of ["from=yesterday", "from=2026-01-31", "to=2026-01-31T00:00:00", "to=9999-12-31T23:00:00-05:00", "actor=", `actor=${"a".repeat(301)}`]) {
      expect((await app.request(`/v1/audit?${bad}`, { headers: admin })).status, bad).toBe(422);
    }
  });

  it("filters by action and rejects bad paging input", async () => {
    const { app } = await testApp();
    const admin = { authorization: "Bearer dev-admin" };
    const filtered = (await (await app.request("/v1/audit?action=search", { headers: admin })).json()) as Page;
    expect(filtered.entries.every((entry) => entry.action === "search")).toBe(true);
    expect((await app.request("/v1/audit?limit=0", { headers: admin })).status).toBe(422);
    expect((await app.request("/v1/audit?limit=501", { headers: admin })).status).toBe(422);
    expect((await app.request("/v1/audit?before=abc", { headers: admin })).status).toBe(422);
    expect((await app.request("/v1/audit?before=1e30", { headers: admin })).status).toBe(422);
    expect((await app.request(`/v1/audit?before=${Number.MAX_SAFE_INTEGER}`, { headers: admin })).status).toBe(200);
    expect((await app.request("/v1/audit?action=DROP%20TABLE", { headers: admin })).status).toBe(422);
  });
});
