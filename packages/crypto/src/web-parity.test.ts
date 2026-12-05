// © Infinitum Corporation®. All rights reserved.

// Cross-implementation parity: the WebCrypto GCM path must produce and open byte-identical
// envelopes to the Node path for the same master, info, salt and nonce.
import { describe, expect, it } from "vitest";
import { openGcm as nodeOpen, sealGcm as nodeSeal, randomMaster } from "./node.js";
import { openGcm as webOpen, sealGcm as webSeal, hmacSha512, sha512 } from "./web.js";

const pt = new TextEncoder().encode("parity between node:crypto and globalThis.crypto.subtle");
const master = new Uint8Array(64).fill(7);
const salt = new Uint8Array(32).fill(9);
const nonce = new Uint8Array(12).fill(11);
const info = "inf512-v1|eidetic|parity|row-1";

describe("node vs webcrypto parity", () => {
  it("seals to identical bytes", async () => {
    const a = Buffer.from(await webSeal(master, info, pt, { salt, nonce }));
    const b = Buffer.from(nodeSeal(master, info, pt, { salt, nonce }));
    expect(a.equals(b)).toBe(true);
  });

  it("cross-opens: web seals / node opens, node seals / web opens", async () => {
    const fromWeb = await webSeal(master, info, pt, { salt, nonce });
    expect(Buffer.from(nodeOpen(master, info, fromWeb)).equals(Buffer.from(pt))).toBe(true);

    const fromNode = nodeSeal(master, info, pt, { salt, nonce });
    expect(Buffer.from(await webOpen(master, info, fromNode)).equals(Buffer.from(pt))).toBe(true);
  });

  it("agrees on failure: tamper and wrong info fail on both", async () => {
    const env = Buffer.from(nodeSeal(master, info, pt, { salt, nonce }));
    env[env.length - 1] ^= 1;
    expect(() => nodeOpen(master, info, env)).toThrow(/authentication failed/);
    await expect(webOpen(master, info, env)).rejects.toThrow(/authentication failed/);
    const clean = nodeSeal(master, info, pt, { salt, nonce });
    await expect(webOpen(master, "inf512-v1|eidetic|parity|row-2", clean)).rejects.toThrow(/authentication failed/);
  });

  it("matches SHA-512 and HMAC-SHA-512 across implementations", async () => {
    const data = new TextEncoder().encode("same digest both ways");
    expect(Buffer.from(await sha512(data)).toString("hex")).toBe(
      Buffer.from((await import("./node.js")).sha512(data)).toString("hex"),
    );
    const key = new Uint8Array(64).fill(3);
    expect(Buffer.from(await hmacSha512(key, data)).toString("hex")).toBe(
      Buffer.from((await import("./node.js")).hmacSha512(key, data)).toString("hex"),
    );
  });

  it("uses fresh randomness when no salt/nonce is given (no repeated envelopes)", async () => {
    const first = await webSeal(randomMaster(), info, pt);
    const second = await webSeal(randomMaster(), info, pt);
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(false);
  });
});
