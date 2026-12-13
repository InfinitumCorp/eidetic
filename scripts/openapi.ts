// © Infinitum Corporation®. All rights reserved.

// pnpm openapi: write docs/openapi.json from the API's route list and request schemas.
// A test fails when the committed file is out of date, so re-run this after changing a route.
// pnpm openapi -- --check: compare only. Exits 1 when the committed file is missing or stale and writes nothing,
// so CI or a pre-commit hook can verify the document without touching the working tree.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { REQUEST_SCHEMAS } from "../apps/api/src/app.js";
import { gateCliArgs } from "../apps/api/src/cli-args.js";
import { buildOpenApi } from "../apps/api/src/openapi.js";

// A mistyped flag (say `--chek`) must not quietly overwrite the committed document when the operator meant to verify it.
const OPENAPI_USAGE = "Usage: pnpm openapi [-- --check]  (writes docs/openapi.json; --check only verifies it is current)";
const check = gateCliArgs(OPENAPI_USAGE, ["--check"]).has("--check");

const out = path.resolve(import.meta.dirname, "..", "docs", "openapi.json");
const shown = path.relative(process.cwd(), out);
const expected = `${JSON.stringify(buildOpenApi(REQUEST_SCHEMAS), null, 2)}\n`;

if (check) {
  const current = existsSync(out) ? readFileSync(out, "utf8") : null;
  if (current === expected) {
    console.log(`${shown} is up to date.`);
  } else {
    console.error(`${shown} is ${current === null ? "missing" : "out of date"}. Run pnpm openapi to regenerate it.`);
    process.exit(1);
  }
} else {
  writeFileSync(out, expected);
  console.log(`Wrote ${shown}`);
}
