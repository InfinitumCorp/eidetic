import { describe, expect, it } from "vitest";
import { numberValue } from "./stores.js";

describe("numberValue", () => {
  it("accepts finite numbers and numeric strings", () => {
    expect(numberValue(3)).toBe(3);
    expect(numberValue(" 4.5 ")).toBe(4.5);
  });

  it("rejects NaN, Infinity, junk strings, blanks and other types", () => {
    for (const bad of [Number.NaN, Infinity, "abc", "NaN", "Infinity", "  ", null, undefined, {}]) {
      expect(() => numberValue(bad)).toThrow("Expected number");
    }
  });
});
