// Adapters between the repo's neutral chat format ([{ role, content }] in, text out) and each
// provider kind's wire format. Keys come from env at call time and are never logged.

export class ProviderError extends Error {
  constructor(message, status = 502, coolMs = 60_000) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.coolMs = coolMs;
  }
}

const text = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text || "").join("") : "");
const NON_CHAT = /embed|tts|whisper|transcribe|moderation|image|dall-e|audio|realtime|rerank|speech|vision-only/i;
const THOUGHT = /^\s*<(thought|think)>[\s\S]*?<\/\1>\s*/i;

function coolFor(res) {
  const ra = Number(res.headers?.get?.("retry-after"));
  if (res.status === 401 || res.status === 403) return 3_600_000;
  return Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 3_600_000) : 60_000;
}

/** Each adapter: { headers(key), url, listUrl, body(model, messages, o), parse(json), parseModels(json) }. */
export const ADAPTERS = {
  openai: {
    url: (e) => `${e.baseUrl}/chat/completions`,
    listUrl: (e) => `${e.baseUrl}/models`,
    headers: (e, key) => ({ "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...e.headers }),
    body: (e, model, messages, o) => ({ model, messages, temperature: o.temperature, max_tokens: o.maxTokens, stream: false }),
    parse: (j) => text(j?.choices?.[0]?.message?.content).replace(THOUGHT, ""),
    parseModels: (j) => (j?.data || []).map((m) => m?.id),
  },
  anthropic: {
    url: (e) => `${e.baseUrl}/messages`,
    listUrl: (e) => `${e.baseUrl}/models`,
    headers: (e, key) => ({ "content-type": "application/json", "anthropic-version": e.anthropicVersion, ...(key ? { "x-api-key": key } : {}), ...e.headers }),
    body: (e, model, messages, o) => {
      const system = messages.filter((m) => m.role === "system").map((m) => text(m.content)).join("\n\n");
      const rest = messages.filter((m) => m.role !== "system").map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: text(m.content) }));
      return { model, max_tokens: o.maxTokens, temperature: o.temperature, ...(system ? { system } : {}), messages: rest };
    },
    parse: (j) => (j?.content || []).filter((b) => b?.type === "text").map((b) => b.text).join(""),
    parseModels: (j) => (j?.data || []).map((m) => m?.id),
  },
};

/** One request to one model. Returns text; throws ProviderError(coolMs) on any failure. */
export async function callModel(entry, model, messages, { key, fetch, signal, timeoutMs = 60_000, temperature = 0.2, maxTokens }) {
  const a = ADAPTERS[entry.kind];
  const t = AbortSignal.timeout(timeoutMs);
  let res;
  try {
    res = await fetch(a.url(entry), {
      method: "POST",
      headers: a.headers(entry, key),
      body: JSON.stringify(a.body(entry, model, messages, { temperature, maxTokens: maxTokens || entry.maxTokens })),
      signal: signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, t]) : t,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new ProviderError(`${entry.name}: could not reach the provider`);
  }
  if (!res.ok) throw new ProviderError(`${entry.name}: HTTP ${res.status}`, res.status, coolFor(res));
  const out = a.parse(await res.json().catch(() => null));
  if (!out.trim()) throw new ProviderError(`${entry.name}: empty answer`);
  return out;
}

/** Discovers chat models from the provider's GET /models. [] when it has none or fails. */
export async function discoverModels(entry, { key, fetch, signal, timeoutMs = 15_000 }) {
  const a = ADAPTERS[entry.kind];
  try {
    const res = await fetch(a.listUrl(entry), { headers: a.headers(entry, key), signal: signal ?? AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return [];
    return a.parseModels(await res.json()).filter((id) => typeof id === "string" && id && !NON_CHAT.test(id));
  } catch {
    return [];
  }
}
