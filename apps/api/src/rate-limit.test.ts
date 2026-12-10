// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { sha256Hex } from "@eidetic/contracts";
import { createMemoryRuntime, seedReferenceData } from "@eidetic/pipeline";
import { createApp } from "./app.js";
import { createRequestLimiter } from "./rate-limit.js";

describe("request limiter", () => {
  it("allows the limit inside a minute, then refuses with the seconds left in that window", () => {
    let now = 1_000_000;
    const limiter = createRequestLimiter({ perMinute: 2, now: () => now });
    expect(limiter.take("a")).toEqual({ allowed: true });
    expect(limiter.take("a")).toEqual({ allowed: true });
    now += 15_000;
    expect(limiter.take("a")).toEqual({ allowed: false, retryAfterSeconds: 45 });
  });

  it("opens a new window after a minute and counts each caller on its own", () => {
    let now = 0;
    const limiter = createRequestLimiter({ perMinute: 1, now: () => now });
    expect(limiter.take("a").allowed).toBe(true);
    expect(limiter.take("a").allowed).toBe(false);
    expect(limiter.take("b").allowed).toBe(true);
    now = 60_000;
    expect(limiter.take("a").allowed).toBe(true);
  });

  it("starts a new window when the clock steps backwards, instead of refusing until it catches up", () => {
    let now = 1_000_000;
    const limiter = createRequestLimiter({ perMinute: 1, now: () => now });
    expect(limiter.take("a").allowed).toBe(true);
    expect(limiter.take("a").allowed).toBe(false);
    now = 1_000_000 - 3_600_000;
    expect(limiter.take("a").allowed).toBe(true);
    expect(limiter.take("a")).toMatchObject({ allowed: false, retryAfterSeconds: 60 });
  });

  it("forgets the oldest caller once it is full, so memory stays bounded", () => {
    let now = 0;
    const limiter = createRequestLimiter({ perMinute: 1, now: () => now, maxCallers: 2 });
    expect(limiter.take("first").allowed).toBe(true);
    expect(limiter.take("second").allowed).toBe(true);
    expect(limiter.take("third").allowed).toBe(true);
    // "first" was forgotten, so it starts a fresh window and is allowed again inside the minute.
    expect(limiter.take("first").allowed).toBe(true);
  });

  it("evicts the stalest window, not a busy caller who arrived first", () => {
    let now = 0;
    const limiter = createRequestLimiter({ perMinute: 1, now: () => now, maxCallers: 2 });
    expect(limiter.take("busy").allowed).toBe(true);
    now = 10_000;
    expect(limiter.take("idle").allowed).toBe(true);
    now = 60_000;
    // "busy" opens a new window, so its window is now the newest.
    expect(limiter.take("busy").allowed).toBe(true);
    expect(limiter.take("busy").allowed).toBe(false);
    // A newcomer evicts "idle", whose window is older; "busy" stays limited.
    expect(limiter.take("newcomer").allowed).toBe(true);
    expect(limiter.take("busy").allowed).toBe(false);
  });
});

describe("HTTP request limit", () => {
  async function limitedApp(requestLimitPerMinute: number) {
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
      requestLimitPerMinute,
    });
  }

  it("answers 429 RATE_LIMITED with Retry-After once a signed-in actor is over the limit", async () => {
    const app = await limitedApp(2);
    const get = () => app.request("/v1/purposes", { headers: { authorization: "Bearer dev-admin" } });
    expect((await get()).status).toBe(200);
    expect((await get()).status).toBe(200);
    const refused = await get();
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    const body = (await refused.json()) as { error: { code: string } };
    expect(body.error.code).toBe("RATE_LIMITED");
  });

  it("does not count health checks or signed-out requests", async () => {
    const app = await limitedApp(1);
    for (let i = 0; i < 3; i += 1) {
      expect((await app.request("/v1/health")).status).not.toBe(429);
      expect((await app.request("/v1/purposes")).status).toBe(401);
    }
    expect((await app.request("/v1/purposes", { headers: { authorization: "Bearer dev-admin" } })).status).toBe(200);
  });

  it("is off when the limit is not set", async () => {
    const app = await limitedApp(0);
    for (let i = 0; i < 5; i += 1) {
      expect((await app.request("/v1/purposes", { headers: { authorization: "Bearer dev-admin" } })).status).toBe(200);
    }
  });
});
