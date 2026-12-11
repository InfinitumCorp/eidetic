// © Infinitum Corporation®. All rights reserved.

import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  createEd25519SignerFromPem,
  createOpenBaoTransitSigner,
  type CheckpointSigner,
} from "@eidetic/audit";
import { parseTemplateKey, type TemplateSealing } from "@eidetic/matcher";
import type { Env } from "./env.js";
import { resolveMasterKeys } from "./crypto/master-key.js";

export function assertProductionConfig(env: Env): void {
  // DEMO_MODE is on unless set to "false", and it seeds dev bearer tokens. A production
  // image must never start in demo mode just because the variable was forgotten.
  if (env.demoMode && process.env.NODE_ENV === "production") {
    throw new Error("DEMO_MODE is on and NODE_ENV=production. Demo mode seeds dev bearer tokens. Set DEMO_MODE=false for production.");
  }
  if (env.devBearer && !env.demoMode) {
    throw new Error("EIDETIC_DEV_BEARER is a local development bypass. It is refused while DEMO_MODE is false.");
  }
  if (env.devBearer && process.env.NODE_ENV === "production") {
    throw new Error("EIDETIC_DEV_BEARER is a local development bypass. It is refused when NODE_ENV=production.");
  }
  if (env.demoMode) return;
  const hasOpenBao = env.auditSigner === "openbao" && Boolean(env.openbaoAddr && env.openbaoToken);
  const hasKey = Boolean(env.auditPrivateKeyPem || env.auditKeyPath);
  if (!hasOpenBao && !hasKey) {
    throw new Error(
      "DEMO_MODE is false. Refusing to start without OpenBao Transit or an Ed25519 private key. The development HMAC key is not accepted.",
    );
  }
  if (![...env.cid.roles.values()].includes("admin")) {
    throw new Error("DEMO_MODE is false. People sign in with Cumulus ID: set CID_ADMINS (and CID_REVIEWERS, CID_OPERATORS, CID_AUDITORS) to their Cumulus IDs.");
  }
  if (!env.templateSealingKey && !env.templateSealingKeyPath) {
    throw new Error(
      "DEMO_MODE is false. Set TEMPLATE_SEALING_KEY (or TEMPLATE_SEALING_KEY_PATH) so biometric templates are encrypted at rest. Make one with: openssl rand -base64 32",
    );
  }
  if (!env.inf512MasterKey && !env.inf512MasterKeyPath) {
    throw new Error(
      "DEMO_MODE is false. Set INF512_MASTER_KEY (or INF512_MASTER_KEY_PATH) so record fields are encrypted at rest. Make one with: node -e \"console.log(require('node:crypto').randomBytes(64).toString('base64'))\"",
    );
  }
  if (!env.databaseUrlSet) {
    throw new Error("DEMO_MODE is false. Set DATABASE_URL to the production database; the local default is not used outside demo mode.");
  }
  // Every request's bearer token is sent to the issuer to be checked, so a plain-http issuer or mirror would put
  // everyone's sign-in token on the wire in clear text.
  for (const issuer of env.cid.issuers) {
    let protocol = "";
    try {
      protocol = new URL(issuer).protocol;
    } catch {
      // Reported below without the value: it may be a mistyped secret.
    }
    if (protocol !== "https:") {
      throw new Error("DEMO_MODE is false. CID_ISSUER and CID_ISSUER_MIRROR must be https:// addresses; sign-in tokens are sent to them.");
    }
  }
  // Machine tokens are verified only when both are set. One without the other would silently send Keycloak tokens
  // to the Cumulus ID issuer instead.
  if (Boolean(env.keycloakIssuer) !== Boolean(env.keycloakAudience) || (env.keycloakJwksUrl && !env.keycloakIssuer)) {
    throw new Error("DEMO_MODE is false. Set KEYCLOAK_ISSUER and KEYCLOAK_AUDIENCE together (KEYCLOAK_JWKS_URL needs both), or none of them.");
  }
  // The signing keys that decide who is a machine actor must not be fetched over plain http.
  for (const url of [env.keycloakIssuer, env.keycloakJwksUrl]) {
    if (!url) continue;
    let protocol = "";
    try {
      protocol = new URL(url).protocol;
    } catch {
      // Reported below.
    }
    if (protocol !== "https:") {
      throw new Error("DEMO_MODE is false. KEYCLOAK_ISSUER and KEYCLOAK_JWKS_URL must be https:// addresses.");
    }
  }
}

export function resolveAuditSigner(env: Env): CheckpointSigner {
  assertProductionConfig(env);
  if (env.auditSigner === "openbao") {
    if (!env.openbaoAddr || !env.openbaoToken) {
      throw new Error("AUDIT_SIGNER=openbao requires OPENBAO_ADDR and OPENBAO_TOKEN.");
    }
    return createOpenBaoTransitSigner({
      address: env.openbaoAddr,
      token: env.openbaoToken,
      keyName: env.openbaoTransitKey,
      keyVersion: env.openbaoTransitKeyVersion,
    });
  }
  if (env.auditPrivateKeyPem) return createEd25519SignerFromPem(env.auditPrivateKeyPem);
  if (env.auditKeyPath) {
    if (!existsSync(env.auditKeyPath)) throw new Error(`Ed25519 key file not found at ${env.auditKeyPath}.`);
    return createEd25519SignerFromPem(readFileSync(env.auditKeyPath, "utf8"));
  }
  if (!env.demoMode) {
    throw new Error("DEMO_MODE is false. Refusing to mint a development audit key.");
  }
  return createEd25519SignerFromPem(loadOrCreateDemoKey(env.demoKeyPath));
}

function loadOrCreateDemoKey(file: string): string {
  if (existsSync(file)) return readFileSync(file, "utf8");
  mkdirSync(path.dirname(file), { recursive: true });
  const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  writeFileSync(file, pem, { mode: 0o600 });
  console.log(JSON.stringify({ level: "warn", msg: "Wrote a demo Ed25519 audit key. It is not for a shared deployment.", path: file }));
  return pem;
}

/**
 * The key that seals biometric templates at rest, and the earlier keys still read after a rotation. Outside demo mode
 * the key has to be configured and unsealed files are refused. In demo mode a local key is made once, and template
 * files written before sealing existed can still be read.
 */
export function resolveTemplateSealing(env: Env): TemplateSealing {
  assertProductionConfig(env);
  let key: Buffer;
  if (env.templateSealingKey) {
    key = parseTemplateKey(env.templateSealingKey);
  } else if (env.templateSealingKeyPath) {
    if (!existsSync(env.templateSealingKeyPath)) throw new Error(`Template sealing key file not found at ${env.templateSealingKeyPath}.`);
    key = parseTemplateKey(readFileSync(env.templateSealingKeyPath, "utf8"), "TEMPLATE_SEALING_KEY_PATH");
  } else if (env.demoMode) {
    key = parseTemplateKey(loadOrCreateDemoTemplateKey(env.demoTemplateKeyPath));
  } else {
    throw new Error("DEMO_MODE is false. Refusing to mint a development template sealing key.");
  }
  const previousKeys = env.templateSealingPreviousKeys.map((value) => parseTemplateKey(value, "TEMPLATE_SEALING_PREVIOUS_KEYS"));
  return { key, previousKeys, allowPlaintext: env.demoMode };
}

function loadOrCreateDemoTemplateKey(file: string): string {
  if (existsSync(file)) return readFileSync(file, "utf8");
  mkdirSync(path.dirname(file), { recursive: true });
  const value = randomBytes(32).toString("base64");
  writeFileSync(file, `${value}\n`, { mode: 0o600 });
  console.log(JSON.stringify({ level: "warn", msg: "Wrote a demo template sealing key. It is not for a shared deployment.", path: file }));
  return value;
}

/**
 * The inf512-v1 master keys that seal record fields at rest, and the earlier masters still read while a
 * rotation is in progress. Outside demo mode the key has to be configured; the API refuses to start without it.
 */
export function resolveInf512Keys(env: Env) {
  assertProductionConfig(env);
  return resolveMasterKeys(env);
}
