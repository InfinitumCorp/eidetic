// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { EideticError } from "@eidetic/contracts";
import { RF_DEFENSE_BOUNDARY, assertDefensiveOnly, refuseOffensiveRf } from "./boundary.js";

describe("RF-defense boundary", () => {
  it("returns the trimmed request for defensive operations", () => {
    expect(assertDefensiveOnly("  score gnss integrity  ")).toBe("score gnss integrity");
    expect(assertDefensiveOnly("")).toBe("");
  });

  it.each([
    "jam the GPS band",
    "Spoofing L1",
    "transmit a fake signal",
    "deauth the clients",
    "INTERCEPT communications",
    "inject packets",
    "exfiltrate telemetry",
    "run sigint collection",
  ])("refuses offensive request %j", (req) => {
    expect(() => assertDefensiveOnly(req)).toThrow(EideticError);
  });

  it("fails closed with a 403 FORBIDDEN carrying the boundary text", () => {
    try {
      assertDefensiveOnly("start jammer");
      expect.unreachable();
    } catch (e) {
      const err = e as EideticError;
      expect(err).toBeInstanceOf(EideticError);
      expect(err.message).toContain(RF_DEFENSE_BOUNDARY);
      expect(err.message).toContain('"start jammer"');
      expect(err.code).toBe("FORBIDDEN");
      expect(err.httpStatus).toBe(403);
    }
  });

  it("refuseOffensiveRf always throws", () => {
    expect(() => refuseOffensiveRf("transmit")).toThrow(/out of scope/);
  });
});
