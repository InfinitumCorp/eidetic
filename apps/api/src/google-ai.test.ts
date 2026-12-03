import { describe, expect, it } from "vitest";
import { createGoogleAi, googleAiFromEnv, rankModels, stripThought, stripThoughtStream } from "./google-ai/google-ai.mjs";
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
const LIVE = {
  models: [
    "gemini-pro-latest", "gemini-3.1-pro-preview", "gemini-flash-latest", "gemini-3.8-flash", "gemini-4-hydrogen",
    "gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemma-4-31b-it", "gemma-4-26b-a4b-it",
    "gemini-3.5-flash-tts", "gemini-3-pro-image", "nano-banana-pro", "lyria-3", "gemini-omni-flash", "gemini-3-flash-transcribe",
    "gemini-robotics-er", "gemini-2.5-computer-use", "gemini-antigravity-1", "deep-research-pro", "gemini-3-pro-customtools",
    "gemini-embedding-001", "gemini-3-flash-live", "gemini-3-flash-audio",
  ].map((n) => ({ name: `models/${n}`, supportedGenerationMethods: gen })),
};
const ok = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
const answer = { choices: [{ message: { content: "hi" } }] };

describe("google ai", () => {
  it("ranks smart and fast tiers (new order) and filters non-chat models", () => {
    const r = rankModels(LIVE.models);
    expect(r.smart).toEqual(["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-flash-latest", "gemini-3.1-pro-preview", "gemini-pro-latest", "gemma-4-31b-it", "gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemma-4-26b-a4b-it"]);
    expect(r.fast).toEqual(["gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemma-4-26b-a4b-it", "gemma-4-31b-it", "gemini-3.8-flash", "gemini-flash-latest", "gemini-4-hydrogen"]);
    for (const m of [...r.smart, ...r.fast]) expect(m).not.toMatch(/tts|image|nano-banana|lyria|omni|transcribe|robotics|computer-use|antigravity|deep-research|customtools|embedding|live|audio/);
  });

  it("cools a zero-quota 429 for 24 hours, a 503 for about a minute", async () => {
    let t = 0;
    const used: string[] = [];
    const fetch = (async (url: string, init: any) => {
      if (String(url).endsWith("/models?pageSize=200")) return ok(LIVE);
      const model = JSON.parse(init.body).model;
      used.push(model);
      if (/pro/.test(model)) return new Response('{"error":{"message":"Quota exceeded, limit: 0, check your plan and billing details"}}', { status: 429 });
      if (/flash$|hydrogen|flash-latest/.test(model)) return new Response("high demand", { status: 503 });
      return ok(answer);
    }) as unknown as typeof globalThis.fetch;
    const g = createGoogleAi({ apiKey: "k", fetch, env: {}, now: () => t });
    expect((await g.chat({ messages: [] })).choices[0].message.content).toBe("hi");
    expect(used).toEqual(["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-flash-latest", "gemini-3.1-pro-preview", "gemini-pro-latest", "gemma-4-31b-it"]);
    used.length = 0;
    t = 61_000; // 503s are warm again, zero-quota Pro is not
    await g.chat({ messages: [] });
    expect(used.some((m) => /pro/.test(m))).toBe(false);
    expect(used[0]).toBe("gemini-4-hydrogen");
    used.length = 0;
    t = 25 * 3600_000;
    await g.chat({ messages: [] });
    expect(used.some((m) => /pro/.test(m))).toBe(true);
  });

  it("strips a leading Gemma thought block, whole and streamed", async () => {
    expect(stripThought("<thought>hmm\nok</thought>\nAnswer")).toBe("Answer");
    expect(stripThought("<think>x</think>Hi")).toBe("Hi");
    expect(stripThought("plain <thought>keep</thought>")).toBe("plain <thought>keep</thought>");
    const sse = ["<tho", "ught>plan", "</thought>", "Hel", "lo"].map((c) => `data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`).join("") + "data: [DONE]\n\n";
    const out = await stripThoughtStream(new Response(sse)).text();
    const text = out.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)).choices[0].delta.content).join("");
    expect(text).toBe("Hello");
    expect(out).toContain("[DONE]");
    const fetch = (async (url: string) => (String(url).includes("/models") ? ok(LIVE) : ok({ choices: [{ message: { content: "<thought>t</thought>Yes" } }] }))) as unknown as typeof globalThis.fetch;
    const g = createGoogleAi({ apiKey: "k", fetch, env: { GEMINI_SMART_MODEL: "gemma-4-31b-it" } });
    expect((await g.chat({ messages: [] })).choices[0].message.content).toBe("Yes");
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
