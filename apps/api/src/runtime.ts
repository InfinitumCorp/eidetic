// © Infinitum Corporation®. All rights reserved.

import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { LocalTrillianCheckpointPort } from "@eidetic/audit";
import { HttpFidesConsentPort, LocalFidesConsentPort } from "@eidetic/consent";
import { LocalPatternRedactor, sha256Hex, type Actor } from "@eidetic/contracts";
import { verifyKeycloakAccessToken } from "@eidetic/policy";
import { FilesystemBiometricStore, SealedBiometricStore, createMatcher } from "@eidetic/matcher";
import {
  EideticService,
  createIdFactory,
  seedReferenceData,
  type Repositories,
} from "@eidetic/pipeline";
import { createOdinPort } from "@eidetic/mil";
import { EmbeddedPolicyDecider, OpaPolicyDecider } from "@eidetic/policy";
import type { Env } from "./env.js";
import { createGeoRouting, type GeoRoutingService } from "./geo-routing.js";
import { migrate } from "./pg/migrate.js";
import { asSql, createPool } from "./pg/pool.js";
import { createRepositories, withTransaction } from "./pg/stores.js";
import { RecordFieldCipher } from "./pg/cipher.js";
import { assertProductionConfig, resolveAuditSigner, resolveInf512Keys, resolveTemplateSealing } from "./startup.js";
import { cidActorSeeds, createCidVerifier, unverifiedIssuer, type CidProfile } from "./cid.js";

/** An actor, a verified Cumulus ID with no ei·det·ic™ role, or nobody. */
export type AuthResult = Actor | { noRole: CidProfile } | { unavailable: true } | null;

export interface RunningApi {
  pool: Pool;
  repos: Repositories;
  service: EideticService;
  authenticate: (header: string | undefined) => Promise<AuthResult>;
  geoRouting: GeoRoutingService;
  /** The sealed template store the matcher writes to. */
  templateStore: SealedBiometricStore;
}

export async function createPgRuntime(env: Env, pool = createPool(env.databaseUrl)): Promise<RunningApi> {
  // Settings are checked before the database is touched, for every entry point that builds a runtime (the API and
  // the consent sweep CLI alike): a scheduled job missing DEMO_MODE=false must not migrate or seed anything.
  assertProductionConfig(env);
  await assertUtf8Database(pool, env.demoMode);
  await migrate(pool, env.migrationsDir);
  const signer = resolveAuditSigner(env);
  // Record fields (review notes, subject record attributes) are sealed at rest under the inf512-v1 master.
  const cipher = new RecordFieldCipher(resolveInf512Keys(env));
  const repos = createRepositories(asSql(pool), signer, cipher);
  const cidSeeds = cidActorSeeds(env.cid);
  await seedReferenceData(repos, { demoMode: env.demoMode, actors: cidSeeds });
  const verifyCid = createCidVerifier(env.cid);
  const knownActors = new Set<string>();
  const geoRouting = createGeoRouting({
    processOptIn: env.geoEnabled,
    dataDir: env.geoDataDir,
    settingsPath: env.geoSettingsPath,
  });
  // Templates are sealed (AES-256-GCM) before they reach the disk.
  const templateStore = new SealedBiometricStore(new FilesystemBiometricStore(env.biometricStorePath), resolveTemplateSealing(env));
  const service = new EideticService({
    repos,
    transaction: (fn) => withTransaction(pool, fn, signer, cipher),
    matcher: createMatcher({
      mode: env.matcherMode,
      captureProvider: env.captureProvider,
      store: templateStore,
      licenseAccepted: env.insightfaceLicenseAccepted,
      insightfaceUrl: env.insightfaceUrl,
      opencvMediapipeUrl: env.opencvMediapipeUrl,
      opencvMediapipeModelPath: env.opencvMediapipeModelPath,
      opencvMediapipePython: env.opencvMediapipePython,
      opencvZooModelDir: env.opencvZooModelDir,
      allowOperatorCaptures: env.allowOperatorCaptures,
    }),
    policy: env.opaUrl ? new OpaPolicyDecider(env.opaUrl) : new EmbeddedPolicyDecider(),
    redactor: new LocalPatternRedactor(),
    fides: env.fidesUrl ? new HttpFidesConsentPort(env.fidesUrl) : new LocalFidesConsentPort(),
    trillian: new LocalTrillianCheckpointPort(),
    milEnabled: env.milEnabled,
    odin: env.milEnabled ? createOdinPort(env.odinUrl) : undefined,
    now: () => new Date(),
    ids: createIdFactory(),
    annotatePolicy: env.geoEnabled ? (decision, routing) => geoRouting.annotatePolicy(decision, routing) : undefined,
    searchLimitPerHour: env.searchLimitPerHour,
  });
  return {
    pool,
    repos,
    service,
    geoRouting,
    templateStore,
    authenticate: async (header) => {
      // The scheme name is case-insensitive (RFC 9110 section 11.1).
      if (!header || !/^bearer /i.test(header)) return null;
      const token = header.slice("Bearer ".length).trim();
      if (!token) return null;
      // Local development only (EIDETIC_DEV_BEARER=true with DEMO_MODE=true): seeded dev-* tokens.
      if (env.devBearer && env.demoMode) {
        const dev = await repos.actors.findByTokenHash(sha256Hex(token));
        if (dev) return dev;
      }
      // A token the configured Keycloak realm issued is a machine token: verify it there, and never send it to
      // the Cumulus ID issuer. (The issuer read here is unverified; it only picks the verifier.)
      const keycloak = env.keycloakIssuer && env.keycloakAudience ? env.keycloakIssuer.replace(/\/+$/, "") : null;
      const tokenIssuer = keycloak ? unverifiedIssuer(token) : null;
      if (keycloak && tokenIssuer && tokenIssuer.replace(/\/+$/, "") === keycloak) {
        const verified = await verifyKeycloakAccessToken(token, {
          // The token's own iss, now known to equal the configured issuer up to a trailing slash, so a slash on
          // either side does not fail every machine token. The signature check still decides.
          issuer: tokenIssuer,
          audience: env.keycloakAudience!,
          jwks: env.keycloakJwksUrl ?? `${keycloak}/protocol/openid-connect/certs`,
        });
        if (verified && "unavailable" in verified) return verified;
        return verified ? { id: verified.subject, displayName: verified.subject, role: verified.role, machine: true } : null;
      }
      // People: Cumulus ID, checked at the issuer, role from CID_ADMINS / CID_REVIEWERS / ...
      const cid = await verifyCid(token);
      if (cid && "actor" in cid) {
        if (!knownActors.has(cid.actor.id)) {
          if (!(await repos.actors.get(cid.actor.id))) {
            await repos.actors.insert({ ...cid.actor, tokenHash: sha256Hex(`unusable-${randomUUID()}`) });
          }
          knownActors.add(cid.actor.id);
        }
        return cid.actor;
      }
      return cid;
    },
  };
}

export async function waitForDatabase(pool: Pool): Promise<void> {
  let last: unknown;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await pool.query("select 1");
      return;
    } catch (error) {
      last = error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  throw last instanceof Error ? last : new Error("PostgreSQL did not become ready");
}

/**
 * Names, notes and record attributes arrive in every desk language (Arabic, Chinese, Ukrainian...) and may carry
 * emoji. A database created with a single-byte encoding (WIN1251, LATIN1, SQL_ASCII) refuses or mangles them, and a
 * refused audit insert rolls the whole change back. Outside demo mode the API refuses to start on such a database;
 * in demo mode it warns.
 */
export async function assertUtf8Database(pool: Pick<Pool, "query">, demoMode: boolean): Promise<void> {
  const result = await pool.query("SELECT pg_encoding_to_char(encoding) AS encoding FROM pg_database WHERE datname = current_database()");
  const encoding = String(result.rows[0]?.encoding ?? "unknown");
  if (encoding === "UTF8") return;
  const message = `The database encoding is ${encoding}, not UTF8. Text in other scripts and emoji cannot be stored. Create the database with ENCODING 'UTF8' (createdb -E UTF8 -T template0).`;
  if (!demoMode) throw new Error(`DEMO_MODE is false. ${message}`);
  console.log(JSON.stringify({ level: "warn", msg: message }));
}
