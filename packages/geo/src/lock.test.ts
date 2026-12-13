// © Infinitum Corporation®. All rights reserved.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  assertChecksumMatch,
  assertV2FlyUrl,
  loadGeoLock,
  parseOfficialSha256Sum,
  sha256Hex,
  type GeoLockFileEntry,
} from "./lock.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const URL_OK = "https://github.com/v2fly/geoip/releases/download/202601010000/geoip.dat";

const entry = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: "geoip.dat",
  asset: "geoip.dat",
  tag: "202601010000",
  url: URL_OK,
  sha256Url: `${URL_OK}.sha256sum`,
  sha256: HASH_A,
  license: "CC-BY-SA-4.0",
  project: "v2fly/geoip",
  ...overrides,
});
const lock = (...files: unknown[]) => JSON.stringify({ source: "v2fly", files });

describe("assertV2FlyUrl", () => {
  it("accepts a pinned v2fly release asset", () => {
    expect(() => assertV2FlyUrl(URL_OK)).not.toThrow();
  });

  it.each([
    "http://github.com/v2fly/geoip/releases/download/202601010000/geoip.dat",
    "https://github.com.example.org/v2fly/geoip/releases/download/202601010000/geoip.dat",
    "https://github.com/other/geoip/releases/download/202601010000/geoip.dat",
    "https://github.com/v2fly/geoip/releases/latest/download/geoip.dat",
    `${URL_OK}?token=1`,
    "https://github.com/v2fly/geoip/releases/download/202601010000/nested/geoip.dat",
  ])("refuses %s", (url) => {
    expect(() => assertV2FlyUrl(url)).toThrow(/outside pinned v2fly releases/);
  });

  it("refuses GPL distributions by name", () => {
    expect(() => assertV2FlyUrl("https://github.com/Loyalsoldier/v2ray-rules-dat/releases/download/1/geoip.dat")).toThrow(/GPL-3\.0/);
  });

  it("refuses a value that only turns into an allowed URL as text", () => {
    expect(() => assertV2FlyUrl([URL_OK] as unknown as string)).toThrow(/not text/);
  });
});

describe("loadGeoLock", () => {
  it("accepts the committed lockfile", () => {
    const committed = loadGeoLock(readFileSync(new URL("../geo.lock.json", import.meta.url), "utf8"));
    expect(committed.files.map((file: GeoLockFileEntry) => file.name).sort()).toEqual(["geoip.dat", "geosite.dat"]);
  });

  it.each([
    ["null", "null"],
    ["another source", JSON.stringify({ source: "other", files: [entry()] })],
    ["no files", lock()],
  ])("refuses %s", (_label, text) => {
    expect(() => loadGeoLock(text)).toThrow(/must list v2fly releases/);
  });

  it.each([
    ["a null entry", lock(null), /not an object/],
    ["an unknown name", lock(entry({ name: "../geoip.dat" })), /unknown file name/],
    ["a repeated name", lock(entry(), entry()), /more than once/],
    ["a short hash", lock(entry({ sha256: "abc" })), /not sha256/],
    ["a tag the URL does not fetch", lock(entry({ tag: "202502020000" })), /does not match its tag and asset/],
    ["an asset the URL does not fetch", lock(entry({ asset: "other.dat" })), /does not match its tag and asset/],
    ["another file's checksum", lock(entry({ sha256Url: `${URL_OK}.other` })), /not the asset's own sha256sum/],
    ["a GPL license", lock(entry({ license: "GPL-3.0" })), /not an allowed v2fly license/],
  ])("refuses %s", (_label, text, message) => {
    expect(() => loadGeoLock(text)).toThrow(message);
  });
});

describe("checksums", () => {
  it("hashes bytes with SHA-256", () => {
    expect(sha256Hex(new TextEncoder().encode("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("picks the line that names the asset, in either sha256sum mode", () => {
    const text = `# release\n${HASH_B}  other.dat\n${HASH_A.toUpperCase()} *geoip.dat\n`;
    expect(parseOfficialSha256Sum(text, "geoip.dat")).toBe(HASH_A);
  });

  it("accepts a single unnamed hash", () => {
    expect(parseOfficialSha256Sum(`${HASH_A}\r\n`, "geoip.dat")).toBe(HASH_A);
  });

  it.each([
    ["an empty file", "\n# comment\n", /is empty/],
    ["an HTML error page", "<html>Not Found</html>", /not a sha256sum line/],
    ["two unnamed hashes", `${HASH_A}\n${HASH_B}\n`, /more than one unnamed hash/],
    ["only another asset", `${HASH_A}  other.dat\n`, /no entry for geoip\.dat/],
  ])("refuses %s", (_label, text, message) => {
    expect(() => parseOfficialSha256Sum(text, "geoip.dat")).toThrow(message);
  });

  it("requires the official, locked and downloaded hashes to agree", () => {
    expect(() => assertChecksumMatch(HASH_A.toUpperCase(), HASH_A, HASH_A, "geoip.dat")).not.toThrow();
    expect(() => assertChecksumMatch(HASH_B, HASH_A, HASH_B, "geoip.dat")).toThrow(/does not match lockfile/);
    expect(() => assertChecksumMatch(HASH_A, HASH_A, HASH_B, "geoip.dat")).toThrow(/downloaded sha256/);
  });
});
