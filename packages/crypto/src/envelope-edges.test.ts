// © Infinitum Corporation®. All rights reserved.
// Edge cases for inf512-v1 envelope parsing, algorithm confusion and legacy migration.
import { describe, expect, it } from "vitest";
import { Inf5Error, migrateToGcm, openGcm, openXts, parseHeader, randomMaster, sealGcm, sealXts, tweakFromSector } from "./index.js";

const master = randomMaster();
const info = "inf512-v1|test|edge|1";
const pt = new TextEncoder().encode("hello envelope");

describe("inf512-v1 envelope edges", () => {
  it("refuses to open an envelope with the wrong algorithm", () => {
    const gcm = sealGcm(master, info, pt);
    const xts = sealXts(master, info, new Uint8Array(32).fill(7), tweakFromSector(1n));
    expect(() => openXts(master, info, gcm)).toThrow(/not an XTS envelope/);
    expect(() => openGcm(master, info, xts)).toThrow(/not a GCM envelope/);
  });

  it("rejects truncated envelopes instead of misparsing them", () => {
    const gcm = sealGcm(master, info, new Uint8Array(0));
    expect(openGcm(master, info, gcm)).toHaveLength(0);
    expect(() => openGcm(master, info, gcm.subarray(0, gcm.length - 1))).toThrow(Inf5Error);
    const xts = sealXts(master, info, new Uint8Array(16), tweakFromSector(0n));
    expect(() => openXts(master, info, xts.subarray(0, xts.length - 1))).toThrow(Inf5Error);
    expect(() => openXts(master, info, xts.subarray(0, 8))).toThrow(/short envelope/);
  });

  it("validates header fields", () => {
    const base = sealGcm(master, info, pt);
    const mutate = (i: number, v: number) => { const b = Uint8Array.from(base); b[i] = v; return b; };
    expect(() => parseHeader(base.subarray(0, 7))).toThrow(/short/);
    expect(() => parseHeader(mutate(0, 0))).toThrow(/bad magic/);
    expect(() => parseHeader(mutate(4, 2))).toThrow(/version/);
    expect(() => parseHeader(mutate(5, 9))).toThrow(/alg/);
    expect(() => parseHeader(mutate(6, 2))).toThrow(/kdf/);
    expect(() => parseHeader(mutate(7, 1))).toThrow(/kdf\/flags/);
  });

  it("migrateToGcm seals plaintext once and leaves existing envelopes untouched", () => {
    const sealed = migrateToGcm(master, info, pt);
    expect(openGcm(master, info, sealed)).toEqual(pt);
    expect(migrateToGcm(master, info, sealed)).toBe(sealed);
  });
});
