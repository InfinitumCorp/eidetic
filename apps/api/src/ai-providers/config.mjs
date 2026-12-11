// Parses and validates AI_PROVIDERS_JSON / AI_PROVIDERS_FILE entries. Never logs or stores keys:
// an entry names the env var that holds its key (apiKeyEnv); a literal key is rejected.

export const KINDS = ["openai", "anthropic", "gemini"];
const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const KEY_FIELDS = /^(api[-_]?key|key|token|secret|password|authorization|bearer)$/i;
const SECRET_HEADERS = /^(authorization|x-api-key|api-key|x-goog-api-key|proxy-authorization|cookie)$/i;
const KNOWN = new Set(["name", "kind", "baseUrl", "apiKeyEnv", "smart", "fast", "priority", "headers", "enabled", "anthropicVersion", "maxTokens"]);

function models(v, field) {
  if (v === undefined || v === null) return "auto";
  if (v === "auto") return "auto";
  if (Array.isArray(v) && v.length && v.every((x) => typeof x === "string" && x.trim())) return v.map((x) => x.trim());
  throw new Error(`${field} must be "auto" or a non-empty list of model names`);
}

/** Validates one entry. Returns a normalised entry or throws an Error whose message never contains a key. */
export function validateEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("entry must be an object");
  for (const k of Object.keys(raw)) {
    if (KEY_FIELDS.test(k)) throw new Error(`"${k}" must not hold a literal key; put the key in an env var and name it with apiKeyEnv`);
    if (!KNOWN.has(k)) throw new Error(`unknown field "${k}"`);
  }
  const name = String(raw.name ?? "").toLowerCase();
  if (!NAME.test(name)) throw new Error("name must be 1-32 chars of a-z, 0-9, - or _");
  if (!KINDS.includes(raw.kind)) throw new Error(`kind must be one of ${KINDS.join(", ")}`);
  if (raw.apiKeyEnv !== undefined && !ENV_NAME.test(String(raw.apiKeyEnv))) throw new Error("apiKeyEnv must be the NAME of an env var, not a key");
  for (const h of Object.keys(raw.headers || {})) {
    if (SECRET_HEADERS.test(h)) throw new Error(`header "${h}" would carry a literal secret; use apiKeyEnv`);
  }
  let baseUrl = raw.baseUrl;
  if (raw.kind === "gemini") baseUrl = undefined;
  else if (baseUrl === undefined && raw.kind === "anthropic") baseUrl = "https://api.anthropic.com/v1";
  if (raw.kind !== "gemini") {
    let u;
    try { u = new URL(String(baseUrl)); } catch { throw new Error("baseUrl must be a URL"); }
    const local = ["localhost", "127.0.0.1", "[::1]", "host.containers.internal"].includes(u.hostname);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new Error("baseUrl must use https (http only for localhost)");
    if (u.username || u.password) throw new Error("baseUrl must not embed credentials");
    baseUrl = String(baseUrl).replace(/\/+$/, "");
  }
  const priority = raw.priority === undefined ? 50 : Number(raw.priority);
  if (!Number.isFinite(priority)) throw new Error("priority must be a number");
  return {
    name, kind: raw.kind, baseUrl, apiKeyEnv: raw.apiKeyEnv ? String(raw.apiKeyEnv) : undefined,
    smart: models(raw.smart, "smart"), fast: models(raw.fast, "fast"), priority,
    headers: { ...(raw.headers || {}) }, enabled: raw.enabled !== false,
    anthropicVersion: raw.anthropicVersion || "2023-06-01", maxTokens: Number(raw.maxTokens) || 1200,
  };
}

/**
 * Reads AI_PROVIDERS_JSON and/or the file named by AI_PROVIDERS_FILE. A bad entry is skipped with
 * one warning (returned, and passed to `warn`), never thrown. Duplicate names: the first wins.
 * @returns {{ entries: object[], warnings: string[] }}
 */
export function loadProviderEntries(env = globalThis.process?.env ?? {}, { readFile, warn } = {}) {
  const warnings = [];
  const note = (m) => { warnings.push(m); warn?.(m); };
  const lists = [];
  const parse = (label, text) => {
    try {
      const v = JSON.parse(text);
      if (!Array.isArray(v)) throw new Error("must be a JSON array");
      lists.push(v);
    } catch (err) {
      note(`AI providers: ${label} ignored (${err.message})`);
    }
  };
  if (env.AI_PROVIDERS_JSON && String(env.AI_PROVIDERS_JSON).trim()) parse("AI_PROVIDERS_JSON", env.AI_PROVIDERS_JSON);
  if (env.AI_PROVIDERS_FILE) {
    try {
      const rf = readFile ?? globalThis.process?.getBuiltinModule?.("node:fs")?.readFileSync;
      if (!rf) throw new Error("no file access here");
      parse("AI_PROVIDERS_FILE", rf(env.AI_PROVIDERS_FILE, "utf8"));
    } catch (err) {
      note(`AI providers: AI_PROVIDERS_FILE unreadable (${err.message})`);
    }
  }
  const entries = [];
  const seen = new Set();
  for (const [i, raw] of lists.flat().entries()) {
    try {
      const e = validateEntry(raw);
      if (!e.enabled) continue;
      if (seen.has(e.name)) throw new Error(`duplicate name "${e.name}"`);
      seen.add(e.name);
      entries.push(e);
    } catch (err) {
      note(`AI providers: entry ${i + 1}${raw?.name ? ` (${String(raw.name).slice(0, 32)})` : ""} skipped (${err.message})`);
    }
  }
  return { entries, warnings };
}
