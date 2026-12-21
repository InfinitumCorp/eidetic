// © Infinitum Corporation®. All rights reserved.

import { readFileSync } from "node:fs";
import { parseAuditAnchor, verifyExportDocument, type AuditAnchor } from "@eidetic/audit";
import { AUDIT_CLI_USAGE, parseAuditCliArgs } from "./audit-cli-args.js";
import { fromInvocationDir, writeOwnerOnly } from "./cli-files.js";
import { readEnv } from "./env.js";
import { migrate } from "./pg/migrate.js";
import { asSql, createPool } from "./pg/pool.js";
import { createRepositories } from "./pg/stores.js";
import { RecordFieldCipher } from "./pg/cipher.js";
import { resolveAuditSigner, resolveInf512Keys } from "./startup.js";

// Every argument is checked before the signer, the database or any file is touched; see audit-cli-args.ts.
const parsed = parseAuditCliArgs(process.argv.slice(2));
if (parsed.kind === "help") {
  console.log(AUDIT_CLI_USAGE);
  process.exit(0);
}
if (parsed.kind === "refuse") {
  console.error(parsed.reason);
  console.error(AUDIT_CLI_USAGE);
  process.exit(2);
}
const { command } = parsed;
// --anchor <seq>:<hash>, as many as wanted: a receipt the auditor kept, which the log must still hold.
const anchors: AuditAnchor[] = [];
for (const raw of parsed.anchors) {
  const anchor = parseAuditAnchor(raw);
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

if (command === "verify" && parsed.file !== undefined) {
  let document: unknown;
  try {
    document = JSON.parse(readFileSync(fromInvocationDir(parsed.file), "utf8")) as unknown;
  } catch (error) {
    // A missing or unreadable file fails verification with the reason, not a stack trace.
    console.log(JSON.stringify({ ok: false, errors: [`export could not be read: ${error instanceof Error ? error.message : String(error)}`] }, null, 2));
    process.exit(1);
  }
  // Without --key the export is checked against the key it carries, which proves it is self-consistent, not who
  // signed it: anyone who edits the file can re-sign it and embed their own key. Pin the deployment's key.
  let pinned: string | undefined;
  try {
    pinned = parsed.key !== undefined ? readFileSync(fromInvocationDir(parsed.key), "utf8") : undefined;
  } catch (error) {
    console.log(JSON.stringify({ ok: false, errors: [`public key could not be read: ${error instanceof Error ? error.message : String(error)}`] }, null, 2));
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

// The signer is resolved first: it refuses production settings that are wrong before the database is touched.
const signer = resolveAuditSigner(env);
const pool = createPool(env.databaseUrl);
await migrate(pool, env.migrationsDir);
const repos = createRepositories(asSql(pool), signer, new RecordFieldCipher(resolveInf512Keys(env)));

if (command === "export") {
  const payload = await repos.audit.export();
  const target = fromInvocationDir(parsed.out ?? "audit-export.json");
  // The export names subjects by CID and carries redacted review notes: readable by the owner only.
  writeOwnerOnly(target, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(JSON.stringify({ ok: true, entries: payload.entries.length, out: target }));
  await pool.end();
  process.exit(0);
}

if (command === "verify") {
  if (parsed.signLegacy) {
    const signed = await repos.audit.signLegacy();
    console.log(JSON.stringify({ signedLegacyCheckpoints: signed }));
  }
  const result = await repos.audit.verify(anchors);
  console.log(JSON.stringify(result, null, 2));
  await pool.end();
  process.exit(result.ok ? 0 : 1);
}

