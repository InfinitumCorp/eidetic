// © Infinitum Corporation®. All rights reserved.
// @search on the ei·det·ic API: actor sign-in, a fake search engine and model, and the MIL exclusion.

import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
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

describe("@search page fetching is bounded", () => {
  // A real server and the real fetch: only the public-looking host name is rewritten to reach it.
  async function withSite(handler: (path: string, res: ServerResponse) => void, run: (crawl: ReturnType<typeof createCrawler>) => Promise<void>) {
    const server = createServer((req, res) => handler(req.url ?? "/", res));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const fetchImpl = ((url: string, init?: RequestInit) => fetch(url.replace("https://site.example", local), init)) as typeof fetch;
    try {
      await run(createCrawler({ fetch: fetchImpl, timeoutMs: 300 }));
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  }

  const noRobots = (res: ServerResponse) => res.writeHead(404).end();

  it("gives up on a page whose body never finishes", async () => {
    await withSite(
      (path, res) => {
        if (path === "/robots.txt") return void noRobots(res);
        res.writeHead(200, { "content-type": "text/html" });
        res.write("<title>Slow</title>");
      },
      async (crawl) => {
        expect(await crawl("https://site.example/page")).toBeNull();
      },
    );
  }, 5_000);

  it("gives up on a robots.txt that never finishes, and still reads the page", async () => {
    await withSite(
      (path, res) => {
        res.writeHead(200, { "content-type": path === "/robots.txt" ? "text/plain" : "text/html" });
        if (path === "/robots.txt") return void res.write("User-agent: *\n");
        res.end("<title>Doc</title><article>public text</article>");
      },
      async (crawl) => {
        expect((await crawl("https://site.example/page"))?.title).toBe("Doc");
      },
    );
  }, 8_000);

  it("stops reading an oversized robots.txt and applies the rules from its start", async () => {
    let sent = 0;
    await withSite(
      (path, res) => {
        if (path !== "/robots.txt") return void res.writeHead(200, { "content-type": "text/html" }).end("<title>Doc</title>");
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("User-agent: *\nDisallow: /private\n");
        const filler = "# filler\n".repeat(8_000);
        // Never ends: only a reader that stops at its cap gets an answer.
        const push = () => {
          while (!res.destroyed && sent < 50_000_000) {
            sent += filler.length;
            if (!res.write(filler)) return void res.once("drain", push);
          }
        };
        push();
      },
      async (crawl) => {
        expect(await crawl("https://site.example/private/a")).toBeNull();
        expect(sent).toBeLessThan(20_000_000);
      },
    );
  }, 8_000);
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
