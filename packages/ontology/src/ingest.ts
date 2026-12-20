// © Infinitum Corporation®. All rights reserved.
//
// Governed ingest: the pipeline path that writes a Source, its Document, Chunks, the Entities those
// chunks mention, and the Memories extracted from them into the ontology in one all-or-nothing batch,
// and records instance-level lineage for every object written (Source:s -> Document:d -> Chunk:c ->
// Entity:e / Memory:m). Re-ingesting the same batch is idempotent: unchanged objects and links are
// skipped, changed ingest fields are updated, and curated state is respected (a forgotten memory is
// never revived, a merged entity's new mentions go to the entity it was merged into).
// Only admins and curators may ingest. A dry run returns the plan; commits and denials are audited.

import { canonicalJson, sha256Hex } from "@eidetic/contracts";
import type { Actor } from "./actions.js";
import { ref, type Change, type OntologyEngine } from "./engine.js";
import type { OntologyAuditEntry } from "./store.js";

export const INGEST_ROLES = ["admin", "curator"] as const;
export const INGEST_LIMITS = { chunks: 1000, entitiesPerChunk: 100, memories: 1000, tagsPerMemory: 50 } as const;
const MAX_MERGE_HOPS = 16;

export interface IngestEntity {
  id: string;
  name: string;
  kind?: string;
}

export interface IngestChunk {
  id: string;
  ordinal: number;
  text: string;
  entities?: IngestEntity[];
}

export interface IngestMemory {
  id: string;
  content: string;
  owner: string;
  createdAt?: string;
  /** Chunks (in this batch or already ingested) the memory was extracted from. */
  chunkIds?: string[];
  tags?: { id: string; label: string }[];
}

export interface IngestBatch {
  source: { id: string; kind: string; uri?: string; ingestedAt?: string };
  document?: { id: string; title: string; uri?: string; chunks?: IngestChunk[] };
  memories?: IngestMemory[];
}

export interface PlannedLineage {
  from: string;
  to: string;
  transformation: string;
}

export type IngestStatus = "committed" | "dry_run" | "denied" | "invalid";

export interface IngestResult {
  status: IngestStatus;
  errors: string[];
  changes: Change[];
  lineage: PlannedLineage[];
  /** Objects left untouched on purpose, with the reason (for example a forgotten memory). */
  skipped: { ref: string; reason: string }[];
  counts: { created: number; updated: number; linked: number; unchanged: number };
  audit?: OntologyAuditEntry;
}

const isStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= 10_000;
const isId = (v: unknown): v is string => typeof v === "string" && /^[^\s:]{1,128}$/.test(v);

/** Shape checks the engine cannot do itself (nesting, limits, duplicate ids inside the batch). */
export function validateIngestBatch(batch: IngestBatch): string[] {
  const errors: string[] = [];
  if (!batch || typeof batch !== "object") return ["batch must be an object"];
  const s = batch.source;
  if (!s || typeof s !== "object") errors.push("source is required");
  else {
    if (!isId(s.id)) errors.push("source.id must be an id without spaces or ':'");
    if (!isStr(s.kind)) errors.push("source.kind is required");
  }
  const chunkIds = new Set<string>();
  if (batch.document !== undefined) {
    const d = batch.document;
    if (!isId(d?.id)) errors.push("document.id must be an id without spaces or ':'");
    if (!isStr(d?.title)) errors.push("document.title is required");
    const chunks = d?.chunks ?? [];
    if (!Array.isArray(chunks)) errors.push("document.chunks must be an array");
    else {
      if (chunks.length > INGEST_LIMITS.chunks) errors.push(`at most ${INGEST_LIMITS.chunks} chunks per batch`);
      chunks.forEach((c, i) => {
        if (!isId(c?.id)) errors.push(`chunks[${i}].id must be an id without spaces or ':'`);
        else if (chunkIds.has(c.id)) errors.push(`chunk '${c.id}' appears twice`);
        else chunkIds.add(c.id);
        if (!Number.isInteger(c?.ordinal) || c.ordinal < 0) errors.push(`chunks[${i}].ordinal must be a non-negative integer`);
        if (!isStr(c?.text)) errors.push(`chunks[${i}].text is required`);
        const ents = c?.entities ?? [];
        if (!Array.isArray(ents) || ents.length > INGEST_LIMITS.entitiesPerChunk) errors.push(`chunks[${i}].entities must be an array of at most ${INGEST_LIMITS.entitiesPerChunk}`);
        else ents.forEach((e, j) => {
          if (!isId(e?.id)) errors.push(`chunks[${i}].entities[${j}].id must be an id without spaces or ':'`);
          if (!isStr(e?.name)) errors.push(`chunks[${i}].entities[${j}].name is required`);
        });
      });
    }
  }
  const memories = batch.memories ?? [];
  if (!Array.isArray(memories)) errors.push("memories must be an array");
  else {
    if (memories.length > INGEST_LIMITS.memories) errors.push(`at most ${INGEST_LIMITS.memories} memories per batch`);
    const seen = new Set<string>();
    memories.forEach((m, i) => {
      if (!isId(m?.id)) errors.push(`memories[${i}].id must be an id without spaces or ':'`);
      else if (seen.has(m.id)) errors.push(`memory '${m.id}' appears twice`);
      else seen.add(m.id);
      if (!isStr(m?.content)) errors.push(`memories[${i}].content is required`);
      if (!isStr(m?.owner)) errors.push(`memories[${i}].owner is required`);
      if (m?.createdAt !== undefined && (typeof m.createdAt !== "string" || Number.isNaN(Date.parse(m.createdAt)))) errors.push(`memories[${i}].createdAt must be a date-time`);
      if (m?.chunkIds !== undefined && (!Array.isArray(m.chunkIds) || !m.chunkIds.every(isId))) errors.push(`memories[${i}].chunkIds must be an array of ids`);
      const tags = m?.tags ?? [];
      if (!Array.isArray(tags) || tags.length > INGEST_LIMITS.tagsPerMemory) errors.push(`memories[${i}].tags must be an array of at most ${INGEST_LIMITS.tagsPerMemory}`);
      else tags.forEach((t, j) => {
        if (!isId(t?.id)) errors.push(`memories[${i}].tags[${j}].id must be an id without spaces or ':'`);
        if (!isStr(t?.label)) errors.push(`memories[${i}].tags[${j}].label is required`);
      });
    });
  }
  return errors;
}

function strip<T extends Record<string, unknown>>(o: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

class Planner {
  readonly changes: Change[] = [];
  readonly lineage: PlannedLineage[] = [];
  readonly skipped: { ref: string; reason: string }[] = [];
  readonly errors: string[] = [];
  readonly counts = { created: 0, updated: 0, linked: 0, unchanged: 0 };
  private readonly planned = new Map<string, Record<string, unknown>>();
  private readonly plannedLinks = new Set<string>();
  private readonly plannedEdges = new Set<string>();

  constructor(private readonly engine: OntologyEngine) {}

  exists(r: string): boolean {
    return this.planned.has(r) || this.engine.getObject(r) !== undefined;
  }

  /** Create the object, or update only the given fields that differ. Returns its ref. */
  upsert(type: string, props: Record<string, unknown>, opts: { createOnly?: boolean } = {}): string {
    const r = ref(type, String(props.id));
    if (this.planned.has(r)) return r;
    const existing = this.engine.getObject(r);
    const clean = strip(props);
    this.planned.set(r, clean);
    if (!existing) {
      this.changes.push({ op: "create", type, properties: clean });
      this.counts.created++;
      return r;
    }
    if (opts.createOnly) {
      this.counts.unchanged++;
      return r;
    }
    const set = Object.fromEntries(Object.entries(clean).filter(([k, v]) => canonicalJson(existing.properties[k] ?? null) !== canonicalJson(v)));
    if (Object.keys(set).length) {
      this.changes.push({ op: "update", ref: r, set });
      this.counts.updated++;
    } else this.counts.unchanged++;
    return r;
  }

  link(linkType: string, source: string, target: string): void {
    const key = `${linkType}|${source}|${target}`;
    if (this.plannedLinks.has(key)) return;
    this.plannedLinks.add(key);
    const already = this.engine.getObject(source) && this.engine.neighbours(source, { linkType, direction: "out" }).some((n) => n.object.type + ":" + n.object.id === target);
    if (already) return;
    this.changes.push({ op: "link", linkType, source, target });
    this.counts.linked++;
  }

  edge(from: string, to: string, transformation: string): void {
    const key = `${from}\u0000${to}\u0000${transformation}`;
    if (this.plannedEdges.has(key)) return;
    this.plannedEdges.add(key);
    this.lineage.push({ from, to, transformation });
  }

  /** The entity that now stands for `id`: follows mergedInto so new mentions land on the survivor. */
  survivingEntity(id: string): string {
    let current = id;
    for (let hop = 0; hop < MAX_MERGE_HOPS; hop++) {
      const next = this.engine.getObject(ref("Entity", current))?.properties.mergedInto;
      if (typeof next !== "string" || next === current) return current;
      current = next;
    }
    this.errors.push(`Entity:${id} has a merge chain longer than ${MAX_MERGE_HOPS}`);
    return current;
  }
}

function plan(engine: OntologyEngine, batch: IngestBatch): Planner {
  const p = new Planner(engine);
  const now = engine.now().toISOString();
  const srcRef = ref("Source", batch.source.id);
  // ingestedAt is stamped on first ingest only, so re-ingesting an unchanged batch writes nothing.
  const ingestedAt = batch.source.ingestedAt ?? (engine.getObject(srcRef) ? undefined : now);
  const src = p.upsert("Source", { id: batch.source.id, kind: batch.source.kind, uri: batch.source.uri, ingestedAt });

  const chunkRefs = new Set<string>();
  const d = batch.document;
  if (d) {
    const doc = p.upsert("Document", { id: d.id, title: d.title, uri: d.uri ?? batch.source.uri });
    p.edge(src, doc, "ingest");
    for (const c of d.chunks ?? []) {
      const chunk = ref("Chunk", c.id);
      const owner = engine.getObject(chunk) ? engine.neighbours(chunk, { linkType: "has_chunk", direction: "in" })[0] : undefined;
      if (owner && owner.object.id !== d.id) {
        p.errors.push(`${chunk} already belongs to Document:${owner.object.id}`);
        continue;
      }
      p.upsert("Chunk", { id: c.id, ordinal: c.ordinal, text: c.text });
      chunkRefs.add(chunk);
      p.link("has_chunk", doc, chunk);
      p.edge(doc, chunk, "chunking");
      for (const e of c.entities ?? []) {
        const survivor = p.survivingEntity(e.id);
        if (survivor !== e.id) p.skipped.push({ ref: ref("Entity", e.id), reason: `merged into Entity:${survivor}; mention recorded there` });
        const entity = survivor === e.id ? p.upsert("Entity", { id: e.id, name: e.name, kind: e.kind }, { createOnly: true }) : ref("Entity", survivor);
        p.link("mentions", chunk, entity);
        p.edge(chunk, entity, "entity_extraction");
      }
    }
  }

  for (const m of batch.memories ?? []) {
    const mem = ref("Memory", m.id);
    const existing = engine.getObject(mem);
    if (existing?.properties.forgotten === true) {
      p.skipped.push({ ref: mem, reason: "forgotten; ingest does not revive forgotten memories" });
      continue;
    }
    if (existing && existing.properties.owner !== m.owner) {
      p.errors.push(`${mem} belongs to another owner; ingest cannot change a memory's owner`);
      continue;
    }
    const from = existing ? engine.neighbours(mem, { linkType: "derived_from", direction: "out" })[0] : undefined;
    if (from && from.object.id !== batch.source.id) {
      p.errors.push(`${mem} is already derived from Source:${from.object.id}`);
      continue;
    }
    const missing = (m.chunkIds ?? []).filter((id) => !chunkRefs.has(ref("Chunk", id)) && !engine.getObject(ref("Chunk", id)));
    if (missing.length) {
      p.errors.push(`${mem} cites chunks that do not exist: ${missing.join(", ")}`);
      continue;
    }
    // createdAt is set once; re-ingest only refreshes the content.
    p.upsert("Memory", existing ? { id: m.id, content: m.content } : { id: m.id, content: m.content, owner: m.owner, createdAt: m.createdAt ?? now });
    p.link("derived_from", mem, src);
    p.edge(src, mem, "memory_extraction");
    for (const id of m.chunkIds ?? []) p.edge(ref("Chunk", id), mem, "memory_extraction");
    for (const t of m.tags ?? []) {
      const tag = p.upsert("Tag", { id: t.id, label: t.label }, { createOnly: true });
      p.link("tagged", mem, tag);
    }
  }
  return p;
}

/**
 * The audit trail names what was written but not the values: ingested text (memory content, chunk text) is
 * column-restricted, and auditors who read the trail must not see it there. payloadHash still binds the batch.
 */
export function auditSummary(changes: Change[]): unknown[] {
  return changes.map((c) => {
    if (c.op === "create") return { op: "create", ref: ref(c.type, String(c.properties.id)), fields: Object.keys(c.properties).sort() };
    if (c.op === "update") return { op: "update", ref: c.ref, fields: Object.keys(c.set).sort() };
    return c;
  });
}

/**
 * Writes one pipeline batch into the ontology. Validation, policy and the engine's own schema and
 * cardinality checks all run before anything is written; the commit is all-or-nothing.
 */
export function ingestBatch(engine: OntologyEngine, input: { actor: Actor; batch: IngestBatch; dryRun?: boolean }): IngestResult {
  const empty = { changes: [] as Change[], lineage: [] as PlannedLineage[], skipped: [], counts: { created: 0, updated: 0, linked: 0, unchanged: 0 } };
  const { actor, batch } = input;
  if (!actor || typeof actor.id !== "string" || !actor.id || !Array.isArray(actor.roles)) return { status: "denied", errors: ["an authenticated actor is required"], ...empty };
  const shapeErrors = validateIngestBatch(batch);
  if (shapeErrors.length) return { status: "invalid", errors: shapeErrors, ...empty };
  const target = ref("Source", batch.source.id);
  const payloadHash = sha256Hex(canonicalJson({ batch }));

  if (!actor.roles.some((r) => (INGEST_ROLES as readonly string[]).includes(r))) {
    const reason = `actor '${actor.id}' needs one of roles [${INGEST_ROLES.join(", ")}] to ingest`;
    const audit = input.dryRun ? undefined : engine.appendAudit({ actorId: actor.id, action: "ingest", outcome: "denied", target, payloadHash, changes: [], reason });
    return { status: "denied", errors: [reason], ...empty, ...(audit ? { audit } : {}) };
  }

  const p = plan(engine, batch);
  const body = { changes: p.changes, lineage: p.lineage, skipped: p.skipped, counts: p.counts };
  if (p.errors.length) return { status: "invalid", errors: p.errors, ...body };
  const planErrors = engine.planChanges(p.changes);
  if (planErrors.length) return { status: "invalid", errors: planErrors, ...body };
  if (input.dryRun) return { status: "dry_run", errors: [], ...body };

  const audit = engine.transaction(() => {
    if (p.changes.length) engine.applyChanges(p.changes);
    engine.lineage.addEdge(`agent:${actor.id}`, target, "action:ingest");
    for (const e of p.lineage) engine.lineage.addEdge(e.from, e.to, e.transformation);
    return engine.appendAudit({ actorId: actor.id, action: "ingest", outcome: "committed", target, payloadHash, changes: auditSummary(p.changes) });
  });
  return { status: "committed", errors: [], ...body, audit };
}
