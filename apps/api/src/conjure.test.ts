// © Infinitum Corporation®. All rights reserved.
// @conjure on the ei·det·ic API: actor sign-in, a fake Conjure service, and the MIL exclusion.

import { describe, expect, it } from "vitest";
import { sha256Hex } from "@eidetic/contracts";
import { createMemoryRuntime, seedReferenceData } from "@eidetic/pipeline";
import { createApp } from "./app.js";
import { createConjure, createConjureRoutes } from "./conjure/conjure.mjs";

const sent: any[] = [];
const fakeConjure = (async (_url: string, init: RequestInit) => {
  const p = { id: "pr_3", product: "eidetic", question: "will review backlog clear this week?", agents: 8, rounds: 2, stats: [], createdAt: "2026-11-08T00:00:00Z", poles: { for: "the backlog clears", against: "no" } };
  if (init.method === "POST") { sent.push(JSON.parse(String(init.body))); return new Response(JSON.stringify({ ...p, status: "queued", round: 0 }), { status: 202 }); }
  return new Response(JSON.stringify({ ...p, status: "done", round: 2, report: { outcome: "Clears.", probability: 0.64, confidence: "medium", forecast: "", drivers: [], signals: [], assumptions: [] } }));
}) as unknown as typeof fetch;

let lastRuntime: ReturnType<typeof createMemoryRuntime>;

async function testApp(milEnabled = false) {
  const runtime = createMemoryRuntime();
  lastRuntime = runtime;
  await seedReferenceData(runtime.repos, { demoMode: true });
  const conjure = createConjureRoutes({ conjure: createConjure({ url: "https://conjure.test", key: "cjp_eidetic_x", fetch: fakeConjure }), secret: "cjp_eidetic_x", prefix: "/v1/conjure", source: "eidetic" });
  return createApp({
    service: runtime.service,
    repos: runtime.repos,
    authenticate: async (header) => {
      if (!header?.startsWith("Bearer ")) return null;
      return runtime.repos.actors.findByTokenHash(sha256Hex(header.slice("Bearer ".length).trim()));
    },
    demoMode: true,
    matcherMode: "mock",
    milEnabled,
    dbPing: async () => true,
    adapters: { policy: "local" },
    conjure,
  });
}

const TOKEN = "dev-operator"; // demo seed actor

describe("@conjure", () => {
  it("needs a signed-in actor", async () => {
    const app = await testApp();
    expect((await app.request("/v1/conjure", { method: "POST", body: "{}" })).status).toBe(401);
  });

  it("starts a forecast for the actor and follows it", async () => {
    const app = await testApp();
    const H = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
    expect(await (await app.request("/v1/conjure", { method: "POST", headers: H, body: JSON.stringify({ text: "no mention" }) })).json()).toEqual({ mention: false });
    const r = await (await app.request("/v1/conjure", { method: "POST", headers: H, body: JSON.stringify({ text: "@conjure will review backlog clear this week?" }) })).json();
    expect(r.mention).toBe(true);
    expect(sent[0]).toMatchObject({ question: "will review backlog clear this week?", source: "eidetic" });
    const live = await (await app.request(`/v1/conjure/${r.ticket}`, { headers: H })).json();
    expect(live.text).toMatch(/64% likely that the backlog clears/);
  });

  it("audits who sent text to @conjure, without the text", async () => {
    const app = await testApp();
    const H = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
    await app.request("/v1/conjure", { method: "POST", headers: H, body: JSON.stringify({ text: "@conjure will Avery Quinn pass review?" }) });
    const calls = (await lastRuntime.service.listAudit()).filter((entry) => entry.action === "assistant_call");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ actorId: "actor-operator", attestation: { code: "@conjure", matchRan: false } });
    expect(JSON.stringify(calls[0])).not.toContain("Avery");
    expect((await lastRuntime.service.verifyAudit()).ok).toBe(true);
  });

  it("does not audit a request the handler refuses before anything could be sent", async () => {
    const app = await testApp();
    const auth = { authorization: `Bearer ${TOKEN}` };
    const H = { ...auth, "content-type": "application/json" };
    const refused = [
      app.request("/v1/conjure", { method: "POST", headers: { ...auth, "content-type": "text/plain" }, body: "@conjure q?" }),
      app.request("/v1/conjure", { method: "POST", headers: H, body: "not json" }),
      app.request("/v1/conjure", { method: "POST", headers: H, body: JSON.stringify({ question: "@conjure q?" }) }),
      app.request("/v1/conjure", { method: "POST", headers: H, body: JSON.stringify(["@conjure q?"]) }),
      app.request("/v1/conjure/pr_1.x", { method: "POST", headers: H, body: JSON.stringify({ text: "@conjure q?" }) }),
    ];
    for (const res of await Promise.all(refused)) expect([400, 404, 415]).toContain(res.status);
    const audited = async () => (await lastRuntime.service.listAudit()).filter((entry) => entry.action === "assistant_call").length;
    expect(await audited()).toBe(0);
    // Text that passes those checks is audited even when it holds no mention.
    await app.request("/v1/conjure", { method: "POST", headers: H, body: JSON.stringify({ text: "no mention" }) });
    expect(await audited()).toBe(1);
  });

  it("is off on MIL deployments", async () => {
    const app = await testApp(true);
    const res = await app.request("/v1/conjure", { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ text: "@conjure q?" }) });
    expect(res.status).toBe(403);
  });
});

describe("@conjure calls are bounded", () => {
  it("gives up on a Conjure that never answers, and refuses an oversized answer", async () => {
    const hanging = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)))) as unknown as typeof fetch;
    const slow = createConjure({ url: "https://conjure.test", key: "cjp_eidetic_x", fetch: hanging, requestTimeoutMs: 50 });
    await expect(slow.get("pr_1")).rejects.toMatchObject({ name: "ConjureApiError", status: 504 });

    const huge = (async () => new Response("x".repeat(1_000_001))) as unknown as typeof fetch;
    const big = createConjure({ url: "https://conjure.test", key: "cjp_eidetic_x", fetch: huge });
    await expect(big.get("pr_1")).rejects.toMatchObject({ name: "ConjureApiError", status: 502 });
  });
  it("stops reading an oversized answer at the cap (not after reading it whole)", async () => {
    let pulled = 0;
    const endless = (async () =>
      new Response(new ReadableStream({ pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(64 * 1024)); } }))) as unknown as typeof fetch;
    const client = createConjure({ url: "https://conjure.test", key: "cjp_eidetic_x", fetch: endless });
    await expect(client.get("pr_1")).rejects.toMatchObject({ name: "ConjureApiError", status: 502 });
    expect(pulled).toBeLessThan(40);
  });

  it("passes on only a short JSON error from Conjure, never a proxy's error page", async () => {
    const page = "<html>" + "x".repeat(5000) + "</html>";
    const html = (async () => new Response(page, { status: 502 })) as unknown as typeof fetch;
    const a = createConjure({ url: "https://conjure.test", key: "cjp_eidetic_x", fetch: html });
    await expect(a.get("pr_1")).rejects.toMatchObject({ name: "ConjureApiError", status: 502, message: "Conjure API 502", body: null });

    const json = (async () => new Response(JSON.stringify({ error: "y".repeat(1000) }), { status: 429 })) as unknown as typeof fetch;
    const b = createConjure({ url: "https://conjure.test", key: "cjp_eidetic_x", fetch: json });
    const err = await b.get("pr_1").catch((e: Error) => e);
    expect(err).toMatchObject({ status: 429 });
    expect((err as Error).message).toHaveLength(300);

    const objectError = (async () => new Response(JSON.stringify({ error: { code: 7 } }), { status: 400 })) as unknown as typeof fetch;
    const c = createConjure({ url: "https://conjure.test", key: "cjp_eidetic_x", fetch: objectError });
    await expect(c.get("pr_1")).rejects.toMatchObject({ message: "Conjure API 400" });

    const garbled = (async () => new Response("not json", { status: 200 })) as unknown as typeof fetch;
    const d = createConjure({ url: "https://conjure.test", key: "cjp_eidetic_x", fetch: garbled });
    await expect(d.get("pr_1")).rejects.toMatchObject({ name: "ConjureApiError", status: 502 });
  });

  it("answers a Conjure timeout as 504 and a rate limit as 429 on the routes (other failures 502)", async () => {
    const answer = async (fetchImpl: typeof fetch) => {
      const routes = createConjureRoutes({ conjure: createConjure({ url: "https://conjure.test", key: "cjp_eidetic_x", fetch: fetchImpl, requestTimeoutMs: 50 }), secret: "s", prefix: "/v1/conjure" });
      const res = await routes(new Request("http://x/v1/conjure", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "@conjure will it rain?" }) }), { user: "a1" });
      return res!.status;
    };
    const never = ((_u: string, init: RequestInit) => new Promise((_r, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch;
    expect(await answer(never)).toBe(504);
    expect(await answer((async () => new Response(JSON.stringify({ error: "slow down" }), { status: 429 })) as unknown as typeof fetch)).toBe(429);
    expect(await answer((async () => new Response("down", { status: 500 })) as unknown as typeof fetch)).toBe(502);
  });
});
