import { describe, expect, it } from "vitest";
import {
  ALG_GCM,
  ALG_XTS,
  HEADER_LEN,
  Inf5Error,
  header,
  infoString,
  parseHeader,
} from "./format.js";

describe("inf512-v1 format helpers", () => {
  it("header() is the frozen 8-byte layout", () => {
    expect(Array.from(header(ALG_GCM))).toEqual([0x49, 0x4e, 0x46, 0x35, 1, 1, 1, 0]);
    expect(header(ALG_XTS)).toHaveLength(HEADER_LEN);
    expect(header(ALG_XTS)[5]).toBe(2);
  });

  it("parseHeader round-trips both algorithms", () => {
    expect(parseHeader(header(ALG_GCM))).toEqual({ alg: ALG_GCM });
    expect(parseHeader(header(ALG_XTS))).toEqual({ alg: ALG_XTS });
  });

  it("parseHeader ignores trailing payload bytes", () => {
    const b = new Uint8Array([...header(ALG_GCM), 9, 9, 9]);
    expect(parseHeader(b).alg).toBe(ALG_GCM);
  });

  it.each([
    ["short envelope", () => header(ALG_GCM).slice(0, 7)],
    ["bad magic", () => Object.assign(header(ALG_GCM), { 0: 0x00 })],
    ["unsupported version", () => Object.assign(header(ALG_GCM), { 4: 2 })],
    ["unsupported kdf/flags", () => Object.assign(header(ALG_GCM), { 6: 2 })],
    ["unsupported kdf/flags", () => Object.assign(header(ALG_GCM), { 7: 1 })],
    ["unsupported alg", () => Object.assign(header(ALG_GCM), { 5: 3 })],
    ["unsupported alg", () => Object.assign(header(ALG_GCM), { 5: 0 })],
  ])("parseHeader rejects: %s", (msg, make) => {
    const b = make();
    expect(() => parseHeader(b)).toThrow(Inf5Error);
    expect(() => parseHeader(b)).toThrow(msg);
  });

  it("infoString joins components and rejects '|' in any of them", () => {
    expect(infoString("eidetic", "templates", "abc")).toBe("inf512-v1|eidetic|templates|abc");
    expect(() => infoString("a|b", "p", "i")).toThrow("'|'");
    expect(() => infoString("a", "p|q", "i")).toThrow("'|'");
    expect(() => infoString("a", "p", "i|")).toThrow("'|'");
  });
});
