import { describe, expect, it } from "vitest";
import { argon2idMaster, assertXtsHalvesDiffer, ctEqual, Inf5Error, tweakFromSector, xtsRaw } from "./index.js";

const key = (() => { const k = new Uint8Array(64); for (let i = 0; i < 64; i++) k[i] = i; return k; })();

describe("node primitive argument validation", () => {
  it("xtsRaw rejects bad tweak length and too-short data", () => {
    expect(() => xtsRaw(key, new Uint8Array(8), new Uint8Array(32), true)).toThrow(/tweak must be 16 bytes/);
    expect(() => xtsRaw(key, tweakFromSector(0n), new Uint8Array(15), true)).toThrow(/>= 16 bytes/);
  });

  it("assertXtsHalvesDiffer rejects wrong key length and equal halves", () => {
    expect(() => assertXtsHalvesDiffer(new Uint8Array(32))).toThrow(/64 bytes/);
    expect(() => assertXtsHalvesDiffer(new Uint8Array(64))).toThrow(Inf5Error);
    expect(() => assertXtsHalvesDiffer(key)).not.toThrow();
  });

  it("tweakFromSector encodes the high 64 bits and wraps nothing beyond 128 bits", () => {
    const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
    expect(hex(tweakFromSector(1n << 64n))).toBe("00000000000000000100000000000000");
    expect(hex(tweakFromSector((1n << 64n) | 0xffn))).toBe("ff000000000000000100000000000000");
  });

  it("ctEqual compares length and content", () => {
    expect(ctEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(ctEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
    expect(ctEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false);
  });

  it("argon2idMaster rejects short salts before touching the KDF", () => {
    expect(() => argon2idMaster(new Uint8Array(4), new Uint8Array(15), "i")).toThrow(/salt must be >= 16 bytes/);
  });
});
