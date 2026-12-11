// © Infinitum Corporation®. All rights reserved.

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { EideticError } from "@eidetic/contracts";
import {
  annotateRouting,
  parseIp,
  assertChecksumMatch,
  assertV2FlyUrl,
  buildSyntheticGeoFixtures,
  geoRoutingActive,
  infinitumGeoEnabled,
  loadGeoLock,
  loadV2RayDataset,
  parseGeoIpList,
  parseOfficialSha256Sum,
  readGeoRoutingSettings,
  writeGeoRoutingSettings,
  V2RayGeoDataset,
} from "./index.js";
import { encodeBytesField, encodeMessageField, encodeStringField, encodeVarintField, packBytes } from "./protobuf.js";

const fixtures = buildSyntheticGeoFixtures();
const dataset = V2RayGeoDataset.fromBytes(fixtures.geoip, fixtures.geosite);
const fixtureDir = fileURLToPath(new URL("../fixtures/", import.meta.url));
const GEOIP_SHA256 = "eedb24b3b9fcba27e06b92c0428dab90d9496083091ae4cf39e11387fd99d0e2";
const GEOSITE_SHA256 = "dc4192dd1b644a38276ed06136d26e729fa674d25785adb38c87e040e92376b2";

describe("v2ray geo fixtures", () => {
  it("maps an IP to a country and a domain to a site category", () => {
    expect(dataset.countryForIp("1.2.3.5")).toBe("US");
    expect(dataset.countryForIp("1.2.3.4")).toBe("CA");
    expect(dataset.countryForIp("9.9.9.9")).toBeNull();
    expect(dataset.countryForIp("2001:db8::1")).toBe("FR");
    expect(dataset.countryForIp("2001:db9::1")).toBeNull();
    // IPv4 clients of a dual-stack server arrive as IPv4-mapped IPv6.
    expect(dataset.countryForIp("::ffff:1.2.3.4")).toBe("CA");
    expect(dataset.countryForIp("::ffff:9.9.9.9")).toBeNull();
    expect(dataset.countryForIp("not-an-ip")).toBeNull();
    expect(dataset.categoriesForDomain("www.google.com")).toEqual(["google"]);
    expect(dataset.categoriesForDomain("mail.google.com")).toEqual(["google", "workspace"]);
    expect(dataset.categoriesForDomain("example.cn")).toEqual(["cn"]);
    expect(dataset.categoriesForDomain("fooadservice.example")).toEqual(["ads"]);
    expect(dataset.categoriesForDomain("pinned.example")).toEqual(["pinned"]);
    expect(dataset.categoriesForDomain("other.example")).toEqual([]);
    expect(dataset.categoriesForDomain("person@example.com")).toEqual([]);
  });

  it("reads the committed synthetic dat files", () => {
    const loaded = loadV2RayDataset(fixtureDir);
    expect(loaded.countryForIp("1.2.3.5")).toBe("US");
    expect(loaded.categoriesForDomain("example.cn")).toEqual(["cn"]);
    expect(Buffer.compare(readFileSync(path.join(fixtureDir, "geoip.dat")), Buffer.from(fixtures.geoip))).toBe(0);
    expect(Buffer.compare(readFileSync(path.join(fixtureDir, "geosite.dat")), Buffer.from(fixtures.geosite))).toBe(0);
  });

  it("rejects a truncated list", () => {
    expect(() => parseGeoIpList(Uint8Array.from([0x0a]))).toThrow(/truncated/);
  });

  it("stays off unless both switches are on and refuses identity hints", () => {
    expect(infinitumGeoEnabled({})).toBe(false);
    expect(infinitumGeoEnabled({ INFINITUM_GEO_ENABLED: "false" })).toBe(false);
    expect(infinitumGeoEnabled({ INFINITUM_GEO_ENABLED: "true" })).toBe(true);
    expect(infinitumGeoEnabled({ INFINITUM_GEO_ENABLED: " TRUE " })).toBe(true);
    expect(infinitumGeoEnabled({ INFINITUM_GEO_ENABLED: "1" })).toBe(false);
    expect(geoRoutingActive(false, { geoRouting: true })).toBe(false);
    expect(geoRoutingActive(true, { geoRouting: false })).toBe(false);
    expect(geoRoutingActive(true, { geoRouting: true })).toBe(true);
    expect(() => annotateRouting(dataset, { domain: "cid://infinitum/someone" })).toThrow(EideticError);
    expect(() => annotateRouting(dataset, { ip: "1.2.3.4", domain: "ada@example.com" })).toThrow(/does not match identity/);
    expect(annotateRouting(dataset, { ip: "1.2.3.5", domain: "www.google.com" })).toEqual({
      countryCode: "US",
      categories: ["google"],
      usedForIdentityMatch: false,
    });
  });

  it("fails closed when a checksum does not match and rejects other datasets", () => {
    expect(() => assertChecksumMatch("aa", "bb", "aa", "geoip.dat")).toThrow(/does not match lockfile/);
    expect(() => assertChecksumMatch("aa", "aa", "cc", "geoip.dat")).toThrow(/does not match official/);
    expect(parseOfficialSha256Sum(`${GEOIP_SHA256}  geoip.dat\n`, "geoip.dat")).toBe(GEOIP_SHA256);
    expect(parseOfficialSha256Sum(`${GEOSITE_SHA256}  dlc.dat\n`, "dlc.dat")).toBe(GEOSITE_SHA256);
    expect(() => assertV2FlyUrl("https://github.com/Loyalsoldier/v2ray-rules-dat/releases/download/1/geoip.dat")).toThrow(/GPL-3/);
    expect(() => assertV2FlyUrl("https://github.com/SagerNet/sing-box/releases/download/1/geoip.dat")).toThrow(/GPL-3/);
    const lock = loadGeoLock(readFileSync(fileURLToPath(new URL("../geo.lock.json", import.meta.url)), "utf8"));
    expect(lock.source).toBe("v2fly");
    expect(lock.files.map((file) => [file.name, file.tag, file.sha256, file.license])).toEqual([
      ["geoip.dat", "202611080027", GEOIP_SHA256, "CC-BY-SA-4.0"],
      ["geosite.dat", "20261108011013", GEOSITE_SHA256, "MIT"],
    ]);
    expect(lock.files.every((file) => file.url.includes("github.com/v2fly/"))).toBe(true);
  });

  it("refuses a lockfile whose entries do not pin what they download", () => {
    const text = readFileSync(fileURLToPath(new URL("../geo.lock.json", import.meta.url)), "utf8");
    const mutate = (change: (files: Array<Record<string, unknown>>) => void) => {
      const parsed = JSON.parse(text) as { files: Array<Record<string, unknown>> };
      change(parsed.files);
      return JSON.stringify(parsed);
    };
    expect(() => loadGeoLock(mutate((files) => files.push({ ...files[0] })))).toThrow(/more than once/);
    expect(() => loadGeoLock(mutate((files) => (files[0]!.tag = "202601010000")))).toThrow(/does not match its tag and asset/);
    expect(() => loadGeoLock(mutate((files) => (files[1]!.asset = "geosite.dat")))).toThrow(/does not match its tag and asset/);
    expect(() =>
      loadGeoLock(mutate((files) => (files[0]!.sha256Url = "https://github.com/v2fly/geoip/releases/download/202611080027/cn.dat.sha256sum"))),
    ).toThrow(/own sha256sum/);
    expect(() => loadGeoLock(mutate((files) => (files[0] = null as unknown as Record<string, unknown>)))).toThrow(/not an object/);
    // Not an object at all, or fields that are not text: the lockfile's own refusal, never a TypeError.
    expect(() => loadGeoLock("null")).toThrow(/must list v2fly releases/);
    expect(() => loadGeoLock("[]")).toThrow(/must list v2fly releases/);
    const url = JSON.parse(text).files[0].url as string;
    expect(() => loadGeoLock(mutate((files) => (files[0]!.url = [url])))).toThrow(/not text/);
    expect(() => loadGeoLock(mutate((files) => (files[0]!.sha256Url = [`${url}.sha256sum`])))).toThrow(/not text/);
    expect(() => loadGeoLock(mutate((files) => (files[0]!.sha256 = ["a".repeat(64)])))).toThrow(/is not sha256/);
  });

  it("reads a sha256sum file by asset name and refuses an ambiguous one", () => {
    const lines = (...items: string[]) => `${items.join("\n")}\n`;
    expect(parseOfficialSha256Sum(lines(`${GEOSITE_SHA256}  other.dat`, `${GEOIP_SHA256} *geoip.dat`), "geoip.dat")).toBe(GEOIP_SHA256);
    expect(parseOfficialSha256Sum(lines("# comment", GEOIP_SHA256.toUpperCase()), "geoip.dat")).toBe(GEOIP_SHA256);
    expect(() => parseOfficialSha256Sum(lines(GEOIP_SHA256, GEOSITE_SHA256), "geoip.dat")).toThrow(/more than one unnamed/);
    expect(() => parseOfficialSha256Sum(lines(`${GEOSITE_SHA256}  other.dat`), "geoip.dat")).toThrow(/no entry for geoip.dat/);
    expect(() => parseOfficialSha256Sum(lines("", ""), "geoip.dat")).toThrow(/empty/);
    expect(() => parseOfficialSha256Sum("<html>Not Found</html>", "geoip.dat")).toThrow(/not a sha256sum line/);
  });

  it("persists the geo routing toggle and defaults to off", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "eidetic-geo-"));
    const file = path.join(dir, "settings.json");
    expect(readGeoRoutingSettings(file)).toEqual({ geoRouting: false });
    expect(writeGeoRoutingSettings(file, true)).toEqual({ geoRouting: true });
    expect(readGeoRoutingSettings(file)).toEqual({ geoRouting: true });
    writeGeoRoutingSettings(file, false);
    expect(readGeoRoutingSettings(file).geoRouting).toBe(false);
    writeFileSync(file, "{");
    expect(readGeoRoutingSettings(file).geoRouting).toBe(false);
  });

  it("parses IPv4 and IPv6 strictly", () => {
    expect(parseIp("192.0.2.1")).toEqual(Uint8Array.from([192, 0, 2, 1]));
    expect(parseIp("::")).toEqual(new Uint8Array(16));
    expect(parseIp("::ffff:192.0.2.1")?.slice(10)).toEqual(Uint8Array.from([0xff, 0xff, 192, 0, 2, 1]));
    expect(parseIp("2001:db8::1")?.[15]).toBe(1);
    for (const bad of ["192.0.2", "192.0.2.256", "01.2.3.4", "1::2::3", "::1:2:3:4:5:6:7:8", "1:2:3:4:5:6:7:8::", "1:2:3:4:5:6:7", "fe80::1%eth0", "10.0.0.0/8", ""]) {
      expect(parseIp(bad), bad).toBeNull();
    }
  });

  it("answers countries only from two-letter country lists, not from PRIVATE / CLOUDFLARE style lists", () => {
    const list = (code: string, ip: number[], prefix: number) => [
      ...encodeStringField(1, code),
      ...encodeMessageField(2, [...encodeBytesField(1, Uint8Array.from(ip)), ...encodeVarintField(2, prefix)]),
    ];
    const geoip = packBytes([
      encodeMessageField(1, list("US", [104, 16, 0, 0], 12)),
      encodeMessageField(1, list("CLOUDFLARE", [104, 16, 0, 0], 13)),
      encodeMessageField(1, list("au", [1, 1, 1, 0], 24)),
      encodeMessageField(1, list("GOOGLE", [1, 1, 1, 0], 24)),
      encodeMessageField(1, list("PRIVATE", [10, 0, 0, 0], 8)),
    ]);
    const data = V2RayGeoDataset.fromBytes(geoip, packBytes([]));
    // A longer CLOUDFLARE prefix used to win; a tied GOOGLE prefix used to make the answer ambiguous (null).
    expect(data.countryForIp("104.16.1.1")).toBe("US");
    expect(data.countryForIp("1.1.1.1")).toBe("AU");
    expect(data.countryForIp("10.1.2.3")).toBeNull();
  });

  it("finds IPv6 ranges shorter and longer than the 16-bit lookup key", () => {
    const list = (code: string, ip: number[], prefix: number) => [
      ...encodeStringField(1, code),
      ...encodeMessageField(2, [...encodeBytesField(1, Uint8Array.from([...ip, ...new Array(16 - ip.length).fill(0)])), ...encodeVarintField(2, prefix)]),
    ];
    const geoip = packBytes([
      encodeMessageField(1, list("DE", [0x2a, 0x00], 12)),
      encodeMessageField(1, list("NL", [0x2a, 0x02, 0x00, 0x10], 32)),
      encodeMessageField(1, list("JP", [0x24, 0x00], 7)),
      encodeMessageField(1, list("GB", [0x20, 0x01, 0x0d, 0xb8], 32)),
    ]);
    const data = V2RayGeoDataset.fromBytes(geoip, packBytes([]));
    expect(data.countryForIp("2a00:1::1")).toBe("DE");
    expect(data.countryForIp("2a0f:ffff::1")).toBe("DE");
    expect(data.countryForIp("2a02:10::1")).toBe("NL");
    expect(data.countryForIp("2a10::1")).toBeNull();
    expect(data.countryForIp("2500::1")).toBe("JP");
    expect(data.countryForIp("2001:db8:1::1")).toBe("GB");
    expect(data.countryForIp("2001:db9::1")).toBeNull();
  });
});
