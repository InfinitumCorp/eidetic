import { describe, expect, it } from "vitest";
import { createCustomProvider, loadProviderEntries, orderProviders, validateEntry } from "./ai-providers/ai-providers.mjs";
import { chatFromEnv } from "./search/search.mjs";

const mistral = { name: "mistral", kind: "openai", baseUrl: "https://api.mistral.ai/v1", apiKeyEnv: "MISTRAL_API_KEY", smart: ["m-large"], fast: ["m-small"], priority: 20 };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const msgs: Array<{ role: "system" | "user" | "assistant"; content: string }> = [{ role: "system", content: "sys" }, { role: "user", content: "q" }];

describe("ai providers config", () => {
  it("parses and validates entries, skipping bad ones with one warning each", () => {
    const warnings: string[] = [];
    const env = { AI_PROVIDERS_JSON: JSON.stringify([mistral, { name: "x", kind: "nope" }, { ...mistral, name: "off", enabled: false }, "junk"]) };
    const { entries } = loadProviderEntries(env, { warn: (m) => warnings.push(m) });
    expect(entries.map((e) => e.name)).toEqual(["mistral"]);
    expect(warnings).toHaveLength(2);
    expect(loadProviderEntries({ AI_PROVIDERS_JSON: "{not json" }, { warn: (m) => warnings.push(m) }).entries).toEqual([]);
    expect(loadProviderEntries({ AI_PROVIDERS_FILE: "/p.json" }, { readFile: () => JSON.stringify([mistral]) }).entries).toHaveLength(1);
  });

  it("rejects literal keys and never echoes them", () => {
    const secret = "sk-live-abcdef123456";
    for (const bad of [{ ...mistral, apiKey: secret }, { ...mistral, apiKeyEnv: secret }, { ...mistral, headers: { Authorization: `Bearer ${secret}` } }, { ...mistral, headers: { "X-Api-Key": secret } }]) {
      let msg = "";
      try { validateEntry(bad); } catch (e: any) { msg = e.message; }
      expect(msg).not.toBe("");
      expect(msg).not.toContain(secret);
    }
    const warnings: string[] = [];
    loadProviderEntries({ AI_PROVIDERS_JSON: JSON.stringify([{ ...mistral, apiKey: secret }]) }, { warn: (m) => warnings.push(m) });
    expect(warnings.join()).not.toContain(secret);
  });

  it("orders by priority with Google first, and AI_PROVIDER_ORDER overrides", () => {
    const ps = [{ name: "default", priority: 100 }, { name: "mistral", priority: 20 }, { name: "google", priority: 10 }, { name: "groq", priority: 20 }];
    expect(orderProviders(ps).map((p) => p.name)).toEqual(["google", "mistral", "groq", "default"]);
    expect(orderProviders(ps, { AI_PROVIDER_ORDER: "omniroute,groq" }).map((p) => p.name)).toEqual(["default", "groq", "google", "mistral"]);
  });
});

describe("ai provider adapters", () => {
  it("openai kind: bearer key from env, model list, cooldown to next model", async () => {
    const seen: any[] = [];
    const fetch = (async (url: string, init: any) => {
      const b = JSON.parse(init.body);
      seen.push({ url, auth: init.headers.authorization, model: b.model });
      return b.model === "a" ? new Response("busy", { status: 503 }) : json({ choices: [{ message: { content: "<think>x</think>ok" } }] });
    }) as unknown as typeof globalThis.fetch;
    const p = createCustomProvider(validateEntry({ ...mistral, fast: ["a", "b"] }), { MISTRAL_API_KEY: "KEY1" }, { fetch })!;
    expect(await p.chat(msgs, { tier: "fast" })).toBe("ok");
    expect(seen.map((s) => s.model)).toEqual(["a", "b"]);
    expect(seen[0]).toMatchObject({ url: "https://api.mistral.ai/v1/chat/completions", auth: "Bearer KEY1" });
    await p.chat(msgs, { tier: "fast" });
    expect(seen.map((s) => s.model)).toEqual(["a", "b", "b"]);
  });

  it("is absent when its key env var is unset", () => {
    expect(createCustomProvider(validateEntry(mistral), {}, {})).toBeNull();
  });

  it("anthropic kind: x-api-key, version header, system split out, text joined", async () => {
    let sent: any;
    const fetch = (async (url: string, init: any) => {
      sent = { url, h: init.headers, b: JSON.parse(init.body) };
      return json({ content: [{ type: "text", text: "he" }, { type: "text", text: "llo" }] });
    }) as unknown as typeof globalThis.fetch;
    const e = validateEntry({ name: "claude", kind: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY", smart: ["c-1"], fast: ["c-1"] });
    const p = createCustomProvider(e, { ANTHROPIC_API_KEY: "AK" }, { fetch })!;
    expect(await p.chat(msgs)).toBe("hello");
    expect(sent.url).toBe("https://api.anthropic.com/v1/messages");
    expect(sent.h).toMatchObject({ "x-api-key": "AK", "anthropic-version": "2023-06-01" });
    expect(sent.b).toMatchObject({ model: "c-1", system: "sys", messages: [{ role: "user", content: "q" }] });
  });

  it("auto discovers chat models from GET /models (local Ollama, no key)", async () => {
    const used: string[] = [];
    const fetch = (async (url: string, init: any) => {
      if (String(url).endsWith("/models")) return json({ data: [{ id: "nomic-embed-text" }, { id: "llama3.2" }] });
      used.push(JSON.parse(init.body).model);
      return json({ choices: [{ message: { content: "yo" } }] });
    }) as unknown as typeof globalThis.fetch;
    const e = validateEntry({ name: "ollama", kind: "openai", baseUrl: "http://localhost:11434/v1", smart: "auto", fast: "auto" });
    expect(await createCustomProvider(e, {}, { fetch })!.chat(msgs)).toBe("yo");
    expect(used).toEqual(["llama3.2"]);
  });

  it("fails over from a custom provider to the next one", async () => {
    const urls: string[] = [];
    const fetch = (async (url: string) => {
      urls.push(String(url));
      return String(url).startsWith("https://api.mistral.ai") ? new Response("no", { status: 500 }) : json({ choices: [{ message: { content: "fallback" } }] });
    }) as unknown as typeof globalThis.fetch;
    const env = { AI_PROVIDERS_JSON: JSON.stringify([{ ...mistral, priority: 5 }]), MISTRAL_API_KEY: "K", AI_BASE_URL: "https://ai.example/v1" };
    const chat = chatFromEnv(env, { fetch })!;
    expect(await chat(msgs)).toBe("fallback");
    expect(urls[0]).toContain("api.mistral.ai");
    expect(urls.at(-1)).toBe("https://ai.example/v1/chat/completions");
  });
});
