// © Infinitum Corporation®. All rights reserved.

import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import {
  parseEnvLine,
  readAuditSigner,
  readEnv,
  readFlag,
  readGeoDataDir,
  readGeoSettingsPath,
  readKeyVersion,
  readMediapipeModelPath,
  readOpenCvZooModelDir,
  readPort,
  readTransitKeyName,
  readRequestLimit,
  readSearchLimit,
} from "./env.js";

describe("REQUEST_LIMIT_PER_MINUTE", () => {
  it("defaults to 240, accepts 0 to turn it off, and rejects anything else", () => {
    expect(readRequestLimit(undefined)).toBe(240);
    expect(readRequestLimit(" ")).toBe(240);
    expect(readRequestLimit("0")).toBe(0);
    expect(readRequestLimit("60")).toBe(60);
    expect(() => readRequestLimit("-5")).toThrow(/whole number/);
    expect(() => readRequestLimit("1.5")).toThrow(/whole number/);
    expect(() => readRequestLimit("many")).toThrow(/whole number/);
  });
});

describe("SEARCH_LIMIT_PER_HOUR", () => {
  it("defaults to 120, accepts 0 to turn it off, and rejects anything else", () => {
    expect(readSearchLimit(undefined)).toBe(120);
    expect(readSearchLimit(" ")).toBe(120);
    expect(readSearchLimit("0")).toBe(0);
    expect(readSearchLimit("30")).toBe(30);
    expect(() => readSearchLimit("-1")).toThrow(/whole number/);
    expect(() => readSearchLimit("2.5")).toThrow(/whole number/);
    expect(() => readSearchLimit("lots")).toThrow(/whole number/);
  });
});

describe("PORT", () => {
  it("defaults to 43110 and refuses anything that is not a port", () => {
    expect(readPort(undefined)).toBe(43110);
    expect(readPort(" ")).toBe(43110);
    expect(readPort("8080")).toBe(8080);
    for (const bad of ["abc", "0", "65536", "80.5", "-1"]) expect(() => readPort(bad)).toThrow(/PORT must be/);
  });
});

describe("OPENBAO_TRANSIT_KEY_VERSION", () => {
  it("is unset by default and takes only a positive whole number", () => {
    expect(readKeyVersion(undefined)).toBeUndefined();
    expect(readKeyVersion(" ")).toBeUndefined();
    expect(readKeyVersion("2")).toBe(2);
    for (const bad of ["0", "-1", "v2", "1.5", "latest"]) expect(() => readKeyVersion(bad)).toThrow(/positive whole number/);
  });
});

describe("OPENBAO_TRANSIT_KEY", () => {
  it("defaults to eidetic-audit and refuses a name that would change the OpenBao request path", () => {
    expect(readTransitKeyName(undefined)).toBe("eidetic-audit");
    expect(readTransitKeyName("  ")).toBe("eidetic-audit");
    expect(readTransitKeyName(" audit-key_2.prod ")).toBe("audit-key_2.prod");
    for (const bad of ["../sys/seal", "a/b", "key?x=1", "key#x", ".hidden", "a b", "k%2f"]) {
      expect(() => readTransitKeyName(bad)).toThrow(/OPENBAO_TRANSIT_KEY may use only/);
    }
  });
});

describe("on/off settings", () => {
  it("read true or false in any case and with stray spaces, and fall back to the default when unset", () => {
    expect(readFlag("DEMO_MODE", undefined, true)).toBe(true);
    expect(readFlag("DEMO_MODE", " ", true)).toBe(true);
    expect(readFlag("DEMO_MODE", "false", true)).toBe(false);
    expect(readFlag("DEMO_MODE", "False", true)).toBe(false);
    expect(readFlag("DEMO_MODE", " false ", true)).toBe(false);
    expect(readFlag("MIL_ENABLED", "TRUE", false)).toBe(true);
    expect(readFlag("MIL_ENABLED", undefined, false)).toBe(false);
  });

  it("refuse anything else instead of guessing: a mistyped DEMO_MODE must not start a demo", () => {
    for (const bad of ["0", "no", "off", "flase", "yes", "1"]) {
      expect(() => readFlag("DEMO_MODE", bad, true)).toThrow(/DEMO_MODE must be true or false/);
    }
  });
});

describe("AUDIT_SIGNER", () => {
  it("is env by default, takes openbao in any case, and refuses an unknown signer", () => {
    expect(readAuditSigner(undefined)).toBe("env");
    expect(readAuditSigner(" ")).toBe("env");
    expect(readAuditSigner("env")).toBe("env");
    expect(readAuditSigner("openbao")).toBe("openbao");
    expect(readAuditSigner("OpenBao ")).toBe("openbao");
    for (const bad of ["vault", "open-bao", "hsm"]) expect(() => readAuditSigner(bad)).toThrow(/AUDIT_SIGNER must be env or openbao/);
  });
});

describe("blank choices fall back to their defaults", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("treats a blank MATCHER_MODE, CAPTURE_PROVIDER or MIGRATIONS_DIR as unset, and trims stray spaces", () => {
    vi.stubEnv("MATCHER_MODE", "");
    vi.stubEnv("CAPTURE_PROVIDER", "  ");
    vi.stubEnv("MIGRATIONS_DIR", "");
    const env = readEnv();
    expect(env.matcherMode).toBe("mock");
    expect(env.captureProvider).toBe("local");
    expect(env.migrationsDir).toMatch(/migrations$/);
    vi.stubEnv("MATCHER_MODE", " opencv-zoo ");
    expect(readEnv().matcherMode).toBe("opencv-zoo");
  });

  it("still refuses a misspelt matcher or capture provider", () => {
    vi.stubEnv("MATCHER_MODE", "insightfase");
    expect(() => readEnv()).toThrow(/MATCHER_MODE/);
    vi.stubEnv("MATCHER_MODE", "mock");
    vi.stubEnv("CAPTURE_PROVIDER", "mediapipe");
    expect(() => readEnv()).toThrow(/CAPTURE_PROVIDER/);
  });
});

describe("API_BIND_ADDRESS", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("keeps a demo API (which accepts the dev-* tokens) on loopback unless an address is asked for", () => {
    vi.stubEnv("API_BIND_ADDRESS", "");
    vi.stubEnv("DEMO_MODE", "true");
    expect(readEnv().bindAddress).toBe("127.0.0.1");
    vi.stubEnv("DEMO_MODE", "false");
    expect(readEnv().bindAddress).toBe("0.0.0.0");
    vi.stubEnv("DEMO_MODE", "true");
    vi.stubEnv("API_BIND_ADDRESS", " 0.0.0.0 ");
    expect(readEnv().bindAddress).toBe("0.0.0.0");
  });
});

describe("store and data paths", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("fall back to their defaults when set to an empty value, never to the repository root", () => {
    for (const name of ["BIOMETRIC_STORE_PATH", "OPENCV_ZOO_MODEL_DIR", "GEO_DATA_DIR", "GEO_SETTINGS_PATH", "OPENCV_MEDIAPIPE_MODEL_PATH"]) {
      vi.stubEnv(name, "");
    }
    const env = readEnv();
    expect(env.biometricStorePath.split(path.sep).join("/")).toMatch(/data\/templates$/);
    expect(env.opencvZooModelDir.split(path.sep).join("/")).toMatch(/data\/models\/opencv-zoo$/);
    expect(env.geoDataDir.split(path.sep).join("/")).toMatch(/data\/geo$/);
    expect(env.geoSettingsPath.split(path.sep).join("/")).toMatch(/data\/settings\.json$/);
    expect(env.opencvMediapipeModelPath.split(path.sep).join("/")).toMatch(/blaze_face_short_range\.tflite$/);
  });
});

describe("data paths shared with the fetch and geo-routing scripts", () => {
  it("keeps an absolute path, and a blank value means the data/ default", () => {
    const absolute = path.resolve("/srv/eidetic/somewhere");
    for (const read of [readOpenCvZooModelDir, readMediapipeModelPath, readGeoDataDir, readGeoSettingsPath]) {
      expect(read(absolute)).toBe(absolute);
      expect(read(` ${absolute} `)).toBe(absolute);
      expect(read(" ").split(path.sep).join("/")).toMatch(/\/data\//);
    }
    expect(readOpenCvZooModelDir(undefined).split(path.sep).join("/")).toMatch(/data\/models\/opencv-zoo$/);
    expect(readGeoDataDir(undefined).split(path.sep).join("/")).toMatch(/data\/geo$/);
  });
});

describe(".env lines", () => {
  it("drops an inline comment from an unquoted value, as the example files carry them", () => {
    expect(parseEnvLine("CID_ISSUER_MIRROR=https://mirror.example   # tried only when CID_ISSUER is unreachable")).toEqual([
      "CID_ISSUER_MIRROR",
      "https://mirror.example",
    ]);
    expect(parseEnvLine("CID_ISSUER_MIRROR=          # tried only when CID_ISSUER is unreachable")).toEqual(["CID_ISSUER_MIRROR", ""]);
    expect(parseEnvLine("AUDIT_ED25519_KEY_PATH=/run/secrets/audit-ed25519.pem   # openssl genpkey")).toEqual([
      "AUDIT_ED25519_KEY_PATH",
      "/run/secrets/audit-ed25519.pem",
    ]);
  });

  it("keeps a # inside a value and anything inside quotes", () => {
    expect(parseEnvLine("DATABASE_URL=postgres://u:pa#ss@h/db")).toEqual(["DATABASE_URL", "postgres://u:pa#ss@h/db"]);
    expect(parseEnvLine('NOTE="a # b"   # comment')).toEqual(["NOTE", "a # b"]);
    expect(parseEnvLine("NOTE='x y'")).toEqual(["NOTE", "x y"]);
    expect(parseEnvLine('NOTE="unclosed')).toEqual(["NOTE", '"unclosed']);
  });

  it("reads export lines and CRLF endings; skips comments, blank lines and lines without a name", () => {
    expect(parseEnvLine("export PORT=43110\r")).toEqual(["PORT", "43110"]);
    expect(parseEnvLine("# PORT=1")).toBeNull();
    expect(parseEnvLine("   ")).toBeNull();
    expect(parseEnvLine("=value")).toBeNull();
    expect(parseEnvLine("NO_EQUALS")).toBeNull();
  });
});
