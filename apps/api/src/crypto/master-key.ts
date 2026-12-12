// © Infinitum Corporation®. All rights reserved.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomMaster } from "@eidetic/crypto";
import type { Env } from "../env.js";

/**
 * An inf512-v1 master key: 64 random bytes, one per deployment (`randomMaster()`). Every subkey is derived
 * from it with HKDF-SHA-512, so rotating it means re-wrapping; earlier keys stay accepted through
 * `previousKeys` while that runs. Nothing here ever writes a key to disk outside demo mode.
 */
export interface MasterKeys {
  /** The master new envelopes are sealed with: 64 bytes. */
  current: Uint8Array;
  /** Earlier masters, still accepted on read while a re-wrap from a rotation is in progress. */
  previous: Uint8Array[];
}

/**
 * Reads one INF512_MASTER_KEY given as base64 (as `openssl rand -base64 64` prints it) or 128 hex chars.
 *
 * All whitespace is ignored, not just at the ends: `openssl rand -base64 64` wraps its output over two
 * lines, and a mounted secret file written that way must still load. A key whose bytes are all the same
 * (an all-zero placeholder, a `fill()`-ed buffer) is refused — it is a configuration mistake, not a secret.
 */
export function parseMasterKey(value: string, name = "INF512_MASTER_KEY"): Uint8Array {
  const trimmed = value.replace(/\s+/g, "");
  let bytes: Buffer = Buffer.alloc(0);
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, "base64");
    if (decoded.length === 64) bytes = decoded;
  }
  if (bytes.length === 0 && /^[0-9a-fA-F]{128}$/.test(trimmed)) bytes = Buffer.from(trimmed, "hex");
  if (bytes.length !== 64) {
    throw new Error(`${name} must be 64 random bytes, base64 or hex. Make one with: node -e "console.log(require('node:crypto').randomBytes(64).toString('base64'))"`);
  }
  if (bytes.every((byte) => byte === bytes[0])) {
    throw new Error(`${name} is a placeholder (every byte is the same), not a random key. Generate a real 64-byte key.`);
  }
  return bytes;
}

/**
 * Loads the inf512-v1 master keys from the environment or a mounted secret file.
 *
 * Outside demo mode the key has to be configured and this throws — the API refuses to start without it,
 * exactly like TEMPLATE_SEALING_KEY and the audit signer. In demo mode a local key is created once under
 * `data/` so local development keeps working without configuration.
 */
export function resolveMasterKeys(env: Env): MasterKeys {
  let current: Uint8Array | undefined;
  if (env.inf512MasterKey) {
    current = parseMasterKey(env.inf512MasterKey);
  } else if (env.inf512MasterKeyPath) {
    if (!existsSync(env.inf512MasterKeyPath)) throw new Error(`inf512 master key file not found at ${env.inf512MasterKeyPath}.`);
    current = parseMasterKey(readFileSync(env.inf512MasterKeyPath, "utf8"), "INF512_MASTER_KEY_PATH");
  } else if (env.demoMode) {
    current = loadOrCreateDemoMasterKey(env.demoInf512KeyPath);
  } else {
    throw new Error("DEMO_MODE is false. Set INF512_MASTER_KEY (or INF512_MASTER_KEY_PATH) so records are encrypted at rest.");
  }
  const previous = env.inf512PreviousKeys.map((value) => parseMasterKey(value, "INF512_PREVIOUS_KEYS"));
  return { current, previous };
}

function loadOrCreateDemoMasterKey(file: string): Uint8Array {
  if (existsSync(file)) return parseMasterKey(readFileSync(file, "utf8"));
  const key = randomMaster();
  writePrivate(file, Buffer.from(key).toString("base64"));
  console.log(JSON.stringify({ level: "warn", msg: "Wrote a demo inf512 master key. It is not for a shared deployment.", path: file }));
  return key;
}

export function writePrivate(file: string, contents: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${contents}\n`, { mode: 0o600 });
}
