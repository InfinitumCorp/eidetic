// © Infinitum Corporation®. All rights reserved.
//
// Admin-only snapshot export with a manifest digest. The bundle carries the full stored state
// (objects, links, lineage, audit trail), so it includes property values: only admins may export it.
// The manifest holds counts and a SHA-256 digest of the canonical snapshot JSON, so a later copy can be
// checked with verifyExport() for tampering or truncation. Exporting is read-only.

import { canonicalJson, sha256Hex } from "@eidetic/contracts";
import type { Actor } from "./actions.js";
import type { OntologyEngine } from "./engine.js";
import type { OntologySnapshot } from "./store.js";

export interface ExportManifest {
  format: "eidetic-ontology-export";
  version: 1;
  exportedAt: string;
  exportedBy: string;
  counts: { objects: number; links: number; lineage: number; audit: number };
  /** SHA-256 hex digest of canonicalJson(snapshot). */
  digest: string;
  /** Hash of the last audit entry, or null when the trail is empty. */
  auditHead: string | null;
}

export interface ExportBundle {
  manifest: ExportManifest;
  snapshot: OntologySnapshot;
}

export interface ExportResult {
  status: "exported" | "denied";
  errors: string[];
  bundle?: ExportBundle;
}

export function canExport(actor: Actor): boolean {
  return Array.isArray(actor?.roles) && actor.roles.includes("admin");
}

export function exportOntology(engine: OntologyEngine, input: { actor: Actor; now?: Date }): ExportResult {
  const actor = input.actor;
  if (!actor || typeof actor.id !== "string" || !actor.id || !Array.isArray(actor.roles)) return { status: "denied", errors: ["an authenticated actor is required"] };
  if (!canExport(actor)) return { status: "denied", errors: ["only admins can export the ontology"] };
  const snapshot = engine.snapshot();
  const last = snapshot.audit[snapshot.audit.length - 1];
  const manifest: ExportManifest = {
    format: "eidetic-ontology-export",
    version: 1,
    exportedAt: (input.now ?? new Date()).toISOString(),
    exportedBy: actor.id,
    counts: { objects: snapshot.objects.length, links: snapshot.links.length, lineage: snapshot.lineage.length, audit: snapshot.audit.length },
    digest: sha256Hex(canonicalJson(snapshot)),
    auditHead: last ? last.hash : null,
  };
  return { status: "exported", errors: [], bundle: { manifest, snapshot } };
}

/** Re-derives counts, digest and audit head from the bundle and reports every mismatch. */
export function verifyExport(bundle: unknown): { ok: boolean; errors: string[] } {
  const b = bundle as Partial<ExportBundle> | null;
  const m = b?.manifest;
  const s = b?.snapshot;
  if (!m || !s || m.format !== "eidetic-ontology-export" || m.version !== 1) return { ok: false, errors: ["not an ontology export bundle"] };
  if (![s.objects, s.links, s.lineage, s.audit].every(Array.isArray)) return { ok: false, errors: ["snapshot is malformed"] };
  const errors: string[] = [];
  for (const key of ["objects", "links", "lineage", "audit"] as const) {
    if (m.counts?.[key] !== s[key].length) errors.push(`${key} count does not match the manifest`);
  }
  if (m.digest !== sha256Hex(canonicalJson(s))) errors.push("digest does not match the snapshot");
  const last = s.audit[s.audit.length - 1];
  if ((m.auditHead ?? null) !== (last ? last.hash : null)) errors.push("audit head does not match the manifest");
  return { ok: errors.length === 0, errors };
}
