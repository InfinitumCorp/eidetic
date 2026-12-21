// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { timestamp } from "./stores.js";

describe("timestamp", () => {
  it("serializes Date values and parseable strings to ISO", () => {
    expect(timestamp({ at: new Date("2026-01-02T03:04:05Z") }, "at")).toBe("2026-01-02T03:04:05.000Z");
    expect(timestamp({ at: "2026-01-02T03:04:05Z" }, "at")).toBe("2026-01-02T03:04:05.000Z");
  });

  it("names the column for unparseable strings and non-timestamp values", () => {
    expect(() => timestamp({ at: "not a date" }, "at")).toThrow("Expected timestamp in at");
    expect(() => timestamp({ at: 5 }, "at")).toThrow("Expected timestamp in at");
    expect(() => timestamp({}, "created_at")).toThrow("Expected timestamp in created_at");
  });
});
