// © Infinitum Corporation®. All rights reserved.
//
// Admin-only restore from a verified export bundle. A restore replaces the stored objects, links and
// lineage, but never rewrites history: the target must either be empty, or its audit trail must be a
// prefix of the bundle's (the bundle is the same ontology at a later or equal point). The bundle must pass
// verifyExport(), its audit chain must verify, and the restored state must pass the integrity check against
// the current registry. A dry run reports the outcome without changing anything; a commit appends a
// hash-chained restore_ontology audit entry. Refused real runs by non-admins are audited too.

import { canonicalJson, sha256Hex } from "@eidetic/contracts";
import type { Actor } from "./actions.js";
import { OntologyEngine } from "./engine.js";
import { canExport, verifyExport, type ExportBundle } from "./export.js";
import { checkIntegrity } from "./integrity.js";
import { MemoryOntologyStore, type OntologyAuditEntry, type OntologySnapshot } from "./store.js";

export const RESTORE_ACTION = "restore_ontology";

export type RestoreStatus = "committed" | "dry_run" | "denied" | "invalid";

export interface RestoreResult {
  action: "restore_ontology";
  status: RestoreStatus;
  errors: string[];
  counts?: { objects: number; links: number; lineage: number; audit: number };
  audit?: OntologyAuditEntry;
}

export function canRestore(actor: Actor): boolean {
  return canExport(actor);
}

/** No objects or links: nothing readable would be overwritten. */
function holdsNoData(engine: OntologyEngine): boolean {
  const s = engine.snapshot();
  return !s.objects.length && !s.links.length;
}

export function restoreOntology(engine: OntologyEngine, input: { actor: Actor; bundle: unknown; dryRun?: boolean }): RestoreResult {
  const dryRun = input.dryRun === true;
  const actor = input.actor;
  const out = (status: RestoreStatus, errors: string[], extra: Partial<RestoreResult> = {}): RestoreResult => ({ action: RESTORE_ACTION, status, errors, ...extra });
  if (!actor || typeof actor.id !== "string" || !actor.id || !Array.isArray(actor.roles)) return out("denied", ["an authenticated actor is required"]);
  if (!canRestore(actor)) {
    const reasons = ["only admins can restore the ontology"];
    const audit = dryRun ? undefined : engine.appendAudit({ actorId: actor.id, action: RESTORE_ACTION, outcome: "denied", target: null, payloadHash: sha256Hex(canonicalJson({ action: RESTORE_ACTION })), changes: [], reason: reasons.join("; ") });
    return out("denied", reasons, audit ? { audit } : {});
  }

  const verified = verifyExport(input.bundle);
  if (!verified.ok) return out("invalid", verified.errors);
  const bundle = input.bundle as ExportBundle;
  const snap: OntologySnapshot = bundle.snapshot;
  if (snap.format !== "eidetic.ontology/v1") return out("invalid", ["unsupported snapshot format"]);

  const chain = engine.verifyAudit(snap.audit);
  if (!chain.ok) return out("invalid", [`bundle audit chain is broken at seq ${chain.brokenAt}: ${chain.reason}`]);

  // History is append-only: never replace a trail the bundle does not contain.
  // An empty target may only carry refused attempts (outcome "denied", which changed nothing); those are
  // carried into the restore entry below instead of being dropped.
  const current = engine.auditLog();
  const refusedOnly = current.length > 0 && current.every((e) => e.outcome === "denied");
  const prefix = current.length <= snap.audit.length && current.every((e, i) => snap.audit[i]?.hash === e.hash);
  if (current.length === 0 || refusedOnly) {
    if (!holdsNoData(engine)) return out("invalid", ["target holds data without a restorable audit trail; refusing to overwrite it"]);
  } else if (!prefix) {
    return out("invalid", ["bundle audit trail does not extend the current one; refusing to rewrite history"]);
  }
  const carried = refusedOnly && !prefix ? current.map((e) => ({ seq: e.seq, recordedAt: e.recordedAt, actorId: e.actorId, action: e.action, hash: e.hash })) : [];

  // The restored state must be clean against the current registry.
  let candidate: OntologyEngine;
  try {
    const store = new MemoryOntologyStore();
    store.save(snap);
    candidate = new OntologyEngine(engine.registry, { store, clock: () => engine.now() });
  } catch (err) {
    return out("invalid", [err instanceof Error ? err.message : String(err)]);
  }
  const report = checkIntegrity(candidate);
  if (!report.ok) return out("invalid", report.issues.filter((i) => i.severity === "error").map((i) => `${i.kind}: ${i.subject}: ${i.detail}`));

  const counts = bundle.manifest.counts;
  if (dryRun) return out("dry_run", [], { counts });
  engine.replaceSnapshot(snap);
  const audit = engine.appendAudit({
    actorId: actor.id,
    action: RESTORE_ACTION,
    outcome: "committed",
    target: null,
    payloadHash: sha256Hex(canonicalJson({ action: RESTORE_ACTION, digest: bundle.manifest.digest })),
    changes: [{ op: "restore", digest: bundle.manifest.digest, counts, ...(carried.length ? { replacedDeniedEntries: carried } : {}) }],
  });
  return out("committed", [], { counts, audit });
}
