// © Infinitum Corporation®. All rights reserved.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isTransitKeyName } from "@eidetic/audit";
import { readCidConfig, type CidConfig } from "./cid.js";
export interface Env {
  port: number;
  /**
   * The address the API listens on: API_BIND_ADDRESS, else 127.0.0.1 in demo mode (it accepts the seeded dev-* tokens,
   * so it is not reachable from other hosts unless asked for) and 0.0.0.0 otherwise.
   */
  bindAddress: string;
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
  /** REQUEST_LIMIT_PER_MINUTE: most API requests one signed-in actor may make in a minute. 0 turns the limit off. */
  requestLimitPerMinute: number;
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
      const entry = parseEnvLine(line);
      if (entry && process.env[entry[0]] === undefined) process.env[entry[0]] = entry[1];
    }
    return;
  }
}

/**
 * One line of a .env file as [name, value], or null for a blank line, a comment or a line that sets nothing. Read
 * as Docker Compose reads the same file: an optional `export `, a value in single or double quotes kept as written,
 * and on an unquoted value a ` # comment` dropped. The examples carry such comments (`CID_ISSUER_MIRROR=   # tried
 * only when...`); kept, an uncommented example line set the variable to the comment text.
 */
export function parseEnvLine(line: string): [string, string] | null {
  const trimmed = line.trim().replace(/^export\s+/, "");
  if (!trimmed || trimmed.startsWith("#")) return null;
  const eq = trimmed.indexOf("=");
  if (eq === -1) return null;
  const key = trimmed.slice(0, eq).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(key)) return null;
  const raw = trimmed.slice(eq + 1).trim();
  const quote = raw[0];
  if (quote === "\"" || quote === "'") {
    const end = raw.indexOf(quote, 1);
    // Text after the closing quote may only be a comment; an unclosed quote is kept as written.
    if (end !== -1 && /^(\s+#.*)?$/.test(raw.slice(end + 1))) return [key, raw.slice(1, end)];
    return [key, raw];
  }
  return [key, raw.replace(/(^|\s+)#.*$/, "")];
}

export function readEnv(): Env {
  loadEnvFile();
  const matcherMode = emptyToUndefined(process.env.MATCHER_MODE) ?? "mock";
  if (matcherMode !== "mock" && matcherMode !== "insightface" && matcherMode !== "opencv-zoo") {
    throw new Error("MATCHER_MODE must be mock, opencv-zoo, or insightface");
  }
  const captureProvider = emptyToUndefined(process.env.CAPTURE_PROVIDER) ?? "local";
  if (captureProvider !== "local" && captureProvider !== "opencv-mediapipe") {
    throw new Error("CAPTURE_PROVIDER must be local or opencv-mediapipe");
  }
  const auditSigner = readAuditSigner(process.env.AUDIT_SIGNER);
  const demoMode = readFlag("DEMO_MODE", process.env.DEMO_MODE, true);
  return {
    port: readPort(process.env.PORT),
    bindAddress: emptyToUndefined(process.env.API_BIND_ADDRESS) ?? (demoMode ? "127.0.0.1" : "0.0.0.0"),
    databaseUrl: emptyToUndefined(process.env.DATABASE_URL) ?? "postgres://eidetic:eidetic@127.0.0.1:5432/eidetic",
    databaseUrlSet: emptyToUndefined(process.env.DATABASE_URL) !== undefined,
    biometricStorePath: resolveStorePath(emptyToUndefined(process.env.BIOMETRIC_STORE_PATH) ?? "data/templates"),
    matcherMode,
    captureProvider,
    opencvZooModelDir: readOpenCvZooModelDir(process.env.OPENCV_ZOO_MODEL_DIR),
    milEnabled: readFlag("MIL_ENABLED", process.env.MIL_ENABLED, false),
    demoMode,
    geoEnabled: readFlag("INFINITUM_GEO_ENABLED", process.env.INFINITUM_GEO_ENABLED, false),
    geoDataDir: readGeoDataDir(process.env.GEO_DATA_DIR),
    geoSettingsPath: readGeoSettingsPath(process.env.GEO_SETTINGS_PATH),
    insightfaceLicenseAccepted: readFlag("INSIGHTFACE_LICENSE_ACCEPTED", process.env.INSIGHTFACE_LICENSE_ACCEPTED, false),
    insightfaceUrl: emptyToUndefined(process.env.INSIGHTFACE_URL),
    opencvMediapipeUrl: emptyToUndefined(process.env.OPENCV_MEDIAPIPE_URL),
    opencvMediapipeModelPath: readMediapipeModelPath(process.env.OPENCV_MEDIAPIPE_MODEL_PATH),
    opencvMediapipePython: process.env.OPENCV_MEDIAPIPE_PYTHON?.trim() || "python3",
    allowOperatorCaptures: readFlag("EIDETIC_ALLOW_OPERATOR_CAPTURES", process.env.EIDETIC_ALLOW_OPERATOR_CAPTURES, false),
    auditSigner,
    openbaoAddr: emptyToUndefined(process.env.OPENBAO_ADDR),
    openbaoToken: emptyToUndefined(process.env.OPENBAO_TOKEN),
    openbaoTransitKey: readTransitKeyName(process.env.OPENBAO_TRANSIT_KEY),
    openbaoTransitKeyVersion: readKeyVersion(process.env.OPENBAO_TRANSIT_KEY_VERSION),
    templateSealingKey: emptyToUndefined(process.env.TEMPLATE_SEALING_KEY),
    templateSealingKeyPath: emptyToUndefined(process.env.TEMPLATE_SEALING_KEY_PATH),
    templateSealingPreviousKeys: (process.env.TEMPLATE_SEALING_PREVIOUS_KEYS ?? "").split(",").map((item) => item.trim()).filter(Boolean),
    demoTemplateKeyPath: resolveStorePath("data/template-sealing.key"),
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
    devBearer: readFlag("EIDETIC_DEV_BEARER", process.env.EIDETIC_DEV_BEARER, false),
    migrationsDir: emptyToUndefined(process.env.MIGRATIONS_DIR) ?? findMigrations(),
    searchLimitPerHour: readSearchLimit(process.env.SEARCH_LIMIT_PER_HOUR),
    allowedOrigins: readAllowedOrigins(process.env.ALLOWED_ORIGINS),
    requestLimitPerMinute: readRequestLimit(process.env.REQUEST_LIMIT_PER_MINUTE),
  };
}

/** GEO_SETTINGS_PATH, else data/settings.json. Shared with `pnpm geo:routing` so it switches the file the API reads. */
export function readGeoSettingsPath(value: string | undefined): string {
  return resolveStorePath(emptyToUndefined(value) ?? "data/settings.json");
}

/** OPENCV_ZOO_MODEL_DIR, else data/models/opencv-zoo. Shared with `pnpm matcher:fetch-models`. */
export function readOpenCvZooModelDir(value: string | undefined): string {
  return resolveStorePath(emptyToUndefined(value) ?? "data/models/opencv-zoo");
}

/** OPENCV_MEDIAPIPE_MODEL_PATH, else the BlazeFace file under data/models/mediapipe. Shared with its fetch script. */
export function readMediapipeModelPath(value: string | undefined): string {
  return resolveStorePath(emptyToUndefined(value) ?? "data/models/mediapipe/blaze_face_short_range.tflite");
}

/** GEO_DATA_DIR, else data/geo. Shared with `pnpm geo:fetch`. */
export function readGeoDataDir(value: string | undefined): string {
  return resolveStorePath(emptyToUndefined(value) ?? "data/geo");
}

/** Default 240 requests a minute per signed-in actor (a busy desk makes a few a second at most). 0 turns it off. */
export function readRequestLimit(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 240;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 0) throw new Error("REQUEST_LIMIT_PER_MINUTE must be a whole number, 0 or more.");
  return limit;
}

/**
 * An on/off setting: true or false, in any case, with stray spaces ignored; unset or blank means `fallback`. Anything
 * else stops the start. DEMO_MODE used to be "on unless exactly false", so DEMO_MODE=False or 0 started a demo with
 * seeded users, local keys and no production checks wherever NODE_ENV was not set to production.
 */
export function readFlag(name: string, value: string | undefined, fallback: boolean): boolean {
  const trimmed = value?.trim().toLowerCase();
  if (!trimmed) return fallback;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  throw new Error(`${name} must be true or false.`);
}

/** env (a key file or variable) by default, or openbao. A misspelt signer stops the start instead of meaning env. */
export function readAuditSigner(value: string | undefined): "env" | "openbao" {
  const trimmed = value?.trim().toLowerCase();
  if (!trimmed || trimmed === "env") return "env";
  if (trimmed === "openbao") return "openbao";
  throw new Error("AUDIT_SIGNER must be env or openbao.");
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

/** A data path as the API resolves it: absolute as given, else from the repository root (also when run in apps/api). */
export function resolveStorePath(value: string): string {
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

/** The transit key name goes into OpenBao request paths, so a slash, "..", "?" or "#" stops the start. */
export function readTransitKeyName(value: string | undefined): string {
  const trimmed = value?.trim() || "eidetic-audit";
  if (!isTransitKeyName(trimmed)) {
    throw new Error("OPENBAO_TRANSIT_KEY may use only letters, digits, '-', '_' and '.', and must not start with '.'.");
  }
  return trimmed;
}

export function readKeyVersion(value: string | undefined): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (!/^[1-9][0-9]{0,5}$/.test(trimmed)) throw new Error("OPENBAO_TRANSIT_KEY_VERSION must be a positive whole number, such as 1.");
  return Number(trimmed);
}
