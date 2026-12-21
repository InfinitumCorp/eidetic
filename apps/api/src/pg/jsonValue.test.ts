// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { jsonValue } from "./stores.js";

describe("jsonValue", () => {
  it("parses JSON text and passes pre-parsed values through", () => {
    expect(jsonValue('{"a":1}')).toEqual({ a: 1 });
    expect(jsonValue({ a: 1 })).toEqual({ a: 1 });
    expect(jsonValue(null)).toBeNull();
  });

  it("raises a clear error for corrupt JSON text", () => {
    expect(() => jsonValue("{not json")).toThrow("Expected valid JSON");
  });
});
