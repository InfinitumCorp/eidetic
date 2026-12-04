import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Store launch rule 0 (2026-12-03): no product signs anyone in with Amazon Cognito. Sign-in is
// Cumulus ID only. This guard fails if a Cognito sign-in path, provider entry, COGNITO_* setting
// or SDK dependency returns to the product code, deploy files or docs. PROGRESS.md is excluded
// because it records the removal itself.
const root = resolve(__dirname, "../../..");
const scanRoots = ["apps", "packages", "deploy", "scripts", "docs"];
const scanFiles = [".env.example", "README.md", "docker-compose.yml", "package.json"];
const skipDirs = new Set(["node_modules", "dist", ".git", "build", "coverage"]);
const scanExt = /\.(ts|tsx|js|mjs|cjs|json|html|md|yml|yaml|env|example|sh|conf|css)$/i;
const cognitoPattern = /cognito|amazon-cognito|@aws-amplify|aws-amplify|COGNITO_/i;
const selfPath = relative(root, __filename).replace(/\\/g, "/");

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (skipDirs.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (scanExt.test(name) || name.startsWith(".env")) out.push(full);
  }
}

function productFiles(): string[] {
  const files: string[] = [];
  for (const dir of scanRoots) {
    const full = resolve(root, dir);
    try {
      walk(full, files);
    } catch {
      // directory absent in this checkout: nothing to scan
    }
  }
  for (const file of scanFiles) files.push(resolve(root, file));
  return files;
}

describe("Cognito is not offered anywhere in the product (store rule 0)", () => {
  const files = productFiles().filter((file) => {
    const rel = relative(root, file).replace(/\\/g, "/");
    return rel !== selfPath && rel !== "PROGRESS.md";
  });

  it("scans a real set of product files", () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it.each(files.map((file) => [relative(root, file).replace(/\\/g, "/"), file]))(
    "%s has no Cognito sign-in path, provider, setting or SDK",
    (_rel, file) => {
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch {
        return;
      }
      const hits = text.split(/\r?\n/).filter((line) => cognitoPattern.test(line));
      expect(hits).toEqual([]);
    },
  );

  it("no sign-in provider list names cognito", () => {
    const authSources = files.filter((file) => /cid|auth|sign/i.test(relative(root, file)));
    expect(authSources.length).toBeGreaterThan(0);
    for (const file of authSources) {
      expect(readFileSync(file, "utf8")).not.toMatch(/provider\s*[:=]\s*["'`]cognito["'`]/i);
    }
  });
});
