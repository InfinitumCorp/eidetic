// © Infinitum Corporation®. All rights reserved.

// pnpm dev:memory
// The API with in-memory stores and the mock matcher, for trying the desks without PostgreSQL.
// Local development only: it accepts the seeded dev-* bearer tokens, keeps nothing on disk, and refuses
// to start when NODE_ENV=production or DEMO_MODE=false. Everything is gone when the process exits.

import { serve } from "@hono/node-server";
import { sha256Hex } from "@eidetic/contracts";
import { createMemoryRuntime, seedReferenceData, seedSyntheticQueue } from "@eidetic/pipeline";
import { createApp } from "./app.js";
import { gateCliArgs } from "./cli-args.js";
import { readFlag, readPort, readSearchLimit } from "./env.js";

// Checked before anything else: a mistyped flag (say `--sed`) exits 2 instead of quietly starting an unseeded server.
const flags = gateCliArgs("Usage: pnpm dev:memory [-- --seed]  (in-memory dev API; --seed adds a synthetic review queue)", ["--seed"]);

if (process.env.NODE_ENV === "production" || !readFlag("DEMO_MODE", process.env.DEMO_MODE, true)) {
  console.error("dev:memory is a local development server. It is refused when NODE_ENV=production or DEMO_MODE=false.");
  process.exit(1);
}

// Same rules as the API: unset or blank is 43110 (where the desks proxy), anything else must be a valid port.
const port = readPort(process.env.PORT);
const runtime = createMemoryRuntime({
  now: () => new Date(),
  searchLimitPerHour: readSearchLimit(process.env.SEARCH_LIMIT_PER_HOUR),
  milEnabled: readFlag("MIL_ENABLED", process.env.MIL_ENABLED, false),
});
await seedReferenceData(runtime.repos, { demoMode: true });

if (flags.has("--seed")) {
  const admin = await runtime.repos.actors.get("actor-admin");
  const operator = await runtime.repos.actors.get("actor-operator");
  if (admin && operator) await seedSyntheticQueue(runtime.service, { admin, operator });
}

const app = createApp({
  service: runtime.service,
  repos: runtime.repos,
  authenticate: async (header) => {
    if (!header?.startsWith("Bearer ")) return null;
    return runtime.repos.actors.findByTokenHash(sha256Hex(header.slice("Bearer ".length).trim()));
  },
  demoMode: true,
  matcherMode: "mock",
  milEnabled: readFlag("MIL_ENABLED", process.env.MIL_ENABLED, false),
  dbPing: async () => true,
  adapters: { store: "memory (dev only)", policy: "embedded-rego", identity: "dev-bearer (local only)" },
});

serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info) => {
  console.log(
    JSON.stringify({
      level: "warn",
      msg: "In-memory dev API. Dev bearer tokens only. Nothing is persisted.",
      port: info.port,
      tokens: ["dev-admin", "dev-operator", "dev-reviewer", "dev-auditor"],
    }),
  );
});
