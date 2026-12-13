// © Infinitum Corporation®. All rights reserved.

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// dev:memory binds a port and runs until killed, so these cases only cover the paths that exit before serving:
// the argument gate (help / unknown flags) and the production refusal. PORT=1 makes an accidental start fail fast
// instead of hanging the test until the timeout.
const USAGE = "Usage: pnpm dev:memory [-- --seed]  (in-memory dev API; --seed adds a synthetic review queue)";

function run(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, ["--import", "tsx", join(__dirname, "dev-memory.ts"), ...args], {
    cwd: join(__dirname, ".."),
    encoding: "utf8",
    env: { ...process.env, NODE_ENV: "development", DEMO_MODE: "true", PORT: "1", ...env },
    timeout: 60_000,
  });
}

describe("dev-memory arguments", () => {
  it.each([["--sed"], ["--", "--seed", "--force"], ["--help", "--seed"], ["seed"]])(
    "refuses %j with exit 2 before starting",
    (...args) => {
      const result = run(args);
      expect(result.status).toBe(2);
      expect(result.stderr.trim()).toBe(USAGE);
      expect(result.stdout).toBe("");
    },
    60_000,
  );

  it(
    "prints usage for --help and exits 0",
    () => {
      const result = run(["--", "--help"]);
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe(USAGE);
    },
    60_000,
  );

  it.each([[{ NODE_ENV: "production" }], [{ DEMO_MODE: "false" }]])(
    "refuses to start with %j even when --seed is valid",
    (env) => {
      const result = run(["--seed"], env);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("dev:memory is a local development server");
      expect(result.stdout).toBe("");
    },
    60_000,
  );
});
