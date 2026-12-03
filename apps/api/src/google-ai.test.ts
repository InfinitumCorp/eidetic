import { describe, expect, it } from "vitest";
import { createGoogleAi, googleAiFromEnv, rankModels } from "./google-ai/google-ai.mjs";
import { chatFromEnv } from "./search/search.mjs";

const gen = ["generateContent"];
const LIST = {
  models: [
    { name: "models/gemini-2.5-pro", supportedGenerationMethods: gen },
    { name: "models/gemini-3-pro-preview", supportedGenerationMethods: gen },
    { name: "models/gemini-2.5-flash", supportedGenerationMethods: gen },
    { name: "models/gemini-2.5-flash-lite", supportedGenerationMethods: gen },
    { name: "models/gemini-2.5-flash-preview-tts", supportedGenerationMethods: gen },
    { name: "models/gemini-embedding-001", supportedGenerationMethods: ["embedContent"] },
    { name: "models/gemma-3-27b-it", supportedGenerationMethods: gen },
    { name: "models/gemma-3-4b-it", supportedGenerationMethods: gen },
  ],
};
const ok = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
const answer = { choices: [{ message: { content: "hi" } }] };

describe("google ai", () => {
  it("ranks smart and fast tiers", () => {
    const r = rankModels(LIST.models);
    expect(r.smart.slice(0, 3)).toEqual(["gemini-3-pro-preview", "gemini-2.5-pro", "gemini-2.5-flash"]);
    expect(r.smart.at(-2)).toBe("gemma-3-27b-it");
    expect(r.fast[0]).toBe("gemini-2.5-flash-lite");
    expect(r.fast.some((m) => /tts|embedding/.test(m))).toBe(false);
  });

  it("is absent without a key", () => {
    expect(googleAiFromEnv({})).toBeNull();
    expect(chatFromEnv({ SEARCH_ANSWERS: "on" })).toBeNull();
  });

  it("fails over on 429 to the next model", async () => {
    const used: string[] = [];
    const fetch = (async (url: string, init: any) => {
      if (String(url).endsWith("/models?pageSize=200")) return ok(LIST);
      const model = JSON.parse(init.body).model;
      used.push(model);
      return used.length === 1 ? new Response("quota", { status: 429, headers: { "retry-after": "30" } }) : ok(answer);
    }) as unknown as typeof globalThis.fetch;
    const g = createGoogleAi({ apiKey: "k", fetch, env: {} });
    const out = await g.chat({ messages: [] }, { tier: "fast" });
    expect(out.choices[0].message.content).toBe("hi");
    expect(used).toEqual(["gemini-2.5-flash-lite", "gemini-2.5-flash"]);
  });

  it("treats a geo-block as failover and cools the host", async () => {
    let calls = 0;
    const fetch = (async (url: string) => {
      if (String(url).includes("/models")) return ok(LIST);
      calls++;
      return new Response("User location is not supported for the API use.", { status: 400 });
    }) as unknown as typeof globalThis.fetch;
    const g = createGoogleAi({ apiKey: "k", fetch, env: {} });
    await expect(g.chat({ messages: [] })).rejects.toMatchObject({ kind: "failover" });
    await expect(g.chat({ messages: [] })).rejects.toMatchObject({ kind: "failover" });
    expect(calls).toBe(1);
    expect(g.available()).toBe(false);
  });

  it("goes first in search answers and falls back to the existing provider", async () => {
    const urls: string[] = [];
    const fetch = (async (url: string) => {
      urls.push(String(url));
      if (String(url).includes("generativelanguage") && String(url).includes("/models")) return ok(LIST);
      if (String(url).includes("generativelanguage")) return new Response("x", { status: 503 });
      return ok(answer);
    }) as unknown as typeof globalThis.fetch;
    const chat = chatFromEnv({ GEMINI_API_KEY: "k", AI_BASE_URL: "https://ai.example/v1" }, { fetch })!;
    expect(await chat([{ role: "user", content: "q" }])).toBe("hi");
    expect(urls.some((u) => u.startsWith("https://ai.example/v1/chat/completions"))).toBe(true);
    expect(urls[0]).toContain("generativelanguage");
  });

  it("uses the static fallback list when the list call fails", async () => {
    const fetch = (async () => new Response("no", { status: 500 })) as unknown as typeof globalThis.fetch;
    const g = createGoogleAi({ apiKey: "k", fetch, env: {} });
    expect(await g.models("smart")).toEqual(["gemini-flash-latest", "gemini-flash-lite-latest"]);
  });
});
