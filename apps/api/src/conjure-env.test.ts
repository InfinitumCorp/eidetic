// © Infinitum Corporation®. All rights reserved.
// The @conjure product key and the person's question are only sent over https, or to this machine.

import { describe, expect, it } from "vitest";
import { conjureFromEnvSafely } from "./conjure-env.js";

const KEY = "cjp_eidetic_test";
const OPTIONS = { prefix: "/v1/conjure", source: "eidetic" };

function build(url: string | undefined) {
  const warnings: string[] = [];
  const handler = conjureFromEnvSafely({ CONJURE_URL: url, CONJURE_PRODUCT_KEY: KEY }, OPTIONS, (line) => warnings.push(line));
  return { handler, warnings };
}

describe("CONJURE_URL", () => {
  it.each(["https://conjure.example.com", "http://localhost:8080", "http://127.0.0.1:8080/api", "http://[::1]:8080"])(
    "connects to %s",
    (url) => {
      const { handler, warnings } = build(url);
      expect(handler).not.toBeNull();
      expect(warnings).toEqual([]);
    },
  );

  it.each([
    "http://conjure.example.com",
    "http://localhost.example.com",
    "ftp://conjure.example.com",
    "conjure.example.com",
    "https://someone:hunter2@conjure.example.com",
  ])("leaves @conjure off for %s", (url) => {
    const { handler, warnings } = build(url);
    expect(handler).toBeNull();
    expect(warnings).toHaveLength(1);
    // The setting may hold a password, so the warning names the variable and never repeats its value.
    expect(warnings[0]).toContain("CONJURE_URL");
    expect(warnings[0]).not.toContain("example.com");
    expect(warnings[0]).not.toContain("hunter2");
    expect(warnings[0]).not.toContain(KEY);
  });

  it("still answers that it is not connected when no URL is set", async () => {
    const { handler, warnings } = build(undefined);
    expect(warnings).toEqual([]);
    const response = await handler!(new Request("http://api.test/v1/conjure", { method: "POST" }), { user: "actor-operator" });
    expect(response?.status).toBe(503);
  });
});
