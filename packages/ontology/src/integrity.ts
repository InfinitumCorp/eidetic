// © Infinitum Corporation®. All rights reserved.
//
// Integrity check over a whole ontology instance. The engine validates every write, but a snapshot
// is loaded from storage as-is: it can drift from the registry after a schema change (a property
// becomes required, a type is deprecated, a link type changes cardinality) or be edited by hand.
// checkIntegrity() re-checks the loaded state against the current registry and reports problems.
//
// It only reads. Issue details name types, property names, link types and node ids, never property
// values, so the report is safe to show to an auditor who cannot read restricted columns.

import { parseRef, type OntologyEngine } from "./engine.js";

export type IntegrityIssueKind =
  | "object_unknown_type"
  | "object_key_mismatch"
  | "object_schema"
  | "object_deprecated_type"
  | "link_unknown_type"
  | "link_dangling"
  | "link_type_mismatch"
  | "link_cardinality"
  | "lineage_dangling_object"
  | "lineage_unknown_field"
  | "lineage_unknown_metric"
  | "audit_chain";

/** Errors break a guarantee the engine gives on write; warnings are allowed but worth a look. */
export type IntegritySeverity = "error" | "warning";

export interface IntegrityIssue {
  kind: IntegrityIssueKind;
  severity: IntegritySeverity;
  /** The object ref, link id, lineage edge ("from -> to") or audit seq the issue is about. */
  subject: string;
  detail: string;
}

export interface IntegrityReport {
  ok: boolean;
  checkedAt: string;
  counts: { objects: number; links: number; lineageEdges: number; auditEntries: number; errors: number; warnings: number };
  issues: IntegrityIssue[];
}

const OBJECT_NODE = /^([A-Z][A-Za-z0-9]*):(.+)$/;
const FIELD_NODE = /^([A-Z][A-Za-z0-9]*)\.([A-Za-z_][A-Za-z0-9_]*)$/;

export function checkIntegrity(engine: OntologyEngine): IntegrityReport {
  const { registry } = engine;
  const snap = engine.snapshot();
  const issues: IntegrityIssue[] = [];
  const issue = (kind: IntegrityIssueKind, severity: IntegritySeverity, subject: string, detail: string) =>
    issues.push({ kind, severity, subject, detail });

  // Objects: known type, id matches the primary key, properties match the current schema.
  const objects = new Map<string, string>(); // ref -> type
  for (const o of snap.objects) {
    const subject = `${o.type}:${o.id}`;
    objects.set(subject, o.type);
    const t = registry.getObjectType(o.type);
    if (!t) {
      issue("object_unknown_type", "error", subject, `object type '${o.type}' is not registered`);
      continue;
    }
    if (String(o.properties[t.primaryKey]) !== o.id) issue("object_key_mismatch", "error", subject, `id does not match primary key '${t.primaryKey}'`);
    for (const e of registry.validateObject(o.type, o.properties)) issue("object_schema", "error", subject, e);
    if (t.deprecated) issue("object_deprecated_type", "warning", subject, `object type '${o.type}' is deprecated`);
  }

  // Links: known type, both ends exist with the right types, cardinality still holds.
  const perSource = new Map<string, number>();
  const perTarget = new Map<string, number>();
  for (const l of snap.links) {
    const lt = registry.getLinkType(l.linkType);
    if (!lt) {
      issue("link_unknown_type", "error", l.id, `link type '${l.linkType}' is not registered`);
      continue;
    }
    const srcType = objects.get(l.source);
    const tgtType = objects.get(l.target);
    if (!srcType) issue("link_dangling", "error", l.id, `source '${l.source}' does not exist`);
    if (!tgtType) issue("link_dangling", "error", l.id, `target '${l.target}' does not exist`);
    if (srcType && srcType !== lt.sourceType) issue("link_type_mismatch", "error", l.id, `source must be ${lt.sourceType}, is ${srcType}`);
    if (tgtType && tgtType !== lt.targetType) issue("link_type_mismatch", "error", l.id, `target must be ${lt.targetType}, is ${tgtType}`);
    const sk = `${l.linkType}\u0000${l.source}`;
    const tk = `${l.linkType}\u0000${l.target}`;
    perSource.set(sk, (perSource.get(sk) ?? 0) + 1);
    perTarget.set(tk, (perTarget.get(tk) ?? 0) + 1);
  }
  for (const lt of registry.listLinkTypes()) {
    const sourceSingle = lt.cardinality === "one-to-one" || lt.cardinality === "many-to-one";
    const targetSingle = lt.cardinality === "one-to-one" || lt.cardinality === "one-to-many";
    const over = (counts: Map<string, number>, end: "source" | "target") => {
      for (const [key, n] of counts) {
        const [name, node] = key.split("\u0000") as [string, string];
        if (name === lt.name && n > 1) issue("link_cardinality", "error", node, `${end} of ${n} '${lt.name}' links, ${lt.cardinality} allows 1`);
      }
    };
    if (sourceSingle) over(perSource, "source");
    if (targetSingle) over(perTarget, "target");
  }

  // Lineage: nodes that name ontology objects, fields or metrics must still resolve. Nodes in other
  // namespaces (source:, agent:, consumer names) are external and are not checked.
  const checkNode = (node: string, subject: string) => {
    if (node.startsWith("metric:")) {
      const name = node.slice("metric:".length);
      if (!registry.getMetric(name)) issue("lineage_unknown_metric", "warning", subject, `metric '${name}' is not registered`);
      return;
    }
    const field = FIELD_NODE.exec(node);
    if (field && registry.getObjectType(field[1]!)) {
      if (!Object.hasOwn(registry.getObjectType(field[1]!)!.properties, field[2]!)) issue("lineage_unknown_field", "warning", subject, `'${field[1]}' has no property '${field[2]}'`);
      return;
    }
    if (OBJECT_NODE.test(node)) {
      const { type } = parseRef(node);
      if (registry.getObjectType(type) && !objects.has(node)) issue("lineage_dangling_object", "warning", subject, `'${node}' does not exist`);
    }
  };
  for (const e of snap.lineage) {
    const subject = `${e.from} -> ${e.to}`;
    checkNode(e.from, subject);
    checkNode(e.to, subject);
  }

  // Audit: the hash chain must verify end to end.
  const audit = engine.verifyAudit(snap.audit);
  if (!audit.ok) issue("audit_chain", "error", `seq ${audit.brokenAt}`, audit.reason);

  const errors = issues.filter((i) => i.severity === "error").length;
  return {
    ok: errors === 0,
    checkedAt: engine.now().toISOString(),
    counts: {
      objects: snap.objects.length,
      links: snap.links.length,
      lineageEdges: snap.lineage.length,
      auditEntries: snap.audit.length,
      errors,
      warnings: issues.length - errors,
    },
    issues,
  };
}
