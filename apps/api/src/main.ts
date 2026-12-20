// © Infinitum Corporation®. All rights reserved.

import { serve } from "@hono/node-server";
import { COMPANY, MIL_PRODUCT, PRODUCT } from "@eidetic/contracts";
import { createEideticOntology, JsonFileOntologyStore } from "@eidetic/ontology";
import { createApp } from "./app.js";
import { startAuditVerifySchedule } from "./audit-schedule.js";
import { startConsentSweepSchedule } from "./consent-schedule.js";
import { conjureFromEnvSafely } from "./conjure-env.js";
import { openClawRoutesFromEnv } from "./openclaw/openclaw.mjs";
import { searchRoutesFromEnv } from "./search/search.mjs";
import { readEnv } from "./env.js";
import { createPool } from "./pg/pool.js";
import { createPgRuntime, waitForDatabase } from "./runtime.js";
import { installGracefulShutdown } from "./shutdown.js";
import { assertProductionConfig } from "./startup.js";
import { checkTemplateStore } from "./templates-check.js";
import { startTemplateCheckSchedule } from "./templates-schedule.js";

const env = readEnv();
// Refuse a bad production configuration before touching the database: no wait, no migrations, no seed.
assertProductionConfig(env);
const pool = createPool(env.databaseUrl);
await waitForDatabase(pool);
const runtime = await createPgRuntime(env, pool);
if (env.demoMode) {
  console.log(JSON.stringify({ level: "warn", msg: "DEMO_MODE is on. Dev bearer tokens are seeded. Do not expose this process." }));
}
if (env.geoEnabled) {
  console.log(
    JSON.stringify({
      level: "info",
      msg: "INFINITUM_GEO_ENABLED is on. Geo routing still follows the persisted setting and is not used for identity matching.",
      identityMatch: false,
    }),
  );
}
if (env.presidioUrl) {
  console.log(JSON.stringify({ level: "info", msg: "PRESIDIO_URL is set. This build still redacts with the local pattern redactor and does not proxy note text." }));
}

const app = createApp({
  service: runtime.service,
  repos: runtime.repos,
  geoRouting: runtime.geoRouting,
  authenticate: runtime.authenticate,
  demoMode: env.demoMode,
  matcherMode: env.matcherMode,
  milEnabled: env.milEnabled,
  accessLog: (line) => console.log(JSON.stringify(line)),
  allowedOrigins: env.allowedOrigins,
  requestLimitPerMinute: env.requestLimitPerMinute,
  conjure: env.milEnabled ? null : conjureFromEnvSafely(process.env, { prefix: "/v1/conjure", source: "eidetic" }),
  openclaw: env.milEnabled ? null : openClawRoutesFromEnv(process.env, { prefix: "/v1/openclaw", product: "eidetic" }),
  search: env.milEnabled ? null : searchRoutesFromEnv(process.env, { prefix: "/v1/search" }),
  ontology: createEideticOntology({ store: new JsonFileOntologyStore(env.ontologyStorePath) }),
  dbPing: async () => {
    try {
      await pool.query("select 1");
      return true;
    } catch {
      return false;
    }
  },
  adapters: {
    policy: env.opaUrl ? "opa" : "embedded-rego",
    identity: `cumulus-id ${env.cid.issuers.join(" ")}${env.devBearer ? " + dev-bearer (local only)" : ""}${env.keycloakIssuer ? " + keycloak machines" : ""}`,
    consentExport: env.fidesUrl ? "fides" : "local",
    redaction: "local-pattern",
    presidio: env.presidioUrl ? "configured-not-proxied" : "not_configured",
    fairness: "local-typescript",
    fairlearn: "not_invoked",
    audit: env.auditSigner === "openbao" ? "ed25519-openbao-transit" : "ed25519-env",
    trillian: "not_configured",
    verifiableCredential: "local-sha256-consent-receipt",
    eidt: "stub-no-broadcast",
    rasterio: "not_enabled",
    geoRouting: runtime.geoRouting.active() ? "v2fly" : "off",
    insightface: env.matcherMode === "insightface" ? "sidecar" : "not_selected",
    opencvZoo: env.matcherMode === "opencv-zoo" ? "yunet-sface" : "not_selected",
    captureQuality: env.captureProvider,
  },
});

const server = serve({ fetch: app.fetch, port: env.port, hostname: env.bindAddress }, (info) => {
  console.log(JSON.stringify({ level: "info", product: PRODUCT, company: COMPANY, mil: MIL_PRODUCT, address: env.bindAddress, port: info.port }));
});
const scheduled = [
  env.consentSweepIntervalHours > 0
    ? startConsentSweepSchedule({ service: runtime.service, intervalHours: env.consentSweepIntervalHours })
    : null,
  env.auditVerifyIntervalHours > 0
    ? startAuditVerifySchedule({ service: runtime.service, intervalHours: env.auditVerifyIntervalHours })
    : null,
  env.templateCheckIntervalHours > 0
    ? startTemplateCheckSchedule({
        check: () => checkTemplateStore({ db: pool, store: runtime.templateStore, root: env.biometricStorePath }),
        intervalHours: env.templateCheckIntervalHours,
      })
    : null,
];
// docker stop sends SIGTERM: finish in-flight requests (so their audit entries commit), then close the pool.
installGracefulShutdown({
  server,
  pool,
  background: { stop: async () => void (await Promise.all(scheduled.map((task) => task?.stop()))) },
});
