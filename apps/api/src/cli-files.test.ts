// © Infinitum Corporation®. All rights reserved.

import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fromInvocationDir, writeOwnerOnly } from "./cli-files.js";

const dir = mkdtempSync(join(tmpdir(), "eidetic-cli-files-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("fromInvocationDir", () => {
  it("resolves against INIT_CWD, falls back to the working directory, and leaves absolute paths alone", () => {
    expect(fromInvocationDir("export.json", { INIT_CWD: dir }, tmpdir())).toBe(join(dir, "export.json"));
    expect(fromInvocationDir("export.json", {}, dir)).toBe(join(dir, "export.json"));
    expect(fromInvocationDir("export.json", { INIT_CWD: "" }, dir)).toBe(join(dir, "export.json"));
    const absolute = resolve(dir, "a.pem");
    expect(fromInvocationDir(absolute, { INIT_CWD: tmpdir() }, tmpdir())).toBe(absolute);
  });
});

describe("writeOwnerOnly", () => {
  it("creates and replaces a file, leaving no temporary file behind", () => {
    const target = join(dir, "out.json");
    writeOwnerOnly(target, "first\n");
    writeOwnerOnly(target, "second\n");
    expect(readFileSync(target, "utf8")).toBe("second\n");
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  // Windows has no owner/group/other permission bits to check.
  it.skipIf(process.platform === "win32")("takes read access away from others when it replaces a readable file", () => {
    const target = join(dir, "shared.json");
    writeFileSync(target, "old\n");
    chmodSync(target, 0o644);
    writeOwnerOnly(target, "new\n");
    expect(statSync(target).mode & 0o777).toBe(0o600);
  });

  it("fails without leaving anything behind when the folder does not exist", () => {
    expect(() => writeOwnerOnly(join(dir, "missing", "out.json"), "x")).toThrow(/ENOENT/);
  });
});
