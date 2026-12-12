// © Infinitum Corporation®. All rights reserved.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseAuditCliArgs } from "./audit-cli-args.js";

const HASH = "a".repeat(64);

describe("parseAuditCliArgs", () => {
  it("accepts every documented form", () => {
    expect(parseAuditCliArgs(["public-key"])).toMatchObject({ kind: "run", command: "public-key" });
    expect(parseAuditCliArgs(["export"])).toMatchObject({ kind: "run", command: "export", out: undefined });
    expect(parseAuditCliArgs(["export", "--", "--out", "x.json"])).toMatchObject({ kind: "run", out: "x.json" });
    expect(parseAuditCliArgs(["verify"])).toMatchObject({ kind: "run", command: "verify", anchors: [], signLegacy: false });
    expect(parseAuditCliArgs(["verify", "--sign-legacy", "--anchor", `1:${HASH}`, "--anchor", `2:${HASH}`])).toMatchObject({
      kind: "run",
      signLegacy: true,
      anchors: [`1:${HASH}`, `2:${HASH}`],
    });
    expect(parseAuditCliArgs(["verify", "--file", "e.json", "--key", "k.pem", "--anchor", `3:${HASH}`])).toMatchObject({
      kind: "run",
      file: "e.json",
      key: "k.pem",
      anchors: [`3:${HASH}`],
    });
  });

  it("treats a lone --help or -h as help, and refuses it mixed with anything else", () => {
    expect(parseAuditCliArgs(["--help"])).toEqual({ kind: "help" });
    expect(parseAuditCliArgs(["--", "-h"])).toEqual({ kind: "help" });
    expect(parseAuditCliArgs(["verify", "--help"]).kind).toBe("refuse");
    expect(parseAuditCliArgs(["export", "-h", "--out", "x.json"]).kind).toBe("refuse");
  });

  it("refuses a missing or unknown command", () => {
    expect(parseAuditCliArgs([])).toMatchObject({ kind: "refuse", reason: "no command given" });
    expect(parseAuditCliArgs(["verfy"])).toMatchObject({ kind: "refuse", reason: 'unknown command "verfy"' });
    expect(parseAuditCliArgs(["--file", "e.json"]).kind).toBe("refuse");
  });

  it("refuses mistyped, misplaced and stray arguments instead of ignoring them", () => {
    for (const argv of [
      ["verify", "--fiel", "e.json"],
      ["verify", "--dry-run"],
      ["verify", "e.json"],
      ["export", "--file", "e.json"],
      ["export", "--sign-legacy"],
      ["export", "out.json"],
      ["public-key", "--out", "k.pem"],
      ["public-key", "extra"],
    ]) {
      expect(parseAuditCliArgs(argv).kind, argv.join(" ")).toBe("refuse");
    }
  });

  it("refuses a flag whose value is missing or is the next flag", () => {
    expect(parseAuditCliArgs(["export", "--out"])).toMatchObject({ kind: "refuse", reason: "--out needs a value" });
    expect(parseAuditCliArgs(["export", "--out", ""])).toMatchObject({ kind: "refuse", reason: "--out needs a value" });
    expect(parseAuditCliArgs(["verify", "--file", "--key", "k.pem"])).toMatchObject({ kind: "refuse", reason: "--file needs a value" });
    expect(parseAuditCliArgs(["verify", "--file", "e.json", "--key"])).toMatchObject({ kind: "refuse", reason: "--key needs a value" });
    expect(parseAuditCliArgs(["verify", "--anchor"]).kind).toBe("refuse");
  });

  it("refuses a flag given twice, so it is never a guess which one won", () => {
    expect(parseAuditCliArgs(["verify", "--file", "a.json", "--file", "b.json"])).toMatchObject({ reason: "--file given twice" });
    expect(parseAuditCliArgs(["verify", "--file", "a.json", "--key", "a.pem", "--key", "b.pem"])).toMatchObject({ reason: "--key given twice" });
    expect(parseAuditCliArgs(["export", "--out", "a.json", "--out", "b.json"])).toMatchObject({ reason: "--out given twice" });
    expect(parseAuditCliArgs(["verify", "--sign-legacy", "--sign-legacy"])).toMatchObject({ reason: "--sign-legacy given twice" });
  });

  it("refuses combinations where one flag would be silently ignored", () => {
    expect(parseAuditCliArgs(["verify", "--key", "k.pem"])).toMatchObject({ kind: "refuse", reason: expect.stringMatching(/--key pins the signer/) });
    expect(parseAuditCliArgs(["verify", "--file", "e.json", "--sign-legacy"])).toMatchObject({
      kind: "refuse",
      reason: expect.stringMatching(/--sign-legacy .* cannot be combined with --file/),
    });
    expect(parseAuditCliArgs(["export", "--anchor", `1:${HASH}`])).toMatchObject({ reason: expect.stringMatching(/--anchor goes with verify/) });
  });
});

describe("audit-cli argument gate (child process)", () => {
  const cwd = mkdtempSync(join(tmpdir(), "eidetic-audit-args-"));
  afterAll(() => rmSync(cwd, { recursive: true, force: true }));

  function run(args: string[]) {
    return spawnSync(process.execPath, ["--import", "tsx", join(__dirname, "audit-cli.ts"), ...args], {
      // tsx resolves from the package folder; INIT_CWD points any output file at the empty temp folder.
      cwd: join(__dirname, ".."),
      encoding: "utf8",
      // An unreachable database: if the gate let anything through, the run would fail to connect instead.
      env: { ...process.env, DEMO_MODE: "true", DATABASE_URL: "postgres://nobody:nothing@127.0.0.1:1/none", INIT_CWD: cwd },
      timeout: 60_000,
    });
  }

  it("prints usage and exits 0 for --help without opening anything", () => {
    const result = run(["--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/Usage: audit-cli\.ts/);
  }, 120_000);

  it("exits 2 before connecting or writing for a mistyped flag or a missing value", () => {
    for (const args of [
      ["verify", "--fiel", "export.json"],
      ["export", "--out", "--anchor", `1:${HASH}`],
      ["export", "--out"],
      ["verify", "--file", "export.json", "--sign-legacy"],
    ]) {
      const result = run(args);
      expect(result.status, args.join(" ")).toBe(2);
      expect(result.stderr).toMatch(/Usage: audit-cli\.ts/);
      expect(result.stderr).not.toMatch(/ECONNREFUSED|connect/i);
    }
    // Nothing was written: no file named after a flag, no default export.
    expect(readdirSync(cwd)).toEqual([]);
    expect(existsSync(join(cwd, "--anchor"))).toBe(false);
  }, 240_000);
});
