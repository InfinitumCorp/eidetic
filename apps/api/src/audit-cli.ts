// © Infinitum Corporation®. All rights reserved.

import { readFileSync } from "node:fs";
import { parseAuditAnchor, verifyExportDocument, type AuditAnchor } from "@eidetic/audit";
import { fromInvocationDir, writeOwnerOnly } from "./cli-files.js";
import { readEnv } from "./env.js";
import { migrate } from "./pg/migrate.js";
import { asSql, createPool } from "./pg/pool.js";
import { createRepositories } from "./pg/stores.js";
import { RecordFieldCipher } from "./pg/cipher.js";
import { resolveAuditSigner, resolveInf512Keys } from "./startup.js";

const args = process.argv.slice(2);
const command = args[0];
const fileAt = args.indexOf("--file");
const outAt = args.indexOf("--out");
const keyAt = args.indexOf("--key");
// --anchor <seq>:<hash>, as many as wanted: a receipt the auditor kept, which the log must still hold.
const anchors: AuditAnchor[] = [];
for (let index = 0; index < args.length; index += 1) {
  if (args[index] !== "--anchor") continue;
  const anchor = command === "verify" ? parseAuditAnchor(args[index + 1] ?? "") : null;
  if (!anchor) {
    // A mistyped anchor must not pass as a check that was never made.
    console.error("--anchor goes with verify and takes a receipt as <seq>:<64-character hash>.");
    process.exit(2);
  }
  anchors.push(anchor);
}
const env = readEnv();

// The deployment's audit public key, for an auditor to keep and pin later with --key. Needs the signer, not the database.
if (command === "public-key") {
  process.stdout.write(`${(await resolveAuditSigner(env).publicKeyPem()).trim()}\n`);
  process.exit(0);
}

if (command === "verify" && fileAt >= 0) {
  let document: unknown;
  try {
    document = JSON.parse(readFileSync(fromInvocationDir(args[fileAt + 1] ?? ""), "utf8")) as unknown;
  } catch (error) {
    // A missing or unreadable file fails verification with the reason, not a stack trace.
    console.log(JSON.stringify({ ok: false, errors: [`export could not be read: ${(error as Error).message}`] }, null, 2));
    process.exit(1);
  }
  // Without --key the export is checked against the key it carries, which proves it is self-consistent, not who
  // signed it: anyone who edits the file can re-sign it and embed their own key. Pin the deployment's key.
  let pinned: string | undefined;
  try {
    pinned = keyAt >= 0 ? readFileSync(fromInvocationDir(args[keyAt + 1] ?? ""), "utf8") : undefined;
  } catch (error) {
    console.log(JSON.stringify({ ok: false, errors: [`public key could not be read: ${(error as Error).message}`] }, null, 2));
    process.exit(1);
  }
  const result = verifyExportDocument(document, { publicKeyPem: pinned, anchors });
  if (!pinned) {
    console.error(
      "warning: no --key given. This checks the export against the public key inside it, so it does not prove who signed it. " +
        "Pin the deployment key: pnpm audit:verify -- --file <export.json> --key <public.pem> (get it with pnpm audit:public-key).",
    );
  }
  console.log(JSON.stringify({ ...result, keyPinned: Boolean(pinned) }, null, 2));
  process.exit(result.ok ? 0 : 1);
}

// A key pins an export file's signer. The database check below uses the deployment's own signer and has no use for
// it, so "verify --key" without --file is refused rather than run with the key silently ignored.
if (command === "verify" && keyAt >= 0) {
  console.error("--key pins the signer of an export file: pnpm audit:verify -- --file <export.json> --key <public.pem>");
  process.exit(2);
}

if (command !== "export" && command !== "verify") {
  // Nothing to do, so the database is not opened or migrated.
  console.error("Usage: audit-cli.ts verify [--file export.json [--key public.pem]] [--anchor seq:hash] | export [--out file.json] | public-key");
  process.exit(2);
}

// The signer is resolved first: it refuses production settings that are wrong before the database is touched.
const signer = resolveAuditSigner(env);
const pool = createPool(env.databaseUrl);
await migrate(pool, env.migrationsDir);
const repos = createRepositories(asSql(pool), signer, new RecordFieldCipher(resolveInf512Keys(env)));

if (command === "export") {
  const payload = await repos.audit.export();
  const target = fromInvocationDir(outAt >= 0 ? (args[outAt + 1] ?? "audit-export.json") : "audit-export.json");
  // The export names subjects by CID and carries redacted review notes: readable by the owner only.
  writeOwnerOnly(target, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(JSON.stringify({ ok: true, entries: payload.entries.length, out: target }));
  await pool.end();
  process.exit(0);
}

if (command === "verify") {
  if (args.includes("--sign-legacy")) {
    const signed = await repos.audit.signLegacy();
    console.log(JSON.stringify({ signedLegacyCheckpoints: signed }));
  }
  const result = await repos.audit.verify(anchors);
  console.log(JSON.stringify(result, null, 2));
  await pool.end();
  process.exit(result.ok ? 0 : 1);
}

