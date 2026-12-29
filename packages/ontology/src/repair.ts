// © Infinitum Corporation®. All rights reserved.
//
// Guarded repair for an ontology instance. checkIntegrity() reports what is wrong with a stored
// snapshot; most problems need a human (schema drift, wrong primary keys, a broken audit chain),
// but two link problems are unambiguous and safe to remove:
//   - a link whose link type is no longer registered, and
//   - a link whose source or target object does not exist.
// Neither link can be reached through the query engine, so pruning them cannot lose readable data.
// Every other issue is returned as "manual" for a person to resolve.
//
// Repair is admin-only. A dry run returns the planned steps without changing anything; a real run
// prunes the links, persists, and appends a hash-chained audit entry. Denials are audited too.

import { canonicalJson, sha256Hex } from "@eidetic/contracts";
import type { Actor } from "./actions.js";
import type { OntologyEngine } from "./engine.js";
import { checkIntegrity, type IntegrityIssue } from "./integrity.js";
import type { LineageEdge, OntologyAuditEntry } from "./store.js";

export type RepairableIssueKind = "link_unknown_type" | "link_dangling";

const REPAIRABLE: readonly RepairableIssueKind[] = ["link_unknown_type", "link_dangling"];

export interface RepairStep {
  op: "unlink";
  linkId: string;
  linkType: string;
  source: string;
  target: string;
  issue: RepairableIssueKind;
}

export interface LineageRepairStep {
  op: "unlink_lineage";
  /** "from -> to", as reported by the integrity check. */
  subject: string;
  issue: "lineage_dangling_object";
}

export interface RepairPlan {
  /** Lineage edges that point at an object that no longer exists. */
  lineageSteps: LineageRepairStep[];
  /** Links that would be removed, sorted by link id. */
  steps: RepairStep[];
  /** Issues that need a human: not auto-repairable. */
  manual: IntegrityIssue[];
  counts: { steps: number; lineageSteps: number; manual: number };
}

/** Read-only: derive the repair plan from the current integrity report. */
export function planRepair(engine: OntologyEngine): RepairPlan {
  const report = checkIntegrity(engine);
  const links = new Map(engine.snapshot().links.map((l) => [l.id, l]));
  const steps = new Map<string, RepairStep>();
  const manual: IntegrityIssue[] = [];
  const lineage = new Map<string, LineageRepairStep>();
  for (const issue of report.issues) {
    if (issue.kind === "lineage_dangling_object") {
      lineage.set(issue.subject, { op: "unlink_lineage", subject: issue.subject, issue: "lineage_dangling_object" });
      continue;
    }
    const kind = issue.kind as RepairableIssueKind;
    const link = REPAIRABLE.includes(kind) ? links.get(issue.subject) : undefined;
    if (!link) {
      // Not a repairable link issue, or a link that is already gone: keep it for a human.
      manual.push(issue);
    } else if (!steps.has(link.id)) {
      steps.set(link.id, { op: "unlink", linkId: link.id, linkType: link.linkType, source: link.source, target: link.target, issue: kind });
    }
  }
  const ordered = [...steps.values()].sort((a, b) => a.linkId.localeCompare(b.linkId));
  const lineageSteps = [...lineage.values()].sort((a, b) => a.subject.localeCompare(b.subject));
  return { steps: ordered, lineageSteps, manual, counts: { steps: ordered.length, lineageSteps: lineageSteps.length, manual: manual.length } };
}

export type RepairStatus = "committed" | "dry_run" | "denied";

export interface RepairResult {
  action: "repair_ontology";
  status: RepairStatus;
  errors: string[];
  steps: RepairStep[];
  lineageSteps: LineageRepairStep[];
  manual: IntegrityIssue[];
  /** Sizes of the lists above, so callers need not count them. */
  counts: { steps: number; lineageSteps: number; manual: number };
  audit?: OntologyAuditEntry;
}

export const REPAIR_ACTION = "repair_ontology";

/** True for ontology actors allowed to apply a repair. */
export function canRepair(actor: Actor): boolean {
  return Array.isArray(actor?.roles) && actor.roles.includes("admin");
}

/**
 * Apply (or dry-run) the repair plan. Only admins may run it. A dry run returns the plan without
 * changing anything; a commit prunes the planned links and appends an audit entry.
 */
export function repairOntology(engine: OntologyEngine, input: { actor: Actor; dryRun?: boolean }): RepairResult {
  const dryRun = input.dryRun === true;
  const result = (status: RepairStatus, errors: string[], plan?: RepairPlan, audit?: OntologyAuditEntry): RepairResult => ({
    action: REPAIR_ACTION,
    status,
    errors,
    steps: plan?.steps ?? [],
    lineageSteps: plan?.lineageSteps ?? [],
    manual: plan?.manual ?? [],
    counts: plan?.counts ?? { steps: 0, lineageSteps: 0, manual: 0 },
    ...(audit ? { audit } : {}),
  });
  const actor = input.actor;
  // Fail safe: a non-boolean dryRun (e.g. the string "true") must never fall through to a real commit.
  if (input.dryRun !== undefined && typeof input.dryRun !== "boolean") return result("denied", ["dryRun must be a boolean"]);
  if (!actor || typeof actor.id !== "string" || !actor.id.trim() || !Array.isArray(actor.roles)) return result("denied", ["an authenticated actor is required"]);
  const payloadHash = sha256Hex(canonicalJson({ action: REPAIR_ACTION }));
  if (!canRepair(actor)) {
    const reasons = ["only admins can repair the ontology"];
    const audit = dryRun ? undefined : engine.appendAudit({ actorId: actor.id, action: REPAIR_ACTION, outcome: "denied", target: null, payloadHash, changes: [], reason: reasons.join("; ") });
    return result("denied", reasons, undefined, audit);
  }
  const plan = planRepair(engine);
  if (dryRun) return result("dry_run", [], plan);
  const removed = engine.pruneLinks(plan.steps.map((s) => s.linkId));
  const edges: LineageEdge[] = engine.pruneLineage(plan.lineageSteps.map((s) => s.subject));
  // Bind the audit entry to the exact plan applied, so different repairs never share a payload hash.
  const planHash = sha256Hex(canonicalJson({ action: REPAIR_ACTION, links: plan.steps.map((s) => s.linkId), lineage: plan.lineageSteps.map((s) => s.subject) }));
  const audit = engine.appendAudit({ actorId: actor.id, action: REPAIR_ACTION, outcome: "committed", target: null, payloadHash: planHash, changes: [...edges.map((e) => ({ op: "unlink_lineage", from: e.from, to: e.to, transformation: e.transformation })), ...removed.map((l) => ({ op: "unlink", linkId: l.id, linkType: l.linkType, source: l.source, target: l.target }))] });
  return result("committed", [], plan, audit);
}
