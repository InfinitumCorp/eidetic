// © Infinitum Corporation®. All rights reserved.

import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createMemoryRuntime, seedReferenceData } from "@eidetic/pipeline";
import { createApp } from "./app.js";
import { cidActorSeeds, createCidVerifier, readCidConfig, readProfile, unverifiedIssuer } from "./cid.js";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function fakeIssuer(tokens: Record<string, { cid: string; username?: string }>) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(String(url));
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const profile = tokens[auth.replace(/^Bearer /, "")];
    return profile ? json(200, profile) : json(401, { error: "Not signed in" });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("Cumulus ID sign-in", () => {
  it("reads issuer and role lists from config, admin first", () => {
    const config = readCidConfig({
      CID_ISSUER: "https://mirror.example/",
      CID_ADMINS: "Alice, bob",
      CID_REVIEWERS: "bob carol",
    });
    expect(config.issuers).toEqual(["https://mirror.example"]);
    expect(config.roles.get("alice")).toBe("admin");
    expect(config.roles.get("bob")).toBe("admin");
    expect(config.roles.get("carol")).toBe("reviewer");
    expect(readCidConfig({}).issuers).toEqual(["https://id.cumuluscloud.app"]);
    expect(cidActorSeeds(config).map((seed) => seed.id)).toEqual(["cid:alice", "cid:bob", "cid:carol"]);
  });

  it("verifies the token at the issuer and maps the CID to a role", async () => {
    const issuer = fakeIssuer({ "tok-carol-0000000000000000": { cid: "carol", username: "carol" }, "tok-dave-00000000000000000": { cid: "dave" } });
    const verify = createCidVerifier(readCidConfig({ CID_REVIEWERS: "carol" }), { fetchImpl: issuer.fetchImpl });
    expect(await verify("tok-carol-0000000000000000")).toMatchObject({ actor: { id: "cid:carol", role: "reviewer", displayName: "carol" } });
    expect(issuer.calls[0]).toBe("https://id.cumuluscloud.app/api/id/userinfo");
    expect(await verify("tok-dave-00000000000000000")).toEqual({ noRole: { cid: "dave" } });
    expect(await verify("forged-token-000000000000")).toBeNull();
    await verify("tok-carol-0000000000000000");
    expect(issuer.calls.filter((url) => url.endsWith("/userinfo")).length).toBe(3); // carol was cached
  });

  it("refuses junk without asking the issuer, and asks about a refused token once", async () => {
    const issuer = fakeIssuer({});
    const verify = createCidVerifier(readCidConfig({ CID_ADMINS: "alice" }), { fetchImpl: issuer.fetchImpl });
    for (const junk of ["x", "short", "has space in it 0000000", "a".repeat(201), "bad\u0000char-000000000000000"]) expect(await verify(junk)).toBeNull();
    expect(issuer.calls).toEqual([]);
    for (let i = 0; i < 5; i += 1) expect(await verify("refused-token-0000000000")).toBeNull();
    expect(issuer.calls.filter((url) => url.endsWith("/userinfo"))).toHaveLength(1);
    expect(unverifiedIssuer("eyJhbGciOiJub25lIn0.eyJpc3MiOiJodHRwczovL2tjLmV4YW1wbGUvcmVhbG1zL2EifQ.sig")).toBe("https://kc.example/realms/a");
    expect(unverifiedIssuer("not-a-jwt-000000000000")).toBeNull();
  });

  it("keeps signed-in sessions cached when many bad tokens are refused", async () => {
    const issuer = fakeIssuer({ "tok-carol-0000000000000000": { cid: "carol" } });
    const verify = createCidVerifier(readCidConfig({ CID_REVIEWERS: "carol" }), { fetchImpl: issuer.fetchImpl });
    await verify("tok-carol-0000000000000000");
    for (let i = 0; i < 1500; i += 1) expect(await verify(`bad-token-${String(i).padStart(12, "0")}`)).toBeNull();
    const before = issuer.calls.length;
    expect(await verify("tok-carol-0000000000000000")).toMatchObject({ actor: { id: "cid:carol" } });
    expect(issuer.calls.length).toBe(before); // still cached: no new issuer call
  });

  it("uses the refusal cache for a revoked token whose session entry has expired", async () => {
    let clock = 0;
    const tokens: Record<string, { cid: string }> = { "tok-alice-000000000000000": { cid: "alice" } };
    const issuer = fakeIssuer(tokens);
    const verify = createCidVerifier(readCidConfig({ CID_ADMINS: "alice" }), { fetchImpl: issuer.fetchImpl, now: () => clock });
    expect(await verify("tok-alice-000000000000000")).toMatchObject({ actor: { role: "admin" } });
    delete tokens["tok-alice-000000000000000"]; // revoked at the issuer
    clock = 61_000; // the session entry has expired
    expect(await verify("tok-alice-000000000000000")).toBeNull();
    const calls = issuer.calls.length;
    for (let i = 0; i < 3; i += 1) expect(await verify("tok-alice-000000000000000")).toBeNull();
    expect(issuer.calls.length).toBe(calls); // answered from the refusal cache
  });

  it("tries the mirror only when the main issuer cannot be reached", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      calls.push(String(url));
      if (String(url).startsWith("https://id.cumuluscloud.app")) throw new TypeError("network");
      return json(200, { cid: "alice" });
    }) as typeof fetch;
    const verify = createCidVerifier(readCidConfig({ CID_ISSUER_MIRROR: "https://ru.example", CID_ADMINS: "alice" }), { fetchImpl });
    expect(await verify("tok-alice-000000000000000")).toMatchObject({ actor: { role: "admin" } });
    expect(calls).toEqual(["https://id.cumuluscloud.app/api/id/userinfo", "https://ru.example/api/id/userinfo"]);
  });

  it("reports an issuer outage or throttle as unavailable, not as a refused token, and never caches it", async () => {
    let status = 503;
    const calls: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      calls.push(String(url));
      if (status === 0) throw new TypeError("network");
      return status === 200 ? json(200, { cid: "alice" }) : json(status, { error: "busy" });
    }) as typeof fetch;
    const verify = createCidVerifier(readCidConfig({ CID_ADMINS: "alice" }), { fetchImpl });
    for (const failing of [503, 429, 408, 0]) {
      status = failing;
      expect(await verify("tok-alice-000000000000000"), String(failing)).toEqual({ unavailable: true });
    }
    // The issuer is back: the same token signs in at once, because none of the failures was cached as a refusal.
    status = 200;
    expect(await verify("tok-alice-000000000000000")).toMatchObject({ actor: { role: "admin" } });
    expect(calls).toHaveLength(5);
  });

  it("tries the mirror when a block page or wrong path answers instead of the issuer, and never caches it", async () => {
    const calls: string[] = [];
    let main: () => Response = () => new Response("<html>blocked</html>", { status: 403, headers: { "content-type": "text/html" } });
    const fetchImpl = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return String(url).startsWith("https://id.cumuluscloud.app") ? main() : json(200, { cid: "alice" });
    }) as typeof fetch;
    const verify = createCidVerifier(readCidConfig({ CID_ISSUER_MIRROR: "https://ru.example", CID_ADMINS: "alice" }), { fetchImpl });
    expect(await verify("tok-alice-000000000000000")).toMatchObject({ actor: { role: "admin" } });
    expect(calls).toEqual(["https://id.cumuluscloud.app/api/id/userinfo", "https://ru.example/api/id/userinfo"]);
    // Without a mirror a 404 page is "unavailable", not "signed out".
    const lone = createCidVerifier(readCidConfig({ CID_ADMINS: "alice" }), { fetchImpl: (async () => new Response("nope", { status: 404 })) as typeof fetch });
    expect(await lone("tok-alice-000000000000000")).toEqual({ unavailable: true });
    // The issuer's own JSON 403 is a refusal.
    main = () => json(403, { error: "insufficient_scope" });
    calls.length = 0;
    const strict = createCidVerifier(readCidConfig({ CID_ISSUER_MIRROR: "https://ru.example", CID_ADMINS: "alice" }), { fetchImpl });
    expect(await strict("tok-alice-000000000000000")).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("treats a 200 that is not JSON, or a reply cut off part way, as no answer, not as a refused token", async () => {
    const blockPage = () => new Response("<html>access restricted</html>", { status: 200, headers: { "content-type": "text/html" } });
    const cutOff = () =>
      new Response(new ReadableStream({ start: (controller) => controller.error(new TypeError("terminated")) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    for (const main of [blockPage, cutOff]) {
      const fetchImpl = (async (url: string | URL | Request) =>
        String(url).startsWith("https://id.cumuluscloud.app") ? main() : json(200, { cid: "alice" })) as typeof fetch;
      const mirrored = createCidVerifier(readCidConfig({ CID_ISSUER_MIRROR: "https://ru.example", CID_ADMINS: "alice" }), { fetchImpl });
      expect(await mirrored("tok-alice-000000000000000")).toMatchObject({ actor: { role: "admin" } });
      let reply = main;
      const lone = createCidVerifier(readCidConfig({ CID_ADMINS: "alice" }), { fetchImpl: (async () => reply()) as typeof fetch });
      expect(await lone("tok-alice-000000000000000")).toEqual({ unavailable: true });
      // Nothing was cached: the same token signs in as soon as the real issuer answers.
      reply = () => json(200, { cid: "alice" });
      expect(await lone("tok-alice-000000000000000")).toMatchObject({ actor: { role: "admin" } });
    }
  });

  it("releases the body of every issuer reply it does not read", async () => {
    const cancelled: number[] = [];
    const reply = (status: number, type = "text/html") => {
      const body = new ReadableStream<Uint8Array>({ cancel: () => void cancelled.push(status) });
      return new Response(body, { status, headers: { "content-type": type } });
    };
    const statuses = [503, 429, 404, 401];
    const fetchImpl = (async () => reply(statuses.shift() as number, "application/json")) as unknown as typeof fetch;
    const config = readCidConfig({ CID_ISSUER_MIRROR: "https://ru.example", CID_ADMINS: "alice" });
    const verify = createCidVerifier(config, { fetchImpl });
    expect(await verify("tok-alice-000000000000000")).toEqual({ unavailable: true }); // 503 then 429
    expect(await verify("tok-alice-000000000000001")).toBeNull(); // 404 skipped, mirror's 401 refuses
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cancelled.sort()).toEqual([401, 404, 429, 503]);
  });

  it("shares one issuer call between concurrent requests with the same token", async () => {
    const issuer = fakeIssuer({ "tok-alice-000000000000000": { cid: "alice" } });
    const verify = createCidVerifier(readCidConfig({ CID_ADMINS: "alice" }), { fetchImpl: issuer.fetchImpl });
    const results = await Promise.all([1, 2, 3, 4].map(() => verify("tok-alice-000000000000000")));
    for (const r of results) expect(r).toMatchObject({ actor: { role: "admin" } });
    expect(issuer.calls).toHaveLength(1);
  });

  it("answers 503 SIGN_IN_UNAVAILABLE with Retry-After when sign-in cannot be checked", async () => {
    const runtime = createMemoryRuntime();
    await seedReferenceData(runtime.repos, { demoMode: true });
    const app = createApp({
      service: runtime.service,
      repos: runtime.repos,
      authenticate: async () => ({ unavailable: true }),
      demoMode: true,
      matcherMode: "mock",
      milEnabled: false,
      dbPing: async () => true,
      adapters: { policy: "local" },
    });
    const res = await app.request("/v1/me", { headers: { authorization: "Bearer tok-alice-000000000000000" } });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    expect((await res.json()).error).toMatchObject({ code: "SIGN_IN_UNAVAILABLE", matchRan: false });
    expect((await app.request("/v1/health")).status).toBe(200);
  });

  it("answers 403 for a Cumulus ID without a role and shows the signed-in actor at /v1/me", async () => {
    const runtime = createMemoryRuntime();
    await seedReferenceData(runtime.repos, { demoMode: true });
    const app = createApp({
      service: runtime.service,
      repos: runtime.repos,
      authenticate: async (header) => {
        if (header === "Bearer tok-carol") return { id: "cid:carol", displayName: "carol", role: "reviewer" };
        if (header === "Bearer tok-dave") return { noRole: { cid: "dave" } };
        return null;
      },
      demoMode: true,
      matcherMode: "mock",
      milEnabled: false,
      dbPing: async () => true,
      adapters: { policy: "local" },
    });
    expect((await app.request("/v1/me")).status).toBe(401);
    expect((await app.request("/v1/me", { headers: { authorization: "Bearer dev-admin" } })).status).toBe(401);
    const noRole = await app.request("/v1/me", { headers: { authorization: "Bearer tok-dave" } });
    expect(noRole.status).toBe(403);
    expect((await noRole.json()).error.message).toMatch(/dave has no/);
    const me = await app.request("/v1/me", { headers: { authorization: "Bearer tok-carol" } });
    expect(me.status).toBe(200);
    expect((await me.json()).actor).toEqual({ id: "cid:carol", displayName: "carol", role: "reviewer" });
  });
});

async function listen(handler: RequestListener): Promise<{ server: Server; url: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

// Real servers and the real fetch: a stand-in fetch would not follow redirects, which is the behaviour under test.
describe("Cumulus ID sign-in does not follow redirects", () => {
  const token = "tok-redirect-000000000000";

  it("does not take an identity from wherever the issuer redirects", async () => {
    let followed = 0;
    const other = await listen((_req, res) => {
      followed += 1;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ cid: "alice" }));
    });
    const issuer = await listen((_req, res) => {
      res.writeHead(302, { location: `${other.url}/api/id/userinfo` }).end();
    });
    try {
      const verify = createCidVerifier(readCidConfig({ CID_ISSUER: issuer.url, CID_ADMINS: "alice" }));
      expect(await verify(token)).toEqual({ unavailable: true });
      expect(followed).toBe(0);
    } finally {
      await close(issuer.server);
      await close(other.server);
    }
  });

  it("asks the mirror when the issuer redirects, and does not cache the redirect as a refusal", async () => {
    let redirect = true;
    const issuer = await listen((req, res) => {
      if (redirect) {
        res.writeHead(307, { location: "/blocked" }).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ cid: req.url === "/api/id/userinfo" ? "alice" : "nobody" }));
    });
    const mirror = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ cid: "carol" }));
    });
    try {
      const alone = createCidVerifier(readCidConfig({ CID_ISSUER: issuer.url, CID_ADMINS: "alice" }));
      expect(await alone(token)).toEqual({ unavailable: true });
      const mirrored = createCidVerifier(readCidConfig({ CID_ISSUER: issuer.url, CID_ISSUER_MIRROR: mirror.url, CID_REVIEWERS: "carol" }));
      expect(await mirrored(token)).toMatchObject({ actor: { id: "cid:carol", role: "reviewer" } });
      redirect = false;
      expect(await alone(token)).toMatchObject({ actor: { id: "cid:alice", role: "admin" } });
    } finally {
      await close(issuer.server);
      await close(mirror.server);
    }
  });
});

describe("Cumulus ID profile from the issuer", () => {
  it("keeps only known string fields, trimmed", () => {
    expect(readProfile({ cid: " carol ", username: "Carol", email: "c@example.com", role: "admin", extra: { a: 1 } })).toEqual({
      cid: "carol",
      username: "Carol",
      email: "c@example.com",
    });
  });

  it("drops fields that are not usable strings", () => {
    expect(readProfile({ cid: "carol", username: 42, name: { first: "x" }, handle: "", email: "x".repeat(300) })).toEqual({ cid: "carol" });
    expect(readProfile({ cid: "carol", username: "bad\nname" })).toEqual({ cid: "carol" });
  });

  it("refuses a body without a usable cid", () => {
    for (const body of [null, "carol", [], {}, { cid: 7 }, { cid: "   " }, { cid: "a\u0000b" }, { cid: "x".repeat(257) }]) {
      expect(readProfile(body)).toBeNull();
    }
  });

  it("a non-string username does not become the display name", async () => {
    const fetchImpl = (async () => json(200, { cid: "Carol", username: { html: "<b>x</b>" }, name: "Carol C" })) as unknown as typeof fetch;
    const verify = createCidVerifier(readCidConfig({ CID_REVIEWERS: "carol" }), { fetchImpl });
    expect(await verify("tok-carol-0000000000000000")).toEqual({
      profile: { cid: "Carol", name: "Carol C" },
      actor: { id: "cid:carol", displayName: "Carol C", role: "reviewer" },
    });
  });

  it("a body with no usable cid is a refusal", async () => {
    const fetchImpl = (async () => json(200, { cid: 12 })) as unknown as typeof fetch;
    const verify = createCidVerifier(readCidConfig({ CID_REVIEWERS: "carol" }), { fetchImpl });
    expect(await verify("tok-carol-0000000000000000")).toBeNull();
  });
});
