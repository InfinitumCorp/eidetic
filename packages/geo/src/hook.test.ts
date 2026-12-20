// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { EideticError } from "@eidetic/contracts";
import { V2RayGeoDataset, annotateRouting, buildSyntheticGeoFixtures } from "./index.js";

const fixtures = buildSyntheticGeoFixtures();
const dataset = V2RayGeoDataset.fromBytes(fixtures.geoip, fixtures.geosite);

describe("annotateRouting edge cases", () => {
  it("returns null when no ip or domain is given", () => {
    expect(annotateRouting(dataset, {})).toBeNull();
    expect(annotateRouting(dataset, { ip: "", domain: "" })).toBeNull();
  });

  it("labels an ip alone or a domain alone", () => {
    expect(annotateRouting(dataset, { ip: "1.2.3.5" })).toEqual({
      countryCode: "US",
      categories: [],
      usedForIdentityMatch: false,
    });
    expect(annotateRouting(dataset, { domain: "www.google.com" })).toEqual({
      countryCode: null,
      categories: ["google"],
      usedForIdentityMatch: false,
    });
  });

  it("yields empty labels for unparseable ips and invalid domains instead of throwing", () => {
    expect(annotateRouting(dataset, { ip: "not-an-ip", domain: "bad domain!" })).toEqual({
      countryCode: null,
      categories: [],
      usedForIdentityMatch: false,
    });
  });

  it("refuses identity hints in either field, case-insensitively", () => {
    for (const hint of [{ ip: "CID://x" }, { domain: "Ada@Example.com" }, { ip: "1.2.3.4", domain: "cid://a" }]) {
      expect(() => annotateRouting(dataset, hint)).toThrow(EideticError);
    }
    try {
      annotateRouting(dataset, { domain: "a@b.c" });
    } catch (e) {
      expect((e as EideticError).code).toBe("PERSON_TRACKING_REFUSED");
      expect((e as EideticError).httpStatus).toBe(403);
    }
  });
});
