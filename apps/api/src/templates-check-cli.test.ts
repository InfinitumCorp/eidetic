// © Infinitum Corporation®. All rights reserved.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// The argument gate of `pnpm templates:check` runs before any database or store access. A mistyped flag must stop the
// run with exit 2 and touch nothing, because the only real flag deletes biometric files.
const dir = mkdtempSync(join(tmpdir(), "eidetic-templates-check-cli-"));
const store = join(dir, "templates");
mkdirSync(store);
const leftover = join(store, "orphan.bin");
writeFileSync(leftover, "not a template");

function run(args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", join(__dirname, "templates-check-cli.ts"), ...args], {
    cwd: join(__dirname, ".."),
    encoding: "utf8",
    // An unreachable database: if the gate ever let a bad run through, it would fail loudly instead of passing.
    env: { ...process.env, DEMO_MODE: "true", BIOMETRIC_STORE_PATH: store, DATABASE_URL: "postgres://nobody@127.0.0.1:1/none" },
    timeout: 60_000,
  });
}

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("templates-check-cli arguments", () => {
  it.each([["--delete-leftover"], ["--delete-leftovers", "--force"], ["delete-leftovers"], ["--", "-d"], ["--help", "--delete-leftovers"]])(
    "refuses %j with exit 2 and the usage line, leaving the store untouched",
    (...args) => {
      const result = run(args);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("Usage: pnpm templates:check [-- --delete-leftovers]");
      expect(result.stdout).toBe("");
      expect(existsSync(leftover)).toBe(true);
    },
    60_000,
  );

  it.each([["--help"], ["-h"], ["--", "--help"]])(
    "prints usage for %j and exits 0 without connecting",
    (...args) => {
      const result = run(args);
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe("Usage: pnpm templates:check [-- --delete-leftovers]");
      expect(existsSync(leftover)).toBe(true);
    },
    60_000,
  );
});
