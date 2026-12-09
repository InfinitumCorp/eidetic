#!/usr/bin/env node
// Post-deploy smoke test for the desks. Usage: node scripts/smoke.mjs https://review.example https://purpose.example
// Checks each desk serves its page, proxies /v1/health to the API, sends the security headers, and caches correctly.
const desks = process.argv.slice(2);
if (desks.length === 0) {
  console.error("Usage: node scripts/smoke.mjs <desk-url> [<desk-url> ...]");
  process.exit(2);
}

const REQUIRED_HEADERS = {
  "content-security-policy": (v) => /default-src 'self'/.test(v) && /frame-ancestors 'none'/.test(v),
  "x-content-type-options": (v) => v === "nosniff",
  "x-frame-options": (v) => v === "DENY",
  "referrer-policy": (v) => v.length > 0,
};

// Each request (headers and body) gets 20 s, so a stalled desk fails the check instead of hanging the deploy job.
const TIMEOUT_MS = 20_000;

let failed = 0;
const check = (ok, label) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
  if (!ok) failed++;
};

for (const raw of desks) {
  const base = raw.replace(/\/+$/, "");
  console.log(`\n${base}`);
  try {
    const page = await fetch(base + "/", { redirect: "follow", signal: AbortSignal.timeout(TIMEOUT_MS) });
    const html = await page.text();
    check(page.ok, `page loads (${page.status})`);
    check(/ei·det·ic/.test(html), "page is an ei·det·ic desk");
    for (const [name, valid] of Object.entries(REQUIRED_HEADERS)) {
      const value = page.headers.get(name) ?? "";
      check(Boolean(value) && valid(value), `header ${name}`);
    }
    if (base.startsWith("https://")) check(Boolean(page.headers.get("strict-transport-security")), "header strict-transport-security");
    // The page must revalidate, or a browser keeps an old one that points at asset files a redeploy removed.
    check(/no-cache|no-store|max-age=0/.test(page.headers.get("cache-control") ?? ""), "page is revalidated on load (cache-control)");
    const asset = /\/assets\/[A-Za-z0-9._-]+\.js/.exec(html)?.[0];
    if (asset) {
      const script = await fetch(base + asset, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      check(script.ok && /javascript/.test(script.headers.get("content-type") ?? ""), `bundle ${asset} serves as JavaScript`);
      check(/max-age=\d{7,}|immutable/.test(script.headers.get("cache-control") ?? ""), "hashed bundle is cached long term");
    }
    const missing = await fetch(base + "/assets/smoke-missing-asset.js", { signal: AbortSignal.timeout(TIMEOUT_MS) });
    check(missing.status === 404, `a missing asset is a 404, not the page (${missing.status})`);
    const health = await fetch(base + "/v1/health", { signal: AbortSignal.timeout(TIMEOUT_MS) });
    check(health.ok, `/v1/health through the desk (${health.status})`);
    const body = await health.json().catch(() => ({}));
    check(body?.db === "ok", "API database is up");
    check(body?.demoMode === false, "API is not in demo mode");
    check(body?.milEnabled === false, "MIL is off");
  } catch (error) {
    check(false, `reachable: ${error.message}`);
  }
}

console.log(failed === 0 ? "\nAll checks passed." : `\n${failed} check(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
