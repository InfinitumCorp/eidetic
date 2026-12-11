// © Infinitum Corporation®. All rights reserved.
// @search on the ei·det·ic API: actor sign-in, a fake search engine and model, and the MIL exclusion.

import { describe, expect, it } from "vitest";
import { sha256Hex } from "@eidetic/contracts";
import { createMemoryRuntime, seedReferenceData } from "@eidetic/pipeline";
import { createApp } from "./app.js";
import { addressIsPublic, braveEngine, createCrawler, createSearch, createSearchRoutes, isPublicUrl, searxngEngine, yandexEngine } from "./search/search.mjs";

const pages = (async (url: string) =>
  url.endsWith("/robots.txt")
    ? new Response("", { status: 404 })
    : new Response(`<title>Doc</title><article>${"Public guidance on consent. ".repeat(20)}</article>`, { headers: { "content-type": "text/html" } })) as unknown as typeof fetch;

async function testApp({ milEnabled = false, connected = true } = {}) {
  const runtime = createMemoryRuntime();
  await seedReferenceData(runtime.repos, { demoMode: true });
  const search = connected
    ? createSearchRoutes({
        prefix: "/v1/search",
        search: createSearch({
          engines: [{ name: "test", search: async () => [{ title: "Doc", url: "https://doc.example/consent", snippet: "consent" }] }],
          fetch: pages,
          chat: async () => "Consent must be recorded [1].",
        }),
      })
    : null;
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
    search,
  });
}

const H = { authorization: "Bearer dev-operator", "content-type": "application/json" }; // demo seed actor
const ask = (app: Awaited<ReturnType<typeof testApp>>, text: string) => app.request("/v1/search", { method: "POST", headers: H, body: JSON.stringify({ text }) });

describe("@search", () => {
  it("needs a signed-in actor", async () => {
    const app = await testApp();
    expect((await app.request("/v1/search", { method: "POST", body: "{}" })).status).toBe(401);
  });

  it("answers with numbered sources", async () => {
    const r = await (await ask(await testApp(), "@search what does consent need?")).json();
    expect(r.mention).toBe(true);
    expect(r.answer).toBe("Consent must be recorded [1].");
    expect(r.sources[0].url).toBe("https://doc.example/consent");
  });

  it("is off when not configured and on MIL deployments", async () => {
    expect((await ask(await testApp({ connected: false }), "@search x")).status).toBe(503);
    expect((await ask(await testApp({ milEnabled: true }), "@search x")).status).toBe(403);
  });
});

describe("@search page fetching stays off the internal network", () => {
  it("refuses internal names by their text", () => {
    for (const url of ["http://localhost./x", "http://openbao/", "http://metadata/computeMetadata", "http://10.0.0.5/", "http://[::1]/", "http://2130706433/"]) {
      expect(isPublicUrl(url), url).toBe(false);
    }
    expect(isPublicUrl("https://doc.example/consent")).toBe(true);
    expect([addressIsPublic("169.254.169.254"), addressIsPublic("10.1.2.3"), addressIsPublic("::1"), addressIsPublic("93.184.216.34")]).toEqual([false, false, false, true]);
  });

  it("refuses special-purpose IPv4 blocks and IPv6 forms that tunnel an IPv4 address", () => {
    for (const address of ["192.0.0.8", "192.0.2.10", "198.18.0.1", "198.19.255.254", "198.51.100.7", "203.0.113.9", "2002:a00:1::1", "2002:7f00:1::", "2001:0:4136:e378::1", "2001::1", "2001:db8::1"]) {
      expect(addressIsPublic(address), address).toBe(false);
    }
    expect(isPublicUrl("http://[2002:7f00:1::]/")).toBe(false);
    expect(isPublicUrl("http://198.18.0.1/")).toBe(false);
    // Neighbours of those blocks are ordinary public addresses.
    for (const address of ["192.0.1.1", "198.17.0.1", "198.20.0.1", "198.51.101.1", "203.0.114.1", "2001:4860:4860::8888", "2a00:1450:4010::65"]) {
      expect(addressIsPublic(address), address).toBe(true);
    }
  });

  it("refuses a public-looking name that resolves inward, on every redirect hop, and never follows robots.txt redirects", async () => {
    const asked: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      asked.push(`${url} ${init?.redirect ?? ""}`);
      if (url.endsWith("/robots.txt")) return new Response("", { status: 302, headers: { location: "http://inward.example/robots.txt" } });
      if (url.startsWith("https://outer.example/")) return new Response("", { status: 302, headers: { location: "http://inward.example/latest/meta-data/" } });
      return new Response("<title>Doc</title><article>public text</article>", { headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch;
    const resolve = async (host: string) => (host === "inward.example" ? ["169.254.169.254"] : ["93.184.216.34"]);
    const crawl = createCrawler({ fetch: fetchImpl, resolve });
    expect(await crawl("https://outer.example/page")).toBeNull();
    expect(asked.some((line) => line.startsWith("http://inward.example/latest"))).toBe(false);
    expect(asked.filter((line) => line.includes("/robots.txt")).every((line) => line.endsWith("manual"))).toBe(true);
    expect((await crawl("https://public.example/doc"))?.title).toBe("Doc");
  });
});

describe("@search engine replies", () => {
  const reply = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "application/json" } });
  const engineFetch = (body: string, status = 200) => {
    const seen: RequestInit[] = [];
    const f = (async (_url: string, init: RequestInit) => {
      seen.push(init);
      return reply(body, status);
    }) as unknown as typeof fetch;
    return { f, seen };
  };

  it("refuses non-object replies and non-list results as the engine's own failure", async () => {
    const fails = (p: Promise<unknown>) => p.then(() => "ok", (e: Error) => e.name);
    for (const body of ["null", "[]", "<html>blocked</html>"]) {
      expect(await fails(searxngEngine({ url: "https://searx.example", fetch: engineFetch(body).f }).search("q"))).toBe("SearchError");
      expect(await fails(braveEngine({ apiKey: "k", fetch: engineFetch(body).f }).search("q"))).toBe("SearchError");
    }
    expect(await fails(searxngEngine({ url: "https://searx.example", fetch: engineFetch('{"results":"oops"}').f }).search("q"))).toBe("SearchError");
    expect(await fails(braveEngine({ apiKey: "k", fetch: engineFetch('{"web":{"results":{"a":1}}}').f }).search("q"))).toBe("SearchError");
  });

  it("keeps only entries with a string URL and text fields", async () => {
    const body = JSON.stringify({ results: [null, 7, { url: 3 }, { title: { x: 1 }, url: "https://a.example/", content: ["x"] }, { title: "<b>T</b>", url: "https://b.example/", content: "s" }] });
    const out = await searxngEngine({ url: "https://searx.example", fetch: engineFetch(body).f }).search("q");
    expect(out).toEqual([
      { title: "", url: "https://a.example/", snippet: "" },
      { title: "T", url: "https://b.example/", snippet: "s" },
    ]);
    expect(await braveEngine({ apiKey: "k", fetch: engineFetch("{}").f }).search("q")).toEqual([]);
  });

  it("refuses Yandex rawData that isn't base64 text, and keyed engines don't follow redirects", async () => {
    for (const body of ['{"rawData":"%%%"}', '{"rawData":5}']) {
      await expect(yandexEngine({ apiKey: "k", folderId: "f", fetch: engineFetch(body).f }).search("q")).rejects.toMatchObject({ name: "SearchError" });
    }
    expect(await yandexEngine({ apiKey: "k", folderId: "f", fetch: engineFetch("{}").f }).search("q")).toEqual([]);
    const y = engineFetch("{}");
    await yandexEngine({ apiKey: "k", folderId: "f", fetch: y.f }).search("q");
    const b = engineFetch("{}");
    await braveEngine({ apiKey: "k", fetch: b.f }).search("q");
    expect(y.seen[0]?.redirect).toBe("error");
    expect(b.seen[0]?.redirect).toBe("error");
  });
});

describe("@search reply bodies and robots.txt", () => {
  const resolve = async () => ["93.184.216.34"];
  /** Headers at once, then one chunk and silence: the body never ends unless the request is aborted. */
  const dripping = (init: RequestInit | undefined, type: string) => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(type === "application/json" ? '{"results":[' : "<title>Slow</title>"));
        init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
      },
    });
    return new Response(stream, { headers: { "content-type": type } });
  };

  it("cuts off a page or engine reply that sends headers and then drips the body", async () => {
    const pageFetch = (async (url: string, init?: RequestInit) =>
      url.endsWith("/robots.txt") ? new Response("", { status: 404 }) : dripping(init, "text/html")) as unknown as typeof fetch;
    const started = Date.now();
    expect(await createCrawler({ fetch: pageFetch, resolve, timeoutMs: 150 })("https://slow.example/doc")).toBeNull();
    const engineFetch = (async (_url: string, init?: RequestInit) => dripping(init, "application/json")) as unknown as typeof fetch;
    await expect(searxngEngine({ url: "https://searx.example", fetch: engineFetch, timeoutMs: 150 }).search("q")).rejects.toBeDefined();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("refuses an engine reply larger than the JSON cap", async () => {
    const huge = `{"results":[],"pad":"${"x".repeat(4_100_000)}"}`;
    const f = (async () => new Response(huge, { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    await expect(searxngEngine({ url: "https://searx.example", fetch: f }).search("q")).rejects.toMatchObject({ name: "SearchError" });
  });

  it("does not cache a robots.txt that failed: the site is skipped for now and its rules are read next time", async () => {
    let robots: Response | Error = new Response("", { status: 503 });
    const robotsAsks: string[] = [];
    const fetchImpl = (async (url: string) => {
      if (url.endsWith("/robots.txt")) {
        robotsAsks.push(url);
        if (robots instanceof Error) throw robots;
        return robots;
      }
      return new Response("<title>Doc</title><article>public text</article>", { headers: { "content-type": "text/html" } });
    }) as unknown as typeof fetch;
    const crawl = createCrawler({ fetch: fetchImpl, resolve });
    expect(await crawl("https://site.example/private/a")).toBeNull();
    robots = new TypeError("fetch failed");
    expect(await crawl("https://site.example/private/a")).toBeNull();
    robots = new Response("User-agent: *\nDisallow: /private/\n", { headers: { "content-type": "text/plain" } });
    expect(await crawl("https://site.example/private/a")).toBeNull();
    expect((await crawl("https://site.example/public/a"))?.title).toBe("Doc");
    // The successful read is cached: three failed or first reads, then none.
    expect(robotsAsks).toHaveLength(3);
  });
});

describe("@search engine fallback", () => {
  it("names the engine that answered, and logs a failed engine by name and error kind only", async () => {
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (line: string) => void warned.push(String(line));
    try {
      const search = createSearch({
        engines: [
          { name: "first", search: async () => { throw new TypeError("fetch failed https://user:secret@searx.internal/"); } },
          { name: "second", search: async () => [] },
        ],
        fetch: pages,
        chat: null,
      });
      const result = await search.ask("anything");
      expect(result.engine).toBe("second");
      expect(result.sources).toEqual([]);
      expect(warned).toHaveLength(1);
      expect(JSON.parse(warned[0])).toEqual({ level: "warn", msg: "search engine failed", engine: "first", error: "TypeError" });
      expect(warned[0]).not.toContain("secret");
    } finally {
      console.warn = warn;
    }
  });
});
