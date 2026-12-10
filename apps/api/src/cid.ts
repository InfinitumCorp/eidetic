// © Infinitum Corporation®. All rights reserved.
//
// People sign in to the purpose and review desks with Cumulus ID (id.cumuluscloud.app).
// The desks send the Cumulus ID access token as a bearer. This module checks it at the
// issuer (GET /api/id/userinfo) and maps the Cumulus ID to one ei·det·ic™ role from config:
//
//   CID_ADMINS, CID_OPERATORS, CID_REVIEWERS, CID_AUDITORS   comma or space separated CIDs
//
// A verified Cumulus ID that is on none of those lists gets no role. CID_ISSUER is configurable
// so a mirror that loads in Russia can be used; CID_ISSUER_MIRROR is tried only when the main
// issuer cannot be reached.

import { createHash, randomUUID } from "node:crypto";
import { ROLES, type Actor, type Role } from "@eidetic/contracts";

export const DEFAULT_CID_ISSUER = "https://id.cumuluscloud.app";

export interface CidConfig {
  issuers: string[];
  roles: Map<string, Role>;
}

export interface CidProfile {
  cid: string;
  username?: string;
  email?: string;
  name?: string;
  handle?: string;
}

/**
 * A signed-in person, a known CID with no role, `{ unavailable }` when no issuer could answer (unreachable, failing or
 * throttling), or null for a token that is not valid. Only null means "sign in again".
 */
export type CidResult = { actor: Actor; profile: CidProfile } | { noRole: CidProfile } | { unavailable: true } | null;

const ROLE_ENV: Record<Role, string> = {
  admin: "CID_ADMINS",
  operator: "CID_OPERATORS",
  reviewer: "CID_REVIEWERS",
  auditor: "CID_AUDITORS",
};

const trimSlash = (value: string) => value.trim().replace(/\/+$/, "");

export function readCidConfig(env: NodeJS.ProcessEnv = process.env): CidConfig {
  const issuers = [env.CID_ISSUER?.trim() || DEFAULT_CID_ISSUER, env.CID_ISSUER_MIRROR?.trim() || ""]
    .filter(Boolean)
    .map(trimSlash);
  const roles = new Map<string, Role>();
  // Earlier roles win when one CID is listed twice, so admin beats the others.
  for (const role of ROLES) {
    for (const cid of (env[ROLE_ENV[role]] ?? "").split(/[\s,]+/)) {
      const key = cid.trim().toLowerCase();
      if (key && !roles.has(key)) roles.set(key, role);
    }
  }
  return { issuers: [...new Set(issuers)], roles };
}

export const cidActorId = (cid: string) => `cid:${cid.toLowerCase()}`;

/** One actor row per configured CID, so non-demo startups have somebody to seed. */
export function cidActorSeeds(config: CidConfig) {
  return [...config.roles].map(([cid, role]) => ({
    id: cidActorId(cid),
    displayName: cid,
    role,
    // Never used to sign in: CID actors authenticate at the issuer, not with a local token.
    token: `unusable-${randomUUID()}`,
  }));
}

interface Cached {
  result: CidResult;
  until: number;
}

export interface CidVerifierOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  cacheMs?: number;
  timeoutMs?: number;
  /** How long a token the issuer refused is refused without asking again. */
  rejectMs?: number;
  /**
   * Most issuer lookups running at once. Sign-in happens before the per-person request limit, so a flood of distinct
   * made-up tokens would otherwise start one issuer call each. Past the cap a new token is answered "unavailable"
   * (503 with Retry-After); signed-in sessions in the cache are not affected.
   */
  maxInFlight?: number;
}

/** The two token shapes the Cumulus ID issuer hands out: an opaque session token, or a JWT. */
const TOKEN_SHAPE = /^(?:[A-Za-z0-9_-]{20,200}|[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;

/** The `iss` of a JWT-shaped token, read without verifying it. Used only to route the token to its verifier. */
export function unverifiedIssuer(token: string): string | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { iss?: unknown };
    return typeof payload.iss === "string" ? payload.iss : null;
  } catch {
    return null;
  }
}

/** Longest profile string kept from the issuer; anything longer is dropped, not cut. */
const MAX_PROFILE_FIELD = 256;

/**
 * Only the known profile fields, each a non-empty string of sane length. The issuer's body is outside data: a number or
 * object in `username` would otherwise become an actor's display name, and unknown fields would ride along.
 */
export function readProfile(body: unknown): CidProfile | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const text = (value: unknown) => {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed && trimmed.length <= MAX_PROFILE_FIELD && !/[\u0000-\u001f\u007f]/.test(trimmed) ? trimmed : undefined;
  };
  const cid = text(record.cid);
  if (!cid) return null;
  const profile: CidProfile = { cid };
  for (const field of ["username", "email", "name", "handle"] as const) {
    const value = text(record[field]);
    if (value) profile[field] = value;
  }
  return profile;
}

const MAX_CACHED = 1000;

/** Returns a function that turns a bearer token into an actor, a known-but-unlisted CID, or null. */
export function createCidVerifier(config: CidConfig, options: CidVerifierOptions = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const cacheMs = options.cacheMs ?? 60_000;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const rejectMs = options.rejectMs ?? 30_000;
  const maxInFlight = options.maxInFlight ?? 256;
  // Signed-in sessions and refused tokens live in separate bounded caches, and a full cache drops its oldest entry
  // (a Map iterates in insertion order). One shared cache that cleared itself when full would let anyone spray
  // well-shaped bad tokens to flush every signed-in operator's session and force a fresh issuer call for each.
  const cache = new Map<string, Cached>();
  const refused = new Map<string, Cached>();
  const inFlight = new Map<string, Promise<CidProfile | "rejected" | null>>();
  const remember = (store: Map<string, Cached>, key: string, entry: Cached) => {
    store.delete(key);
    store.set(key, entry);
    while (store.size > MAX_CACHED) store.delete(store.keys().next().value as string);
  };

  /** An unread reply body holds its connection until it is collected: release it when the reply is not read. */
  const release = (response: Response) => {
    void response.body?.cancel().catch(() => undefined);
  };

  /** A profile; "rejected" when an issuer answered that the token is not valid; null when no issuer could answer. */
  async function userinfo(token: string): Promise<CidProfile | "rejected" | null> {
    for (const issuer of config.issuers) {
      let response: Response;
      try {
        response = await fetchImpl(`${issuer}/api/id/userinfo`, {
          headers: { authorization: `Bearer ${token}`, accept: "application/json" },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        continue; // Unreachable: try the mirror.
      }
      // A failing or throttling issuer has not judged the token: try the mirror, and never cache it as a refusal.
      if (response.status >= 500 || response.status === 408 || response.status === 429) {
        release(response);
        continue;
      }
      if (!response.ok) {
        // Only the issuer itself refuses a token: 401, or 400/403 with its JSON error body. Any other status, or a
        // 400/403 page that is not JSON (a firewall or block page in front of the issuer, a wrong path), has not
        // judged the token: try the mirror, and never cache it as a refusal that signs everyone out.
        const json = (response.headers.get("content-type") ?? "").toLowerCase().includes("application/json");
        release(response);
        if (response.status === 401 || ((response.status === 400 || response.status === 403) && json)) return "rejected";
        continue;
      }
      // A 200 whose body cannot be read (a block or captive-portal page served as 200, a reply cut off or timed out
      // mid-body) has not judged the token either: try the mirror. Only a JSON reply without a usable cid refuses.
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        release(response);
        continue;
      }
      return readProfile(body) ?? "rejected";
    }
    return null;
  }

  return async function verify(token: string): Promise<CidResult> {
    // A token that is not shaped like one the issuer issues is refused here, without a call to the issuer.
    if (!token || token.length > 8000 || !TOKEN_SHAPE.test(token)) return null;
    const key = createHash("sha256").update(token).digest("hex");
    // Each cache is checked on its own: an expired session entry must not hide a fresh refusal for the same token
    // (a revoked token would otherwise cost an issuer call on every request).
    const at = now();
    for (const store of [cache, refused]) {
      const hit = store.get(key);
      if (!hit) continue;
      if (hit.until > at) return hit.result;
      store.delete(key);
    }
    // Concurrent requests with the same uncached token share one issuer call.
    let pending = inFlight.get(key);
    if (!pending && inFlight.size >= maxInFlight) return { unavailable: true };
    if (!pending) {
      pending = userinfo(token).finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
    }
    const answer = await pending;
    // A token the issuer refused stays refused for a short while, so repeated bad tokens cost one issuer call,
    // not one per request. An unreachable issuer is not cached: it is picked up again as soon as it is back.
    if (answer === "rejected") {
      remember(refused, key, { result: null, until: now() + rejectMs });
      return null;
    }
    // No issuer could answer. The token may be fine, so the caller is told the check is unavailable, not that the
    // person is signed out (desks treat a 401 as "sign in again").
    if (answer === null) return { unavailable: true };
    const profile = answer;
    let result: CidResult = null;
    if (profile) {
      const role = config.roles.get(profile.cid.toLowerCase());
      result = role
        ? {
            profile,
            actor: { id: cidActorId(profile.cid), displayName: profile.username || profile.name || profile.email || profile.cid, role },
          }
        : { noRole: profile };
    }
    if (result) {
      remember(cache, key, { result, until: now() + cacheMs });
    }
    return result;
  };
}
