// © Infinitum Corporation®. All rights reserved.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "@eidetic/contracts";
import { createMemoryRuntime, seedReferenceData } from "@eidetic/pipeline";
import { createApp } from "./app.js";

// The offline auditor path: `audit-cli verify --file export.json --key public.pem` needs no database and is what an
// outside auditor runs, so its exit code and verdict are part of the product.
const dir = mkdtempSync(join(tmpdir(), "eidetic-audit-cli-"));
let exportJson = "";
let publicKeyPem = "";

function runVerify(args: string[]) {
  const result = spawnSync(process.execPath, ["--import", "tsx", join(__dirname, "audit-cli.ts"), "verify", ...args], {
    cwd: join(__dirname, ".."),
    encoding: "utf8",
    env: { ...process.env, DEMO_MODE: "true", DATABASE_URL: "" },
    timeout: 60_000,
  });
  const verdict = JSON.parse(result.stdout) as { ok: boolean; keyPinned?: boolean; errors: string[] };
  return { status: result.status, verdict, stderr: result.stderr };
}

beforeAll(async () => {
  const runtime = createMemoryRuntime();
  await seedReferenceData(runtime.repos, { demoMode: true });
  const app = createApp({
    service: runtime.service,
    repos: runtime.repos,
    authenticate: async (header) =>
      header?.startsWith("Bearer ") ? runtime.repos.actors.findByTokenHash(sha256Hex(header.slice(7).trim())) : null,
    demoMode: true,
    matcherMode: "mock",
    milEnabled: false,
    dbPing: async () => true,
    adapters: { policy: "local" },
  });
  const res = await app.request("/v1/audit/export", { headers: { authorization: "Bearer dev-auditor" } });
  exportJson = await res.text();
  publicKeyPem = (JSON.parse(exportJson) as { publicKeyPem: string }).publicKeyPem;
}, 60_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("audit-cli verify --file", () => {
  it("passes an untouched export pinned to its own key, and warns when no key is pinned", () => {
    const file = join(dir, "good.json");
    const key = join(dir, "good.pem");
    writeFileSync(file, exportJson);
    writeFileSync(key, publicKeyPem);
    const pinned = runVerify(["--file", file, "--key", key]);
    expect(pinned.status).toBe(0);
    expect(pinned.verdict).toMatchObject({ ok: true, keyPinned: true });
    const unpinned = runVerify(["--file", file]);
    expect(unpinned.status).toBe(0);
    expect(unpinned.verdict.keyPinned).toBe(false);
    expect(unpinned.stderr).toMatch(/no --key given/);
  }, 120_000);

  it("refuses an empty key file instead of checking against the export's own key, and accepts a CRLF key file", () => {
    const file = join(dir, "good.json");
    writeFileSync(file, exportJson);
    const empty = join(dir, "empty.pem");
    writeFileSync(empty, "\r\n");
    const blank = runVerify(["--file", file, "--key", empty]);
    expect(blank.status).toBe(1);
    expect(blank.verdict).toMatchObject({ ok: false, errors: ["the pinned verifier key is empty"] });
    expect(blank.stderr).not.toMatch(/no --key given/);
    const crlf = join(dir, "crlf.pem");
    writeFileSync(crlf, publicKeyPem.replace(/\r?\n/g, "\r\n"));
    expect(runVerify(["--file", file, "--key", crlf]).verdict).toMatchObject({ ok: true, keyPinned: true });
  }, 120_000);

  it("fails an edited export, a different pinned key, and a missing file with exit code 1", () => {
    const edited = JSON.parse(exportJson) as { entries: Array<{ actorId: string }> };
    edited.entries[0]!.actorId = "someone-else";
    const editedFile = join(dir, "edited.json");
    writeFileSync(editedFile, JSON.stringify(edited));
    expect(runVerify(["--file", editedFile]).status).toBe(1);

    const goodFile = join(dir, "good.json");
    const otherKey = join(dir, "other.pem");
    writeFileSync(otherKey, publicKeyPem.replace(/[A-Za-z]/, (c) => (c === "A" ? "B" : "A")));
    const wrongKey = runVerify(["--file", goodFile, "--key", otherKey]);
    expect(wrongKey.status).toBe(1);
    expect(wrongKey.verdict.ok).toBe(false);

    const missing = runVerify(["--file", join(dir, "nope.json")]);
    expect(missing.status).toBe(1);
    expect(missing.verdict.errors[0]).toMatch(/could not be read/);
  }, 120_000);
});

describe("audit-cli settings and usage", () => {
  // An address nothing listens on: if the CLI touched the database these runs would fail with a connection error.
  const unreachable = "postgres://nobody:nothing@127.0.0.1:1/none";

  function run(args: string[], env: Record<string, string>) {
    return spawnSync(process.execPath, ["--import", "tsx", join(__dirname, "audit-cli.ts"), ...args], {
      cwd: join(__dirname, ".."),
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL: unreachable, ...env },
      timeout: 60_000,
    });
  }

  it("prints the usage and exits 2 for an unknown command, without opening the database", () => {
    const result = run(["nonsense"], { DEMO_MODE: "true" });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/Usage: audit-cli\.ts/);
    expect(result.stderr).not.toMatch(/ECONNREFUSED|connect/i);
  }, 120_000);

  it("refuses verify --key without --file instead of ignoring the key, without opening the database", () => {
    const result = run(["verify", "--key", "public.pem"], { DEMO_MODE: "true" });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/--key pins the signer of an export file/);
    expect(result.stderr).not.toMatch(/ECONNREFUSED|connect/i);
  }, 120_000);

  it("refuses wrong production settings before migrating the database", () => {
    const result = run(["export"], {
      DEMO_MODE: "false",
      AUDIT_ED25519_PRIVATE_KEY: "",
      AUDIT_ED25519_KEY_PATH: "",
      AUDIT_SIGNER: "env",
      OPENBAO_ADDR: "",
      OPENBAO_TOKEN: "",
      EIDETIC_DEV_BEARER: "",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/Refusing to start without OpenBao Transit or an Ed25519 private key/);
    expect(result.stderr).not.toMatch(/ECONNREFUSED/);
  }, 120_000);
});
