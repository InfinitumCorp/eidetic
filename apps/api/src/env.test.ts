// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { readKeyVersion, readPort, readSearchLimit } from "./env.js";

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
