// © Infinitum Corporation®. All rights reserved.

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseCliArgs } from "./cli-args.js";

describe("parseCliArgs", () => {
  it("runs with no args or only the pnpm separator", () => {
    expect(parseCliArgs([])).toEqual({ kind: "run", flags: new Set() });
    expect(parseCliArgs(["--"])).toEqual({ kind: "run", flags: new Set() });
  });

  it("returns allowed flags", () => {
    expect(parseCliArgs(["--", "--delete-leftovers"], ["--delete-leftovers"])).toEqual({ kind: "run", flags: new Set(["--delete-leftovers"]) });
  });

  it.each([[["--help"]], [["-h"]], [["--", "--help", "-h"]]])("treats %j as help", (argv) => {
    expect(parseCliArgs(argv, ["--x"])).toEqual({ kind: "help" });
  });

  it.each([
    [["--dry-run"], [], ["--dry-run"]],
    [["--delete-leftover"], ["--delete-leftovers"], ["--delete-leftover"]],
    [["--help", "--delete-leftovers"], ["--delete-leftovers"], ["--help"]],
    [["-d"], ["--delete-leftovers"], ["-d"]],
    [["--DELETE-LEFTOVERS"], ["--delete-leftovers"], ["--DELETE-LEFTOVERS"]],
  ])("refuses %j (allowed %j)", (argv, allowed, unknown) => {
    expect(parseCliArgs(argv, allowed)).toEqual({ kind: "refuse", unknown });
  });
});

// The no-flag operator CLIs: consent:sweep purges templates for good and templates:reseal rewrites every template.
// Neither may treat an imagined flag such as --dry-run as permission to run. The gate fires before any DB access, so an
// unreachable database proves nothing ran: a bad run would fail with a connection error, not exit 2 with usage.
function run(cli: string, args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", join(__dirname, cli), ...args], {
    cwd: join(__dirname, ".."),
    encoding: "utf8",
    env: { ...process.env, DEMO_MODE: "true", DATABASE_URL: "postgres://nobody@127.0.0.1:1/none" },
    timeout: 60_000,
  });
}

describe.each([
  ["consent-cli.ts", "Usage: pnpm consent:sweep"],
  ["templates-cli.ts", "Usage: pnpm templates:reseal"],
])("%s arguments", (cli, usage) => {
  it.each([["--dry-run"], ["--", "--force"], ["--help", "now"]])(
    "refuses %j with exit 2 before connecting",
    (...args) => {
      const result = run(cli, args);
      expect(result.status).toBe(2);
      expect(result.stderr.trim()).toBe(usage);
      expect(result.stdout).toBe("");
    },
    60_000,
  );

  it(
    "prints usage for --help and exits 0",
    () => {
      const result = run(cli, ["--", "--help"]);
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe(usage);
    },
    60_000,
  );
});
