// Google AI (Gemini API free tier, Google AI Studio key) provider with "auto/best" model choice.
// Key: GEMINI_API_KEY (or GOOGLE_API_KEY), from an AI Studio project on theinfinitumcorp@gmail.com.
// Server side only. Never send face, biometric or end-to-end-encrypted content here.
//
// Not served in Russia: a 400 "User location is not supported" cools the Google host for 1 hour
// and the caller falls through to its other providers. No proxying around the geo-block.

const BASE = "https://generativelanguage.googleapis.com/v1beta";
const LIST_TTL_MS = 6 * 60 * 60 * 1000;
const GEO_COOL_MS = 60 * 60 * 1000;
const DEFAULT_COOL_MS = 60 * 1000;
const STATIC_FALLBACK = ["gemini-flash-latest", "gemini-flash-lite-latest"];
const EXCLUDE = /embed|tts|image|audio|live|robotics|computer-use|imagen|veo|aqa|learnlm/i;

export class GoogleAiError extends Error {
  constructor(message, status, kind = "error") {
    super(message);
    this.name = "GoogleAiError";
    this.status = status;
    this.kind = kind;
  }
}

function family(id) {
  if (/flash-lite/i.test(id)) return "flash-lite";
  if (/flash/i.test(id)) return "flash";
  if (/pro/i.test(id)) return "pro";
  if (/gemma/i.test(id)) return "gemma";
  return null;
}

function version(id) {
  const m = /(?:gemini|gemma)-(\d+(?:\.\d+)?)/i.exec(id);
  return m ? Number(m[1]) : 0;
}

function size(id) {
  const m = /(\d+)b\b/i.exec(id);
  return m ? Number(m[1]) : 0;
}

const stable = (id) => !/preview|exp|latest/i.test(id);

function rank(ids, order) {
  const out = [];
  for (const fam of order) {
    const group = ids
      .filter((id) => family(id) === fam)
      .sort((a, b) => version(b) - version(a) || Number(stable(b)) - Number(stable(a)) || size(b) - size(a) || a.localeCompare(b));
    out.push(...group);
  }
  return out;
}

/** Ranks model ids into { smart, fast } lists. Pure; exported for tests. */
export function rankModels(models) {
  const ids = (models || [])
    .filter((m) => m && typeof m.name === "string" && (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => m.name.replace(/^models\//, ""))
    .filter((id) => !EXCLUDE.test(id) && family(id));
  return {
    smart: rank(ids, ["pro", "flash", "gemma"]),
    fast: rank(ids, ["flash-lite", "flash", "gemma"]),
  };
}

export function geminiKey(env = globalThis.process?.env ?? {}) {
  return env.GEMINI_API_KEY || env.GOOGLE_API_KEY || "";
}

/**
 * @param {{ apiKey: string, fetch?: typeof fetch, env?: Record<string,string|undefined>, timeoutMs?: number, now?: () => number }} o
 */
export function createGoogleAi({ apiKey, fetch: fetchImpl, env = globalThis.process?.env ?? {}, timeoutMs = 30_000, now = Date.now } = {}) {
  if (!apiKey) throw new Error("GEMINI_API_KEY is not set");
  const doFetch = fetchImpl ?? globalThis.fetch;
  const cool = new Map(); // model -> until
  let hostCoolUntil = 0;
  let cache = null; // { at, smart, fast }

  const timed = (url, init, signal) => {
    const t = AbortSignal.timeout(timeoutMs);
    return doFetch(url, { ...init, signal: signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, t]) : t });
  };

  async function lists(signal) {
    if (env.GEMINI_SMART_MODEL || env.GEMINI_FAST_MODEL) {
      const pinned = (v) => (v ? [v] : null);
      const base = await autoLists(signal);
      return {
        smart: [...(pinned(env.GEMINI_SMART_MODEL) || []), ...base.smart],
        fast: [...(pinned(env.GEMINI_FAST_MODEL) || []), ...base.fast],
      };
    }
    return autoLists(signal);
  }

  async function autoLists(signal) {
    if (cache && now() - cache.at < LIST_TTL_MS) return cache;
    let ranked = null;
    try {
      const res = await timed(`${BASE}/models?pageSize=200`, { headers: { "x-goog-api-key": apiKey } }, signal);
      if (res.ok) {
        const body = await res.json().catch(() => null);
        const r = rankModels(body?.models);
        if (r.smart.length || r.fast.length) ranked = r;
      } else if (res.status === 400) {
        const text = await res.text().catch(() => "");
        if (/location is not supported/i.test(text)) hostCoolUntil = now() + GEO_COOL_MS;
      }
    } catch {
      /* fall through to fallback */
    }
    if (!ranked) {
      let list = STATIC_FALLBACK;
      try {
        if (env.GEMINI_MODELS_JSON) {
          const p = JSON.parse(env.GEMINI_MODELS_JSON);
          if (Array.isArray(p) && p.length && p.every((x) => typeof x === "string")) list = p;
        }
      } catch {
        /* keep static */
      }
      // Do not cache a failed list for long.
      return { at: now() - LIST_TTL_MS + 60_000, smart: list, fast: list };
    }
    cache = { at: now(), ...ranked };
    return cache;
  }

  function coolFor(res, text) {
    const ra = Number(res.headers?.get?.("retry-after"));
    if (res.status === 400 && /location is not supported/i.test(text)) return { host: true, ms: GEO_COOL_MS };
    return { host: false, ms: Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 3_600_000) : DEFAULT_COOL_MS };
  }

  return {
    available: () => now() >= hostCoolUntil,

    /** Ranked model ids for a tier ("smart" | "fast"), cooled ones last-removed. */
    async models(tier = "smart", { signal } = {}) {
      const l = await lists(signal);
      return [...new Set(tier === "fast" ? l.fast : l.smart)];
    },

    /**
     * OpenAI-style chat completion body in, parsed JSON (or the raw Response when stream:true) out.
     * Tries each ranked model; throws GoogleAiError(kind "failover") when Google can't answer so the
     * caller falls through to its other providers.
     */
    async chat(body, { tier = "smart", signal } = {}) {
      if (now() < hostCoolUntil) throw new GoogleAiError("Google AI is not available from here.", 503, "failover");
      const candidates = (await this.models(tier, { signal })).filter((m) => now() >= (cool.get(m) || 0));
      if (!candidates.length) throw new GoogleAiError("Every Google model is cooling down.", 429, "failover");
      let last = null;
      for (const model of candidates) {
        let res;
        try {
          res = await timed(
            `${BASE}/openai/chat/completions`,
            { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` }, body: JSON.stringify({ ...body, model }) },
            signal,
          );
        } catch (err) {
          if (signal?.aborted) throw err;
          cool.set(model, now() + DEFAULT_COOL_MS);
          last = new GoogleAiError("Couldn't reach Google AI.", 502, "failover");
          continue;
        }
        if (res.ok) return body.stream ? res : res.json();
        const text = await res.text().catch(() => "");
        if ([400, 403, 404, 429].includes(res.status) || res.status >= 500) {
          const c = coolFor(res, text);
          if (c.host) {
            hostCoolUntil = now() + c.ms;
            throw new GoogleAiError("Google AI does not serve this location.", 503, "failover");
          }
          if (res.status === 400) throw new GoogleAiError("Google AI rejected the request.", 400, "failover");
          cool.set(model, now() + c.ms);
          last = new GoogleAiError(`Google AI returned ${res.status}.`, res.status, "failover");
          continue;
        }
        throw new GoogleAiError(`Google AI returned ${res.status}.`, res.status, "failover");
      }
      throw last || new GoogleAiError("Google AI failed.", 502, "failover");
    },
  };
}

/** null when no key is set. */
export function googleAiFromEnv(env = globalThis.process?.env ?? {}, options = {}) {
  const apiKey = geminiKey(env);
  return apiKey ? createGoogleAi({ apiKey, env, ...options }) : null;
}

/**
 * Wraps the Google provider as a (messages, {signal}) => text caller with a fallback chain.
 * Falls through to `fallback` on any Google failure.
 */
export function googleFirstChat(google, fallback, { tier = "fast", temperature = 0.2, maxTokens = 1200 } = {}) {
  if (!google) return fallback || null;
  return async function chat(messages, { signal } = {}) {
    try {
      const body = await google.chat({ messages, temperature, max_tokens: maxTokens, stream: false }, { tier, signal });
      const c = body?.choices?.[0]?.message?.content;
      const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text || "").join("") : "";
      if (text.trim()) return text;
    } catch (err) {
      if (signal?.aborted) throw err;
    }
    if (!fallback) throw new GoogleAiError("No answer model is available.", 502);
    return fallback(messages, { signal });
  };
}
