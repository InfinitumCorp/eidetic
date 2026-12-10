// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { cidIssuerBase as adminIssuer } from "../../admin/vite.config";
import { cidIssuerBase as reviewerIssuer } from "../../reviewer/vite.config";

// The issuer address is written into index.html at build time; a mistyped one must stop the build, not break sign-in.
describe("VITE_CID_ISSUER at build time", () => {
  for (const [desk, read] of [["review", reviewerIssuer], ["purpose", adminIssuer]] as const) {
    it(`${desk} desk accepts an https issuer or mirror and refuses anything else`, () => {
      expect(read(undefined)).toBe("https://id.cumuluscloud.app");
      expect(read(" ")).toBe("https://id.cumuluscloud.app");
      expect(read("https://id.cumuluscloud.app/")).toBe("https://id.cumuluscloud.app");
      expect(read("https://mirror.example.ru/cid")).toBe("https://mirror.example.ru/cid");
      expect(read("http://localhost:8787")).toBe("http://localhost:8787");
      for (const bad of ["id.cumuluscloud.app", "http://id.cumuluscloud.app", 'https://id.example" onload="x', "https://id.example/a b", "https://id.example/?x=1", "https://user:pw@id.example", "javascript:alert(1)"]) {
        expect(() => read(bad)).toThrow(/VITE_CID_ISSUER/);
      }
    });
  }
});
