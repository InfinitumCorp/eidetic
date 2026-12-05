// © Infinitum Corporation®. All rights reserved.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { readCidConfig, type CidConfig } from "./cid.js";
export interface Env {
  port: number;
  databaseUrl: string;
  /** Whether DATABASE_URL was set. Without it the local default is used, which production refuses. */
  databaseUrlSet: boolean;
  biometricStorePath: string;
  matcherMode: "mock" | "insightface" | "opencv-zoo";
  captureProvider: "local" | "opencv-mediapipe";
  opencvZooModelDir: string;
  milEnabled: boolean;
  demoMode: boolean;
  geoEnabled: boolean;
  geoDataDir: string;
  geoSettingsPath: string;
  insightfaceLicenseAccepted: boolean;
  insightfaceUrl?: string;
  opencvMediapipeUrl?: string;
  opencvMediapipeModelPath: string;
  opencvMediapipePython: string;
  allowOperatorCaptures: boolean;
  auditSigner: "env" | "openbao";
  openbaoAddr?: string;
  openbaoToken?: string;
  openbaoTransitKey: string;
  /** The transit key version every checkpoint is signed with. Unset: the latest version when the API starts. */
  openbaoTransitKeyVersion?: number;
  /** TEMPLATE_SEALING_KEY: base64 AES-256 key that seals biometric templates at rest. Required outside demo mode. */
  templateSealingKey?: string;
  /** TEMPLATE_SEALING_KEY_PATH: a file holding that key, for a mounted secret. */
  templateSealingKeyPath?: string;
  /** TEMPLATE_SEALING_PREVIOUS_KEYS: comma-separated earlier keys, still read after a rotation. */
  templateSealingPreviousKeys: string[];
  demoTemplateKeyPath: string;
  /** INF512_MASTER_KEY: base64 or hex master (64 bytes) sealing record fields at rest. Required outside demo mode. */
  inf512MasterKey?: string;
  /** INF512_MASTER_KEY_PATH: a file holding that key, for a mounted secret. */
  inf512MasterKeyPath?: string;
  /** INF512_PREVIOUS_KEYS: comma-separated earlier masters, still read while a rotation is in progress. */
  inf512PreviousKeys: string[];
  /** Local development only: where the demo inf512 master key lives when none is configured. */
  demoInf512KeyPath: string;
  auditPrivateKeyPem?: string;
  auditKeyPath?: string;
  demoKeyPath: string;
  opaUrl?: string;
  fidesUrl?: string;
  presidioUrl?: string;
  keycloakIssuer?: string;
  keycloakAudience?: string;
  keycloakJwksUrl?: string;
  /** People sign in with Cumulus ID. Issuer and CID-to-role lists. */
  cid: CidConfig;
  /** Local development only: accept the seeded dev-* bearer tokens. Needs DEMO_MODE=true. */
  devBearer: boolean;
  migrationsDir: string;
  /** SEARCH_LIMIT_PER_HOUR: most searches one actor may start in a rolling hour. 0 turns the limit off. */
  searchLimitPerHour: number;
  /** ALLOWED_ORIGINS: comma-separated browser origins for CORS. Unset keeps the local desks. */
  allowedOrigins?: string[];
}

export function loadEnvFile(): void {
  const candidates = [
    path.resolve(process.cwd(), ".env"),
    path.resolve(process.cwd(), "../../.env"),
    path.resolve(process.cwd(), "../.env"),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let value = trimmed.slice(eq + 1).trim();
      if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = value;
    }
    return;
  }
}

export function readEnv(): Env {
  loadEnvFile();
  const matcherMode = process.env.MATCHER_MODE ?? "mock";
  if (matcherMode !== "mock" && matcherMode !== "insightface" && matcherMode !== "opencv-zoo") {
    throw new Error("MATCHER_MODE must be mock, opencv-zoo, or insightface");
  }
  const captureProvider = process.env.CAPTURE_PROVIDER ?? "local";
  if (captureProvider !== "local" && captureProvider !== "opencv-mediapipe") {
    throw new Error("CAPTURE_PROVIDER must be local or opencv-mediapipe");
  }
  const auditSigner = process.env.AUDIT_SIGNER === "openbao" ? "openbao" : "env";
  return {
    port: readPort(process.env.PORT),
    databaseUrl: emptyToUndefined(process.env.DATABASE_URL) ?? "postgres://eidetic:eidetic@127.0.0.1:5432/eidetic",
    databaseUrlSet: emptyToUndefined(process.env.DATABASE_URL) !== undefined,
    biometricStorePath: resolveStorePath(process.env.BIOMETRIC_STORE_PATH ?? "data/templates"),
    matcherMode,
    captureProvider,
    opencvZooModelDir: resolveStorePath(process.env.OPENCV_ZOO_MODEL_DIR ?? "data/models/opencv-zoo"),
    milEnabled: process.env.MIL_ENABLED === "true",
    demoMode: process.env.DEMO_MODE !== "false",
    geoEnabled: process.env.INFINITUM_GEO_ENABLED === "true",
    geoDataDir: resolveStorePath(process.env.GEO_DATA_DIR ?? "data/geo"),
    geoSettingsPath: resolveStorePath(process.env.GEO_SETTINGS_PATH ?? "data/settings.json"),
    insightfaceLicenseAccepted: process.env.INSIGHTFACE_LICENSE_ACCEPTED === "true",
    insightfaceUrl: emptyToUndefined(process.env.INSIGHTFACE_URL),
    opencvMediapipeUrl: emptyToUndefined(process.env.OPENCV_MEDIAPIPE_URL),
    opencvMediapipeModelPath: resolveStorePath(process.env.OPENCV_MEDIAPIPE_MODEL_PATH ?? "data/models/mediapipe/blaze_face_short_range.tflite"),
    opencvMediapipePython: process.env.OPENCV_MEDIAPIPE_PYTHON?.trim() || "python3",
    allowOperatorCaptures: process.env.EIDETIC_ALLOW_OPERATOR_CAPTURES === "true",
    auditSigner,
    openbaoAddr: emptyToUndefined(process.env.OPENBAO_ADDR),
    openbaoToken: emptyToUndefined(process.env.OPENBAO_TOKEN),
    openbaoTransitKey: process.env.OPENBAO_TRANSIT_KEY?.trim() || "eidetic-audit",
    openbaoTransitKeyVersion: readKeyVersion(process.env.OPENBAO_TRANSIT_KEY_VERSION),
    templateSealingKey: emptyToUndefined(process.env.TEMPLATE_SEALING_KEY),
    templateSealingKeyPath: emptyToUndefined(process.env.TEMPLATE_SEALING_KEY_PATH),
    templateSealingPreviousKeys: (process.env.TEMPLATE_SEALING_PREVIOUS_KEYS ?? "").split(",").map((item) => item.trim()).filter(Boolean),
    demoTemplateKeyPath: resolveStorePath("data/template-sealing.key"),
    inf512MasterKey: emptyToUndefined(process.env.INF512_MASTER_KEY),
    inf512MasterKeyPath: emptyToUndefined(process.env.INF512_MASTER_KEY_PATH),
    inf512PreviousKeys: (process.env.INF512_PREVIOUS_KEYS ?? "").split(",").map((item) => item.trim()).filter(Boolean),
    demoInf512KeyPath: resolveStorePath("data/inf512-master.key"),
    auditPrivateKeyPem: emptyToUndefined(process.env.AUDIT_ED25519_PRIVATE_KEY),
    auditKeyPath: emptyToUndefined(process.env.AUDIT_ED25519_KEY_PATH),
    demoKeyPath: resolveStorePath("data/audit-ed25519.pem"),
    opaUrl: emptyToUndefined(process.env.OPA_URL),
    fidesUrl: emptyToUndefined(process.env.FIDES_URL),
    presidioUrl: emptyToUndefined(process.env.PRESIDIO_URL),
    keycloakIssuer: emptyToUndefined(process.env.KEYCLOAK_ISSUER),
    keycloakAudience: emptyToUndefined(process.env.KEYCLOAK_AUDIENCE),
    keycloakJwksUrl: emptyToUndefined(process.env.KEYCLOAK_JWKS_URL),
    cid: readCidConfig(process.env),
    devBearer: process.env.EIDETIC_DEV_BEARER === "true",
    migrationsDir: process.env.MIGRATIONS_DIR ?? findMigrations(),
    searchLimitPerHour: readSearchLimit(process.env.SEARCH_LIMIT_PER_HOUR),
    allowedOrigins: readAllowedOrigins(process.env.ALLOWED_ORIGINS),
  };
}

export function readPort(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 43110;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`PORT must be a whole number from 1 to 65535, not ${value}.`);
  return port;
}

export function readSearchLimit(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 120;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 0) throw new Error("SEARCH_LIMIT_PER_HOUR must be a whole number, 0 or more.");
  return limit;
}

export function readAllowedOrigins(value: string | undefined): string[] | undefined {
  const items = (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  if (items.length === 0) return undefined;
  for (const item of items) {
    let url: URL;
    try {
      url = new URL(item);
    } catch {
      throw new Error(`ALLOWED_ORIGINS has an entry that is not a URL: ${item}`);
    }
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== item) {
      throw new Error(`ALLOWED_ORIGINS entries must be bare origins like https://desk.example.com, not ${item}`);
    }
  }
  return items;
}

function resolveStorePath(value: string): string {
  if (path.isAbsolute(value)) return value;
  const root = process.cwd().endsWith(`${path.sep}apps${path.sep}api`)
    ? path.resolve(process.cwd(), "../..")
    : process.cwd();
  return path.resolve(root, value);
}

function emptyToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function findMigrations(): string {
  const candidates = [
    path.resolve(process.cwd(), "migrations"),
    path.resolve(process.cwd(), "apps/api/migrations"),
    path.resolve(process.cwd(), "src/../migrations"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("Could not find SQL migrations. Set MIGRATIONS_DIR.");
}

export function readKeyVersion(value: string | undefined): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (!/^[1-9][0-9]{0,5}$/.test(trimmed)) throw new Error("OPENBAO_TRANSIT_KEY_VERSION must be a positive whole number, such as 1.");
  return Number(trimmed);
}
