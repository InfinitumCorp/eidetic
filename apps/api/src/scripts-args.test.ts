// © Infinitum Corporation®. All rights reserved.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The root scripts (pnpm demo, pnpm geo:routing, pnpm openapi, the fetch scripts) are run as child processes. Only the paths that exit before doing
// anything are covered: help, and refused arguments. A refused geo-routing call must not write data/settings.json.
const ROOT = join(__dirname, "..", "..", "..");
const DEMO_USAGE = "Usage: pnpm demo [-- --http]  (in-memory story; --http talks to the API at API_URL)";
const GEO_USAGE = "Usage: pnpm geo:routing [-- --on | --off | --status]";
const SETTINGS = join(ROOT, "data", "settings.json");
const OPENAPI_USAGE = "Usage: pnpm openapi [-- --check]  (writes docs/openapi.json; --check only verifies it is current)";
const OPENAPI_DOC = join(ROOT, "docs", "openapi.json");

function run(script: string, args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts", script), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    // An accidental --http run would hit a closed port and fail instead of reaching a real API.
    env: { ...process.env, API_URL: "http://127.0.0.1:1" },
    timeout: 60_000,
  });
}

function settingsStamp(): string {
  return existsSync(SETTINGS) ? `${statSync(SETTINGS).mtimeMs}:${statSync(SETTINGS).size}` : "missing";
}

describe("scripts/demo.ts arguments", () => {
  it.each([["--htp"], ["http"], ["--", "--http", "--seed"], ["--help", "--http"]])(
    "refuses %j with exit 2 before running the story",
    (...args) => {
      const result = run("demo.ts", args);
      expect(result.status).toBe(2);
      expect(result.stderr.trim()).toBe(DEMO_USAGE);
      expect(result.stdout).toBe("");
    },
    60_000,
  );

  it(
    "prints usage for --help and exits 0",
    () => {
      const result = run("demo.ts", ["--", "-h"]);
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe(DEMO_USAGE);
    },
    60_000,
  );
});

describe("scripts/geo-routing.ts arguments", () => {
  it.each([["--enable"], ["--on", "--status"], ["--on", "--off"], ["--off", "--off"], ["--help", "--on"]])(
    "refuses %j with exit 2 and leaves the settings file alone",
    (...args) => {
      const before = settingsStamp();
      const result = run("geo-routing.ts", args);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(GEO_USAGE);
      expect(result.stdout).toBe("");
      expect(settingsStamp()).toBe(before);
    },
    60_000,
  );

  it(
    "prints usage for --help and exits 0 without touching settings",
    () => {
      const before = settingsStamp();
      const result = run("geo-routing.ts", ["--", "--help"]);
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe(GEO_USAGE);
      expect(settingsStamp()).toBe(before);
    },
    60_000,
  );
});

describe("scripts/openapi.ts arguments", () => {
  function docStamp(): string {
    return `${statSync(OPENAPI_DOC).mtimeMs}:${readFileSync(OPENAPI_DOC, "utf8")}`;
  }

  it.each([["--chek"], ["check"], ["--check", "--write"], ["--help", "--check"]])(
    "refuses %j with exit 2 and does not rewrite docs/openapi.json",
    (...args) => {
      const before = docStamp();
      const result = run("openapi.ts", args);
      expect(result.status).toBe(2);
      expect(result.stderr.trim()).toBe(OPENAPI_USAGE);
      expect(result.stdout).toBe("");
      expect(docStamp()).toBe(before);
    },
    60_000,
  );

  it(
    "prints usage for --help and exits 0",
    () => {
      const result = run("openapi.ts", ["--", "-h"]);
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe(OPENAPI_USAGE);
    },
    60_000,
  );

  it(
    "--check confirms the committed document is current without writing it",
    () => {
      const before = docStamp();
      const result = run("openapi.ts", ["--", "--check"]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("is up to date.");
      expect(docStamp()).toBe(before);
    },
    60_000,
  );
});

// The fetch scripts take no flags. Only refusal and help are run here: both exit before any network request, and a
// refused run must not create or change its destination directory.
const FETCH_SCRIPTS = [
  {
    script: "fetch-geo-dat.ts",
    usage: "Usage: pnpm geo:fetch  (downloads the pinned v2fly geoip.dat and geosite.dat into data/geo; takes no flags)",
    dir: join(ROOT, "data", "geo"),
  },
  {
    script: "fetch-mediapipe-model.ts",
    usage:
      "Usage: pnpm matcher:fetch-mediapipe-model  (downloads the pinned BlazeFace model into data/models/mediapipe; takes no flags)",
    dir: join(ROOT, "data", "models", "mediapipe"),
  },
  {
    script: "fetch-opencv-zoo-models.ts",
    usage:
      "Usage: pnpm matcher:fetch-models  (downloads the pinned YuNet and SFace ONNX weights into data/models/opencv-zoo; takes no flags)",
    dir: join(ROOT, "data", "models", "opencv-zoo"),
  },
] as const;

function dirStamp(dir: string): string {
  return existsSync(dir) ? `${statSync(dir).mtimeMs}` : "missing";
}

describe.each(FETCH_SCRIPTS)("scripts/$script arguments", ({ script, usage, dir }) => {
  it.each([["--dry-run"], ["--force"], ["--", "--check"], ["--help", "--force"]])(
    "refuses %j with exit 2 before downloading",
    (...args) => {
      const before = dirStamp(dir);
      const result = run(script, args);
      expect(result.status).toBe(2);
      expect(result.stderr.trim()).toBe(usage);
      expect(result.stdout).toBe("");
      expect(dirStamp(dir)).toBe(before);
    },
    60_000,
  );

  it(
    "prints usage for --help and exits 0 without downloading",
    () => {
      const before = dirStamp(dir);
      const result = run(script, ["--", "--help"]);
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe(usage);
      expect(dirStamp(dir)).toBe(before);
    },
    60_000,
  );
});
