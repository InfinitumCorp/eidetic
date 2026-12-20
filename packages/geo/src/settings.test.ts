// © Infinitum Corporation®. All rights reserved.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defaultGeoDataDir,
  defaultGeoSettingsPath,
  readGeoRoutingSettings,
  repoRootFromCwd,
  writeGeoRoutingSettings,
} from "./settings.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "eidetic-geo-settings-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("geo routing paths", () => {
  it("resolves to the repository root from an app directory", () => {
    const root = path.resolve(path.sep, "srv", "eidetic");
    for (const app of ["api", "admin", "reviewer"]) {
      expect(repoRootFromCwd(path.join(root, "apps", app))).toBe(root);
    }
    expect(repoRootFromCwd(root)).toBe(root);
    expect(defaultGeoDataDir(path.join(root, "apps", "api"))).toBe(path.join(root, "data", "geo"));
    expect(defaultGeoSettingsPath(root)).toBe(path.join(root, "data", "settings.json"));
  });
});

describe("geo routing settings", () => {
  it("is off when the file is missing", () => {
    expect(readGeoRoutingSettings(path.join(dir, "settings.json"))).toEqual({ geoRouting: false });
  });

  it.each(["", "{not json", "null", "[]", "true", '{"geoRouting":"true"}', '{"geoRouting":1}'])(
    "is off for the content %j",
    (content) => {
      const file = path.join(dir, "settings.json");
      writeFileSync(file, content);
      expect(readGeoRoutingSettings(file)).toEqual({ geoRouting: false });
    },
  );

  it("writes, creating the directory, and reads back both states", () => {
    const file = path.join(dir, "data", "settings.json");
    expect(writeGeoRoutingSettings(file, true)).toEqual({ geoRouting: true });
    expect(readGeoRoutingSettings(file)).toEqual({ geoRouting: true });
    writeGeoRoutingSettings(file, false);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ geoRouting: false });
    expect(readdirSync(path.dirname(file))).toEqual(["settings.json"]);
  });

  it.skipIf(process.platform === "win32")("keeps the file private to its owner", () => {
    const file = path.join(dir, "settings.json");
    writeGeoRoutingSettings(file, true);
    expect(statSync(file).mode & 0o077).toBe(0);
  });

  it("leaves no temporary file behind when the write cannot replace the target", () => {
    const file = path.join(dir, "settings.json");
    mkdirSync(file);
    expect(() => writeGeoRoutingSettings(file, true)).toThrow();
    expect(existsSync(`${file}.${process.pid}.tmp`)).toBe(false);
    expect(readdirSync(dir)).toEqual(["settings.json"]);
  });
});
