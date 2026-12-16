// © Infinitum Corporation®. All rights reserved.
// conjure.mjs is a synced copy and accepts any URL, so the deployment's CONJURE_URL is checked here.

import { conjureRoutesFromEnv, type ConjureRouteHandler } from "./conjure/conjure.mjs";

/**
 * The @conjure routes from the environment. The product key and the person's question go to CONJURE_URL, so it has to
 * be https, or http on this machine: the rule OPENCLAW_GATEWAY_URL and SEARXNG_URL already follow. Any other value
 * leaves @conjure off (null) and warns, without repeating the value.
 */
export function conjureFromEnvSafely(
  env: Record<string, string | undefined>,
  options: { prefix?: string; source?: string },
  warn: (line: string) => void = (line) => console.warn(line),
): ConjureRouteHandler | null {
  if (env.CONJURE_URL && !isSafeTarget(env.CONJURE_URL)) {
    warn(JSON.stringify({ level: "warn", msg: "@conjure is off: CONJURE_URL must be an https:// address without a user name or password" }));
    return null;
  }
  return conjureRoutesFromEnv(env, options);
}

function isSafeTarget(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  return url.protocol === "https:" || (local && url.protocol === "http:");
}
