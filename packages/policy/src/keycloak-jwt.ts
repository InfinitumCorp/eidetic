// © Infinitum Corporation®. All rights reserved.

import { createLocalJWKSet, createRemoteJWKSet, jwtVerify, type JSONWebKeySet, type JWTPayload } from "jose";
import type { Role } from "@eidetic/contracts";
import { mapVerifiedKeycloakClaims } from "./index.js";

export interface VerifiedKeycloakActor {
  role: Role;
  subject: string;
}

export interface KeycloakVerifyOptions {
  issuer: string;
  audience: string;
  jwks: JSONWebKeySet | string;
}

/** One remote key set per JWKS URL, so keys are fetched once and refreshed by jose, not fetched per request. */
const remoteKeySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function remoteKeySet(url: string): ReturnType<typeof createRemoteJWKSet> {
  let set = remoteKeySets.get(url);
  if (!set) {
    set = createRemoteJWKSet(new URL(url));
    remoteKeySets.set(url, set);
  }
  return set;
}

/**
 * The realm's key set could not be had (Keycloak down, slow, answering an error page or a 404): the token was not
 * judged, so it is not a refusal. A bad token, a key the realm does not hold or a malformed key set from a
 * local file are refusals.
 */
function keySetUnavailable(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message, syscall } = error as { code?: unknown; message?: unknown; syscall?: unknown };
  if (code === "ERR_JWKS_TIMEOUT" || code === "ERR_JWKS_INVALID") return true;
  if (code === "ERR_JOSE_GENERIC" && typeof message === "string" && message.includes("JSON Web Key Set")) return true;
  // A socket error from Node (refused, reset, name not found) carries the system call that failed.
  return typeof syscall === "string";
}

/**
 * Verify a Keycloak access token with jose (MIT).
 * Signature, issuer, audience, and expiry are all required. A refused token returns null; `{ unavailable: true }`
 * when the realm's remote key set could not be fetched, so the caller can answer "try again" rather than "signed out".
 */
export async function verifyKeycloakAccessToken(
  token: string,
  options: KeycloakVerifyOptions,
): Promise<VerifiedKeycloakActor | { unavailable: true } | null> {
  try {
    const key = typeof options.jwks === "string"
      ? remoteKeySet(options.jwks)
      : createLocalJWKSet(options.jwks);
    const { payload } = await jwtVerify(token, key, {
      issuer: options.issuer,
      audience: options.audience,
      algorithms: ["RS256", "ES256"],
    });
    return actorFromPayload(payload, options.issuer);
  } catch (error) {
    return typeof options.jwks === "string" && keySetUnavailable(error) ? { unavailable: true } : null;
  }
}

function actorFromPayload(payload: JWTPayload, issuer: string): VerifiedKeycloakActor | null {
  // Keycloak marks its tokens: "Bearer" for access tokens, "ID" for ID tokens (same issuer, signed with the same realm
  // key, and their audience is the client id). Only an access token signs a person in here; a token without the
  // claim is judged on its other claims.
  if (payload.typ !== undefined && payload.typ !== "Bearer") return null;
  const realmAccess = payload.realm_access;
  const roles = realmAccess && typeof realmAccess === "object" && Array.isArray((realmAccess as { roles?: unknown }).roles)
    ? ((realmAccess as { roles: unknown[] }).roles.filter((role) => typeof role === "string") as string[])
    : [];
  const role = mapVerifiedKeycloakClaims(
    {
      iss: typeof payload.iss === "string" ? payload.iss : undefined,
      exp: typeof payload.exp === "number" ? payload.exp : undefined,
      realm_access: { roles },
    },
    issuer,
  );
  if (!role || typeof payload.sub !== "string" || payload.sub.length === 0) return null;
  return { role, subject: payload.sub };
}
