// © Infinitum Corporation®. All rights reserved.

import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The root scripts (pnpm demo, pnpm geo:routing) are run as child processes. Only the paths that exit before doing
// anything are covered: help, and refused arguments. A refused geo-routing call must not write data/settings.json.
const ROOT = join(__dirname, "..", "..", "..");
const DEMO_USAGE = "Usage: pnpm demo [-- --http]  (in-memory story; --http talks to the API at API_URL)";
const GEO_USAGE = "Usage: pnpm geo:routing [-- --on | --off | --status]";
const SETTINGS = join(ROOT, "data", "settings.json");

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
