// © Infinitum Corporation®. All rights reserved.
// Files that hold keys or local settings must be ignored by git, so `git add .` cannot commit them.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readEnv } from "./env.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** git check-ignore: exit 0 means ignored, 1 means not ignored. --no-index judges the rules alone. */
function ignored(file: string): boolean {
  const result = spawnSync("git", ["check-ignore", "--no-index", "-q", "--", file], { cwd: root });
  if (result.status !== 0 && result.status !== 1) throw new Error(`git check-ignore failed for ${file}`);
  return result.status === 0;
}

describe.skipIf(!existsSync(path.join(root, ".git")))("git ignore rules for secret files", () => {
  it("ignores every demo key the API writes", () => {
    const env = readEnv();
    for (const file of [env.demoKeyPath, env.demoInf512KeyPath, env.demoTemplateKeyPath]) {
      const relative = path.relative(process.cwd(), file);
      expect(ignored(relative), relative).toBe(true);
    }
  });

  it("ignores other key files under data/ and local env files anywhere", () => {
    for (const file of [
      "data/openbao.key",
      "data/signing.pem",
      ".env",
      ".env.local",
      ".env.production",
      "apps/api/.env",
      "apps/admin/.env.development.local",
    ]) {
      expect(ignored(file), file).toBe(true);
    }
  });

  it("keeps the committed env files", () => {
    for (const file of [".env.example", "apps/admin/.env.memory", "apps/reviewer/.env.memory"]) {
      expect(ignored(file), file).toBe(false);
    }
  });
});
