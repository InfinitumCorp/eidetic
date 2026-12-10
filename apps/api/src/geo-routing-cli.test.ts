// © Infinitum Corporation®. All rights reserved.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

// `pnpm geo:routing` must switch the same settings file the API reads (GEO_SETTINGS_PATH) and report the process
// opt-in as the API reads it.
const dir = mkdtempSync(join(tmpdir(), "eidetic-geo-cli-"));
const script = join(__dirname, "..", "..", "..", "scripts", "geo-routing.ts");
// Run from an empty directory (no .env, no data/), so tsx is loaded by its resolved address.
const tsx = pathToFileURL(createRequire(__filename).resolve("tsx")).href;

function run(args: string[], env: Record<string, string>) {
  const result = spawnSync(process.execPath, ["--import", tsx, script, ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("geo:routing CLI", () => {
  it("writes the file named by GEO_SETTINGS_PATH and reads INFINITUM_GEO_ENABLED like the API", () => {
    const file = join(dir, "custom", "geo-settings.json");
    const on = run(["--on"], { GEO_SETTINGS_PATH: file, INFINITUM_GEO_ENABLED: " TRUE " });
    expect(on.status).toBe(0);
    expect(JSON.parse(on.stdout)).toMatchObject({ geoRouting: true, processOptIn: true, active: true, settings: file });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ geoRouting: true });
    expect(existsSync(join(dir, "data", "settings.json"))).toBe(false);

    const status = run(["--status"], { GEO_SETTINGS_PATH: file, INFINITUM_GEO_ENABLED: "false" });
    expect(JSON.parse(status.stdout)).toMatchObject({ geoRouting: true, processOptIn: false, active: false });
    // A switch is not audited from the command line and says so; a status read does not warn.
    expect(on.stderr).toMatch(/not in the audit log/);
    expect(status.stderr).not.toMatch(/audit log/);
  }, 60_000);

  it("refuses an opt-in value the API would refuse", () => {
    const result = run(["--status"], { GEO_SETTINGS_PATH: join(dir, "x.json"), INFINITUM_GEO_ENABLED: "yes" });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/INFINITUM_GEO_ENABLED must be true or false/);
  }, 60_000);
});
