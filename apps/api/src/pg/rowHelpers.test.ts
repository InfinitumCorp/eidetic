// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { jsonObject, textArray } from "./stores.js";

describe("textArray", () => {
  it("returns arrays of strings", () => {
    expect(textArray(["a", "b"])).toEqual(["a", "b"]);
    expect(textArray([])).toEqual([]);
  });

  it("rejects non-arrays and mixed arrays", () => {
    expect(() => textArray("a")).toThrow("Expected text array");
    expect(() => textArray(null)).toThrow("Expected text array");
    expect(() => textArray(["a", 1])).toThrow("Expected text array");
  });
});

describe("jsonObject", () => {
  it("parses JSON text and keeps only string values", () => {
    expect(jsonObject('{"a":"x","b":2}')).toEqual({ a: "x" });
    expect(jsonObject({ a: "x", b: null })).toEqual({ a: "x" });
  });

  it("returns an empty object for null, arrays and scalars", () => {
    expect(jsonObject(null)).toEqual({});
    expect(jsonObject("[1]")).toEqual({});
    expect(jsonObject("5")).toEqual({});
  });

  it("propagates the corrupt JSON error", () => {
    expect(() => jsonObject("{bad")).toThrow("Expected valid JSON");
  });
});
