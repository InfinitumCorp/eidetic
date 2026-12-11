// В© Infinitum CorporationВ®. All rights reserved.

// Known-answer tests against the frozen inf512-v1 vectors
// (vectors/inf512-v1.json, upstream commit in UPSTREAM.md). The envelope bytes are the contract.
import { argon2Sync as nodeArgon2Sync } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  hkdfSha512,
  hmacSha512,
  infoString,
  openGcm,
  openXts,
  randomMaster,
  sealGcm,
  sealXts,
  sha512,
  tweakFromSector,
  xtsRaw,
  argon2idMaster,
} from "./index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
type Vectors = Record<string, any>;
const vectors: Vectors = JSON.parse(readFileSync(path.join(here, "..", "vectors", "inf512-v1.json"), "utf8"));
const hex = (value: string) => new Uint8Array(Buffer.from(value, "hex"));

describe("inf512-v1 known-answer vectors", () => {
  it("reproduces SHA-512", () => {
    for (const v of vectors.sha512) expect(Buffer.from(sha512(hex(v.input))).toString("hex")).toBe(v.digest);
  });

  it("reproduces HMAC-SHA-512", () => {
    for (const v of vectors.hmacSha512) expect(Buffer.from(hmacSha512(hex(v.key), hex(v.data))).toString("hex")).toBe(v.mac);
  });

  it("reproduces HKDF-SHA-512 at 32 and 128 bytes", () => {
    for (const v of vectors.hkdfSha512) {
      const okm = hkdfSha512(hex(v.master), hex(v.salt), v.info, v.length);
      expect(Buffer.from(okm).toString("hex")).toBe(v.okm);
    }
  });

  it("reproduces GCM envelopes byte for byte and opens them back", () => {
    for (const v of vectors.gcm) {
      const env = sealGcm(hex(v.master), v.info, hex(v.plaintext), { salt: hex(v.salt), nonce: hex(v.nonce) });
      expect(Buffer.from(env).toString("hex")).toBe(v.envelope);
      expect(Buffer.from(openGcm(hex(v.master), v.info, hex(v.envelope))).toString("hex")).toBe(v.plaintext);
    }
  });

  it("reproduces raw XTS-AES-256 blocks, and sector-derived tweaks round-trip", () => {
    for (const v of vectors.xtsRaw) {
      // The vector carries the 16-byte tweak literally (little-endian convention).
      expect(Buffer.from(xtsRaw(hex(v.key), hex(v.tweak), hex(v.plaintext), true)).toString("hex")).toBe(v.ciphertext);
      expect(Buffer.from(xtsRaw(hex(v.key), hex(v.tweak), hex(v.ciphertext), false)).toString("hex")).toBe(v.plaintext);
    }
    // Sector numbers map to little-endian tweaks (IEEE 1619): sector 5 gives ...05 followed by zeros.
    expect(Buffer.from(tweakFromSector(5n)).toString("hex")).toBe("05000000000000000000000000000000");
    const key = new Uint8Array(64).map((_, i) => (i * 7 + 3) % 256);
    key[0] = 1; // ensure halves differ
    const data = new Uint8Array(32).fill(0xab);
    const enc = xtsRaw(key, tweakFromSector(123456789n), data, true);
    expect(Buffer.from(xtsRaw(key, tweakFromSector(123456789n), enc, false)).equals(Buffer.from(data))).toBe(true);
  });

  it("reproduces XTS+HMAC envelopes byte for byte and opens them back", () => {
    for (const v of vectors.xtsEnvelope) {
      const env = sealXts(hex(v.master), v.info, hex(v.plaintext), hex(v.tweak), { salt: hex(v.salt) });
      expect(Buffer.from(env).toString("hex")).toBe(v.envelope);
      expect(Buffer.from(openXts(hex(v.master), v.info, hex(v.envelope))).toString("hex")).toBe(v.plaintext);
    }
  });

  const hasArgon2 = typeof nodeArgon2Sync === "function";
  // Argon2id comes from node:crypto, which only exposes it from Node 24. CI runs 22 and is green without it;
  // the rest of the KAT suite still runs there.


  it.skipIf(!hasArgon2)("reproduces the Argon2id master derivation", () => {
    for (const v of vectors.argon2idMaster) {
      const master = argon2idMaster(hex(v.password), hex(v.salt), v.info, {
        memory: v.memoryKiB,
        passes: v.passes,
        parallelism: v.parallelism,
      });
      expect(Buffer.from(master).toString("hex")).toBe(v.master);
    }
  });

  it("rejects every negative vector: flipped bits, wrong info, equal XTS halves", () => {
    for (const v of vectors.gcm) {
      const env = Buffer.from(hex(v.envelope));
      for (const at of [0, 8, 40, 52, env.length - 1]) {
        const flipped = Buffer.from(env);
        flipped[at] ^= 0x01;
        expect(() => openGcm(hex(v.master), v.info, flipped), `flip at ${at}`).toThrow(/authentication failed|short envelope|bad magic|unsupported/);
      }
      // Wrong info string must fail: the key is derived from it and it is authenticated data.
      expect(() => openGcm(hex(v.master), `${v.info}x`, env)).toThrow();
    }
    for (const v of vectors.xtsEnvelope) {
      const env = Buffer.from(hex(v.envelope));
      const flipped = Buffer.from(env);
      flipped[env.length - 1] ^= 0x01;
      expect(() => openXts(hex(v.master), v.info, flipped)).toThrow(/authentication failed/);
      expect(() => openXts(hex(v.master), `${v.info}x`, env)).toThrow(/authentication failed/);
    }
    const halves = hex(vectors.negative.xtsEqualHalvesKey);
    expect(() => xtsRaw(halves, tweakFromSector(1n), new Uint8Array(32), true)).toThrow(/halves are equal/);
  });

  it("refuses master keys that are not 64 bytes and info strings containing '|'", () => {
    expect(() => sealGcm(new Uint8Array(32), "i", new Uint8Array(4))).toThrow(/64 bytes/);
    expect(randomMaster().length).toBe(64);
    expect(infoString("prod", "purpose", "id")).toBe(`inf512-v1|prod|purpose|id`);
    expect(() => infoString("pro|d", "p", "i")).toThrow(/\|/);
  });
});


