// © Infinitum Corporation®. All rights reserved.

import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readEnv, type Env } from "../env.js";
import { parseMasterKey, resolveMasterKeys, writePrivate } from "./master-key.js";

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "eidetic-master-key-"));
}

function baseEnv(overrides: Partial<Env> = {}): Env {
  const env = readEnv();
  env.inf512MasterKey = undefined;
  env.inf512MasterKeyPath = undefined;
  env.inf512PreviousKeys = [];
  env.demoMode = false;
  env.demoInf512KeyPath = path.join(tempDir(), "inf512-master.key");
  return Object.assign(env, overrides);
}

describe("parseMasterKey", () => {
  it("accepts a 64-byte key as base64", () => {
    const raw = randomBytes(64);
    expect(Buffer.from(parseMasterKey(raw.toString("base64")))).toEqual(raw);
  });

  it("accepts a 64-byte key as 128 hex characters, either case", () => {
    const raw = randomBytes(64);
    expect(Buffer.from(parseMasterKey(raw.toString("hex")))).toEqual(raw);
    expect(Buffer.from(parseMasterKey(raw.toString("hex").toUpperCase()))).toEqual(raw);
  });

  it("ignores interior whitespace, as openssl rand -base64 64 wraps its output over two lines", () => {
    const raw = randomBytes(64);
    const b64 = raw.toString("base64");
    const wrapped = `${b64.slice(0, 64)}\n${b64.slice(64)}\n`;
    expect(Buffer.from(parseMasterKey(wrapped))).toEqual(raw);
    expect(Buffer.from(parseMasterKey(`  ${b64}\r\n`))).toEqual(raw);
  });

  it("rejects keys of the wrong length and names the variable", () => {
    expect(() => parseMasterKey(randomBytes(48).toString("base64"))).toThrow(/INF512_MASTER_KEY must be 64 random bytes/);
    expect(() => parseMasterKey(randomBytes(32).toString("hex"), "INF512_PREVIOUS_KEYS")).toThrow(/INF512_PREVIOUS_KEYS/);
    expect(() => parseMasterKey("")).toThrow(/64 random bytes/);
    expect(() => parseMasterKey("not a key at all!")).toThrow(/64 random bytes/);
  });

  it("refuses placeholder keys whose bytes are all identical", () => {
    expect(() => parseMasterKey(Buffer.alloc(64).toString("base64"))).toThrow(/placeholder/);
    expect(() => parseMasterKey("a".repeat(128))).toThrow(/placeholder/);
  });
});

describe("resolveMasterKeys", () => {
  it("throws outside demo mode when no key is configured", () => {
    expect(() => resolveMasterKeys(baseEnv())).toThrow(/DEMO_MODE is false/);
  });

  it("reads INF512_MASTER_KEY and previous keys", () => {
    const current = randomBytes(64);
    const previous = [randomBytes(64), randomBytes(64)];
    const keys = resolveMasterKeys(
      baseEnv({
        inf512MasterKey: current.toString("base64"),
        inf512PreviousKeys: previous.map((key) => key.toString("hex")),
      }),
    );
    expect(Buffer.from(keys.current)).toEqual(current);
    expect(keys.previous.map((key) => Buffer.from(key))).toEqual(previous);
  });

  it("rejects a malformed previous key instead of silently dropping it", () => {
    expect(() =>
      resolveMasterKeys(baseEnv({ inf512MasterKey: randomBytes(64).toString("base64"), inf512PreviousKeys: ["short"] })),
    ).toThrow(/INF512_PREVIOUS_KEYS/);
  });

  it("reads a mounted key file, including openssl's wrapped base64", () => {
    const raw = randomBytes(64);
    const b64 = raw.toString("base64");
    const file = path.join(tempDir(), "master.key");
    writeFileSync(file, `${b64.slice(0, 64)}\n${b64.slice(64)}\n`);
    const keys = resolveMasterKeys(baseEnv({ inf512MasterKeyPath: file }));
    expect(Buffer.from(keys.current)).toEqual(raw);
  });

  it("reports a missing key file and a bad one under INF512_MASTER_KEY_PATH", () => {
    const dir = tempDir();
    expect(() => resolveMasterKeys(baseEnv({ inf512MasterKeyPath: path.join(dir, "absent.key") }))).toThrow(/not found/);
    const bad = path.join(dir, "bad.key");
    writeFileSync(bad, "deadbeef\n");
    expect(() => resolveMasterKeys(baseEnv({ inf512MasterKeyPath: bad }))).toThrow(/INF512_MASTER_KEY_PATH/);
  });

  it("prefers INF512_MASTER_KEY over the key file", () => {
    const fromEnv = randomBytes(64);
    const keys = resolveMasterKeys(
      baseEnv({ inf512MasterKey: fromEnv.toString("base64"), inf512MasterKeyPath: path.join(tempDir(), "absent.key") }),
    );
    expect(Buffer.from(keys.current)).toEqual(fromEnv);
  });

  it("creates one private demo key in demo mode and reuses it", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const env = baseEnv({ demoMode: true });
      const first = resolveMasterKeys(env);
      expect(first.current.length).toBe(64);
      expect(existsSync(env.demoInf512KeyPath)).toBe(true);
      if (process.platform !== "win32") expect(statSync(env.demoInf512KeyPath).mode & 0o777).toBe(0o600);
      const second = resolveMasterKeys(env);
      expect(Buffer.from(second.current)).toEqual(Buffer.from(first.current));
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });
});

describe("writePrivate", () => {
  it("creates parent directories and writes owner-only with a trailing newline", () => {
    const file = path.join(tempDir(), "nested", "deeper", "secret.txt");
    writePrivate(file, "value");
    expect(readFileSync(file, "utf8")).toBe("value\n");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
