// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { RasterioSiteContextPort, SEAMS, attestConsentHash } from "./index.js";

describe("integration seams", () => {
  it("accepts only a hash for the $EIDT stub", () => {
    const receipt = attestConsentHash("a".repeat(64));
    expect(receipt.broadcast).toBe(false);
    expect(receipt.asset).toBe("EIDT");
    expect(() => attestConsentHash("not-a-hash")).toThrow(/Biometric payloads are refused/);
    expect(SEAMS.map((seam) => seam.system)).toEqual(["HRVST", "SPECTRE", "METATRON", "VEIL", "FIRMAMENT", "ODIN"]);
  });

  it("refuses a value that only looks like a hash when turned into text", () => {
    const hash = "a".repeat(64);
    const carrier = { image: "base64-face", toString: () => hash };
    for (const value of [[hash], carrier, new String(hash), undefined, null]) {
      expect(() => attestConsentHash(value as unknown as string)).toThrow(/Biometric payloads are refused/);
    }
    for (const text of [hash.toUpperCase(), `${hash}\n`, `0x${hash}`, hash.slice(1), `${hash}a`]) {
      expect(() => attestConsentHash(text)).toThrow(/Biometric payloads are refused/);
    }
  });

  it("refuses person tracking on the Rasterio site adapter", async () => {
    const port = new RasterioSiteContextPort();
    await expect(port.describeAsset("drone-follow-person")).rejects.toThrow(/does not track people/);
    await expect(port.describeAsset("warehouse-roof")).rejects.toThrow(/not enabled/);
  });
});
