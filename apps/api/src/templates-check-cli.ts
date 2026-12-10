// © Infinitum Corporation®. All rights reserved.

// pnpm templates:check [-- --delete-leftovers]
// Compares the sealed template store with the database: every live template present and readable, and no biometric
// file left on disk that the database does not call live. Read-only unless --delete-leftovers is given. Safe to run
// while the API is serving. Do not delete right after restoring an older database backup: enrollments made since the
// backup would count as unknown files.

import { FilesystemBiometricStore, SealedBiometricStore } from "@eidetic/matcher";
import { readEnv } from "./env.js";
import { createPool } from "./pg/pool.js";
import { assertProductionConfig, resolveTemplateSealing } from "./startup.js";
import { checkTemplateStore } from "./templates-check.js";

const args = process.argv.slice(2).filter((arg) => arg !== "--");
const unknownArgs = args.filter((arg) => arg !== "--delete-leftovers");
if (unknownArgs.length > 0) {
  // A mistyped flag must not quietly turn into a different run.
  console.error("Usage: pnpm templates:check [-- --delete-leftovers]");
  process.exit(2);
}

const env = readEnv();
assertProductionConfig(env);
const store = new SealedBiometricStore(new FilesystemBiometricStore(env.biometricStorePath), resolveTemplateSealing(env));
const pool = createPool(env.databaseUrl);
try {
  const report = await checkTemplateStore({
    db: pool,
    store,
    root: env.biometricStorePath,
    deleteLeftovers: args.includes("--delete-leftovers"),
  });
  // Counts only: store keys and subject CIDs stay out of process logs.
  console.log(JSON.stringify(report));
  if (!report.ok) process.exitCode = 1;
} finally {
  await pool.end();
}
