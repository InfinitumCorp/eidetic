// Pluggable LLM registry: any provider can be added by configuration (AI_PROVIDERS_JSON /
// AI_PROVIDERS_FILE), no code change. See README "Add any LLM". Server side only.
import { createGoogleAi, googleFirstChat } from "../google-ai/google-ai.mjs";
import { loadProviderEntries } from "./config.mjs";
import { callModel, discoverModels, ProviderError } from "./adapters.mjs";

export { loadProviderEntries, validateEntry } from "./config.mjs";
export { ProviderError } from "./adapters.mjs";

const LIST_TTL_MS = 6 * 60 * 60 * 1000;

/** A provider for one validated entry: { name, priority, chat(messages, { tier, signal }) => text }. */
export function createCustomProvider(entry, env = globalThis.process?.env ?? {}, { fetch: fetchImpl, now = Date.now, timeoutMs } = {}) {
  const doFetch = fetchImpl ?? globalThis.fetch;
  const key = entry.apiKeyEnv ? env[entry.apiKeyEnv] || "" : "";
  if (entry.kind === "gemini") {
    if (!key && !env.GEMINI_API_KEY && !env.GOOGLE_API_KEY) return null;
    const g = createGoogleAi({ apiKey: key || env.GEMINI_API_KEY || env.GOOGLE_API_KEY, fetch: doFetch, env: {}, now });
    return { name: entry.name, priority: entry.priority, chat: googleFirstChat(g, null, { tier: "fast" }) };
  }
  if (entry.apiKeyEnv && !key) return null; // key not set on this host: provider is simply absent
  const cool = new Map();
  let cache = null;
  async function modelsFor(tier, signal) {
    const want = tier === "fast" ? entry.fast : entry.smart;
    if (Array.isArray(want)) return want;
    if (!cache || now() - cache.at > LIST_TTL_MS) cache = { at: now(), ids: await discoverModels(entry, { key, fetch: doFetch, signal }) };
    return cache.ids;
  }
  return {
    name: entry.name,
    priority: entry.priority,
    async chat(messages, { tier = "fast", signal, temperature, maxTokens } = {}) {
      const ids = (await modelsFor(tier, signal)).filter((m) => now() >= (cool.get(m) || 0));
      if (!ids.length) throw new ProviderError(`${entry.name}: no model available`);
      let last = null;
      for (const model of ids) {
        try {
          return await callModel(entry, model, messages, { key, fetch: doFetch, signal, timeoutMs, temperature, maxTokens });
        } catch (err) {
          if (signal?.aborted) throw err;
          cool.set(model, now() + (err.coolMs ?? 60_000));
          last = err;
        }
      }
      throw last;
    },
  };
}

const ALIASES = { omniroute: "default", ai: "default", openai: "default" };

/**
 * Orders providers: lower priority first (Google 10, the AI_BASE_URL/OmniRoute default 100, custom
 * entries 50 unless set). Names in AI_PROVIDER_ORDER go first, in that order.
 */
export function orderProviders(providers, env = {}) {
  const wanted = String(env.AI_PROVIDER_ORDER || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean).map((x) => ALIASES[x] || x);
  const rank = (p) => { const i = wanted.indexOf(p.name); return i === -1 ? wanted.length : i; };
  return providers.map((p, i) => ({ p, i })).sort((a, b) => rank(a.p) - rank(b.p) || a.p.priority - b.p.priority || a.i - b.i).map((x) => x.p);
}

/**
 * Builds one (messages, { signal }) => text caller from providers, failing over in order.
 * Returns null when there are none.
 */
export function chainProviders(providers, { tier = "fast", warn } = {}) {
  if (!providers.length) return null;
  return async function chat(messages, { signal } = {}) {
    let last = null;
    for (const p of providers) {
      try {
        const out = await p.chat(messages, { tier, signal });
        if (typeof out === "string" && out.trim()) return out;
      } catch (err) {
        if (signal?.aborted) throw err;
        last = err;
        warn?.(`AI provider ${p.name} failed over (${err?.status ?? "error"})`);
      }
    }
    throw last || new ProviderError("No answer model is available.");
  };
}

/** Custom providers from the environment (bad entries skipped with one warning each). */
export function customProvidersFromEnv(env, { fetch, readFile, warn = globalThis.console?.warn?.bind(globalThis.console) } = {}) {
  const { entries } = loadProviderEntries(env, { readFile, warn });
  return entries.map((e) => createCustomProvider(e, env, { fetch })).filter(Boolean);
}
