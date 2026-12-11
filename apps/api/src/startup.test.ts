// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it, vi } from "vitest";
import { readCidConfig } from "./cid.js";
import { readEnv } from "./env.js";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertProductionConfig, resolveTemplateSealing } from "./startup.js";
import { assertUtf8Database, createPgRuntime } from "./runtime.js";

describe("production startup guards", () => {
  it("refuses non-demo mode without an audit key and a Cumulus ID admin", () => {
    const env = readEnv();
    env.demoMode = false;
    env.auditSigner = "env";
    env.auditPrivateKeyPem = undefined;
    env.auditKeyPath = undefined;
    env.devBearer = false;
    env.cid = readCidConfig({});
    expect(() => assertProductionConfig(env)).toThrow(/Refusing to start/);
    env.auditSigner = "openbao";
    env.openbaoAddr = "http://127.0.0.1:8200";
    env.openbaoToken = "token";
    expect(() => assertProductionConfig(env)).toThrow(/CID_ADMINS/);
    env.cid = readCidConfig({ CID_REVIEWERS: "reviewer-cid" });
    expect(() => assertProductionConfig(env)).toThrow(/CID_ADMINS/);
    env.cid = readCidConfig({ CID_ADMINS: "admin-cid" });
    env.templateSealingKey = undefined;
    env.templateSealingKeyPath = undefined;
    expect(() => assertProductionConfig(env)).toThrow(/TEMPLATE_SEALING_KEY/);
    env.templateSealingKey = randomBytes(64).toString("base64");
    env.inf512MasterKey = randomBytes(64).toString("base64");
    expect(() => assertProductionConfig(env)).toThrow(/INF512_MASTER_KEY|record fields|DEMO_MODE is false/);
    env.databaseUrlSet = false;
    expect(() => assertProductionConfig(env)).toThrow(/DATABASE_URL/);
    env.databaseUrlSet = true;
    expect(() => assertProductionConfig(env)).not.toThrow();
    env.cid = readCidConfig({ CID_ADMINS: "admin-cid", CID_ISSUER_MIRROR: "http://id-mirror.example" });
    expect(() => assertProductionConfig(env)).toThrow(/must be https/);
    env.cid = readCidConfig({ CID_ADMINS: "admin-cid", CID_ISSUER: "id.example" });
    expect(() => assertProductionConfig(env)).toThrow(/must be https/);
    env.cid = readCidConfig({ CID_ADMINS: "admin-cid", CID_ISSUER: "https://id.example", CID_ISSUER_MIRROR: "https://id-mirror.example/" });
    expect(() => assertProductionConfig(env)).not.toThrow();
    // Keycloak machine tokens: issuer and audience together, https only.
    env.keycloakIssuer = "https://kc.example/realms/eidetic";
    env.keycloakAudience = undefined;
    expect(() => assertProductionConfig(env)).toThrow(/KEYCLOAK_ISSUER and KEYCLOAK_AUDIENCE together/);
    env.keycloakAudience = "eidetic-api";
    expect(() => assertProductionConfig(env)).not.toThrow();
    env.keycloakJwksUrl = "http://kc.example/certs";
    expect(() => assertProductionConfig(env)).toThrow(/must be https/);
    env.keycloakJwksUrl = undefined;
    env.keycloakIssuer = "http://kc.example/realms/eidetic";
    expect(() => assertProductionConfig(env)).toThrow(/must be https/);
    env.keycloakIssuer = undefined;
    env.keycloakAudience = undefined;
    env.keycloakJwksUrl = "https://kc.example/certs";
    expect(() => assertProductionConfig(env)).toThrow(/KEYCLOAK_JWKS_URL needs both/);
  });

  it("refuses the dev bearer bypass outside demo mode", () => {
    const env = readEnv();
    env.demoMode = false;
    env.devBearer = true;
    expect(() => assertProductionConfig(env)).toThrow(/EIDETIC_DEV_BEARER/);
  });

  it("refuses demo mode when NODE_ENV=production", () => {
    const before = process.env.NODE_ENV;
    try {
      const env = readEnv();
      env.demoMode = true;
      env.devBearer = false;
      process.env.NODE_ENV = "production";
      expect(() => assertProductionConfig(env)).toThrow(/Set DEMO_MODE=false for production/);
      process.env.NODE_ENV = "development";
      expect(() => assertProductionConfig(env)).not.toThrow();
    } finally {
      process.env.NODE_ENV = before;
    }
  });
});

describe("template sealing key", () => {
  it("is required outside demo mode, refuses plaintext there, and reads previous keys", () => {
    const env = readEnv();
    env.demoMode = false;
    env.devBearer = false;
    env.auditSigner = "env";
    env.auditPrivateKeyPem = "configured";
    env.cid = readCidConfig({ CID_ADMINS: "admin-cid" });
    env.databaseUrlSet = true;
    env.inf512MasterKey = randomBytes(64).toString("base64");
    const key = randomBytes(64);
    const previous = randomBytes(64);
    env.templateSealingKey = key.toString("base64");
    env.templateSealingPreviousKeys = [previous.toString("base64")];
    const sealing = resolveTemplateSealing(env);
    expect(Buffer.from(sealing.key).equals(key)).toBe(true);
    expect(sealing.previousKeys?.map((item) => Buffer.from(item).toString("hex"))).toEqual([previous.toString("hex")]);
    expect(sealing.allowPlaintext).toBe(false);
    expect(sealing.key.length).toBe(64);
    env.templateSealingKey = "not-a-key";
    expect(() => resolveTemplateSealing(env)).toThrow(/TEMPLATE_SEALING_KEY must be 64 random bytes/);
    env.templateSealingKey = key.toString("base64");
    env.templateSealingPreviousKeys = ["short"];
    expect(() => resolveTemplateSealing(env)).toThrow(/TEMPLATE_SEALING_PREVIOUS_KEYS/);
  });

  it("makes a local key once in demo mode and keeps using it", () => {
    const env = readEnv();
    env.demoMode = true;
    env.devBearer = false;
    env.templateSealingKey = undefined;
    env.templateSealingKeyPath = undefined;
    env.templateSealingPreviousKeys = [];
    env.demoTemplateKeyPath = path.join(mkdtempSync(path.join(os.tmpdir(), "eidetic-tkey-")), "template-sealing.key");
    const first = resolveTemplateSealing(env);
    const second = resolveTemplateSealing(env);
    expect(Buffer.from(first.key).equals(Buffer.from(second.key))).toBe(true);
    expect(readFileSync(env.demoTemplateKeyPath, "utf8").trim()).toBe(Buffer.from(first.key).toString("base64"));
    expect(first.allowPlaintext).toBe(true);
  });
});

describe("database encoding guard", () => {
  const poolWith = (encoding: string) => ({ query: async () => ({ rows: [{ encoding }] }) }) as never;

  it("accepts a UTF8 database", async () => {
    await expect(assertUtf8Database(poolWith("UTF8"), false)).resolves.toBeUndefined();
  });

  it("refuses a single-byte database outside demo mode and only warns in demo mode", async () => {
    await expect(assertUtf8Database(poolWith("WIN1251"), false)).rejects.toThrow(/WIN1251, not UTF8/);
    const warn = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await expect(assertUtf8Database(poolWith("LATIN1"), true)).resolves.toBeUndefined();
      expect(String(warn.mock.calls[0]?.[0])).toContain("LATIN1");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("runtime start order", () => {
  it("refuses bad production settings before any database query", async () => {
    const env = readEnv();
    env.demoMode = true;
    env.devBearer = false;
    const query = vi.fn(async () => ({ rows: [{ encoding: "UTF8" }] }));
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      await expect(createPgRuntime(env, { query } as never)).rejects.toThrow(/DEMO_MODE is on and NODE_ENV=production/);
    } finally {
      // Assigning undefined to process.env stores the string "undefined", so an unset value is deleted instead.
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
    expect(query).not.toHaveBeenCalled();
  });
});
