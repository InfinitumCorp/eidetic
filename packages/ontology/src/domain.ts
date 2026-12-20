// © Infinitum Corporation®. All rights reserved.
//
// Eidetic's own ontology: memories, the documents and chunks they come from, the entities those
// chunks mention, sources and tags, plus the governed metrics and actions agents use on them.

import { OntologyActions, type ActionContext } from "./actions.js";
import { OntologyEngine, ref, type Change, type EngineOptions } from "./engine.js";
import { OntologyRegistry } from "./registry.js";

export function registerEideticTypes(registry: OntologyRegistry): void {
  registry.registerObjectType({
    name: "Source",
    primaryKey: "id",
    description: "Where a memory or document came from (upload, connector, chat, web).",
    properties: {
      id: { type: "string", required: true },
      kind: { type: "string", required: true },
      uri: { type: "string" },
      ingestedAt: { type: "datetime" },
    },
  });
  registry.registerObjectType({
    name: "Memory",
    primaryKey: "id",
    description: "A remembered fact or note that agents recall.",
    tags: ["pii:possible"],
    ownerProperty: "owner",
    properties: {
      id: { type: "string", required: true },
      // Memory text may hold personal data: curators, admins and the memory's owner read it; reviewers and auditors see it masked.
      content: { type: "string", required: true, readRoles: ["admin", "curator"], ownerReadable: true },
      owner: { type: "string", required: true },
      createdAt: { type: "datetime", required: true },
      lastAccessedAt: { type: "datetime" },
      recallQueries: { type: "integer" },
      recallHits: { type: "integer" },
      pinned: { type: "boolean" },
      forgotten: { type: "boolean" },
      forgottenAt: { type: "datetime" },
      forgetReason: { type: "string", readRoles: ["admin", "curator", "auditor"], ownerReadable: true },
    },
  });
  registry.registerObjectType({
    name: "Document",
    primaryKey: "id",
    properties: {
      id: { type: "string", required: true },
      title: { type: "string", required: true },
      uri: { type: "string" },
    },
  });
  registry.registerObjectType({
    name: "Chunk",
    primaryKey: "id",
    properties: {
      id: { type: "string", required: true },
      ordinal: { type: "integer", required: true },
      text: { type: "string", required: true, readRoles: ["admin", "curator"] },
    },
  });
  registry.registerObjectType({
    name: "Entity",
    primaryKey: "id",
    properties: {
      id: { type: "string", required: true },
      name: { type: "string", required: true },
      kind: { type: "string" },
      mergedInto: { type: "string" },
      mergedAt: { type: "datetime" },
    },
  });
  registry.registerObjectType({
    name: "Tag",
    primaryKey: "id",
    properties: {
      id: { type: "string", required: true },
      label: { type: "string", required: true },
    },
  });

  registry.registerLinkType({ name: "derived_from", sourceType: "Memory", targetType: "Source", cardinality: "many-to-one", description: "The source a memory was extracted from." });
  registry.registerLinkType({ name: "has_chunk", sourceType: "Document", targetType: "Chunk", cardinality: "one-to-many", description: "A document is split into chunks; each chunk belongs to one document." });
  registry.registerLinkType({ name: "mentions", sourceType: "Chunk", targetType: "Entity", cardinality: "many-to-many" });
  registry.registerLinkType({ name: "tagged", sourceType: "Memory", targetType: "Tag", cardinality: "many-to-many" });

  registry.registerMetric({
    name: "recall_hit_rate",
    objectType: "Memory",
    aggregation: "ratio",
    numerator: "recallHits",
    denominator: "recallQueries",
    filter: { forgotten: { ne: true } },
    unit: "ratio",
    description: "Share of recall queries that returned the memory: sum(recallHits) / sum(recallQueries), forgotten memories excluded.",
  });
  registry.registerMetric({
    name: "memory_freshness",
    objectType: "Memory",
    aggregation: "avg",
    property: "lastAccessedAt",
    transform: "age_days",
    filter: { forgotten: { ne: true } },
    unit: "days",
    description: "Average days since a memory was last recalled (lower is fresher), forgotten memories excluded.",
  });
}

function memoryNotForgotten(ctx: ActionContext): string | undefined {
  return ctx.target.properties.forgotten === true ? `${ref(ctx.target.type, ctx.target.id)} is forgotten` : undefined;
}

export function registerEideticActions(actions: OntologyActions): void {
  actions.register({
    name: "pin_memory",
    objectType: "Memory",
    targetParam: "memoryId",
    description: "Pin or unpin a memory so it is always recalled and cannot be forgotten.",
    parameters: {
      memoryId: { type: "string", required: true },
      pinned: { type: "boolean", required: true },
    },
    policy: { anyRole: ["curator", "admin"], ownerProperty: "owner" },
    preconditions: [memoryNotForgotten],
    plan: (ctx) => [{ op: "update", ref: ref("Memory", ctx.target.id), set: { pinned: ctx.params.pinned as boolean } }],
  });

  actions.register({
    name: "forget_memory",
    objectType: "Memory",
    targetParam: "memoryId",
    description: "Soft-forget a memory: it stays on record for audit but is excluded from recall and metrics.",
    parameters: {
      memoryId: { type: "string", required: true },
      reason: { type: "string", required: true, description: "Why the memory is forgotten (kept in the audit trail)." },
    },
    policy: { anyRole: ["admin"], ownerProperty: "owner" },
    preconditions: [
      memoryNotForgotten,
      (ctx) => (ctx.target.properties.pinned === true ? `Memory:${ctx.target.id} is pinned; unpin it first` : undefined),
      (ctx) => (typeof ctx.params.reason === "string" && ctx.params.reason.trim() ? undefined : "a reason is required"),
    ],
    plan: (ctx) => [
      { op: "update", ref: ref("Memory", ctx.target.id), set: { forgotten: true, forgottenAt: ctx.now.toISOString(), forgetReason: String(ctx.params.reason).trim() } },
    ],
  });

  actions.register({
    name: "merge_entities",
    objectType: "Entity",
    targetParam: "entityId",
    description: "Merge a duplicate entity into another: its mentions move to the surviving entity and it is marked merged.",
    parameters: {
      entityId: { type: "string", required: true, description: "The duplicate entity that will be merged away." },
      intoEntityId: { type: "string", required: true, description: "The entity that survives." },
    },
    policy: { anyRole: ["curator", "admin"] },
    preconditions: [
      (ctx) => (ctx.params.entityId === ctx.params.intoEntityId ? "an entity cannot be merged into itself" : undefined),
      (ctx) => (ctx.target.properties.mergedInto ? `Entity:${ctx.target.id} is already merged` : undefined),
      (ctx) => {
        const into = ctx.engine.getObject(ref("Entity", String(ctx.params.intoEntityId)));
        if (!into) return `Entity:${String(ctx.params.intoEntityId)} does not exist`;
        return into.properties.mergedInto ? `Entity:${into.id} is itself merged` : undefined;
      },
    ],
    plan: (ctx) => {
      const from = ref("Entity", ctx.target.id);
      const into = ref("Entity", String(ctx.params.intoEntityId));
      const already = new Set(ctx.engine.neighbours(into, { linkType: "mentions", direction: "in" }).map((n) => n.link.source));
      const changes: Change[] = [];
      for (const n of ctx.engine.neighbours(from, { linkType: "mentions", direction: "in" })) {
        changes.push({ op: "unlink", linkType: "mentions", source: n.link.source, target: from });
        if (!already.has(n.link.source)) changes.push({ op: "link", linkType: "mentions", source: n.link.source, target: into });
      }
      changes.push({ op: "update", ref: from, set: { mergedInto: ctx.params.intoEntityId as string, mergedAt: ctx.now.toISOString() } });
      return changes;
    },
  });
}

/** Schema-level lineage: which fields feed which objects, metrics and agents. */
export function registerEideticLineage(engine: OntologyEngine): void {
  const l = engine.lineage;
  l.addEdge("Source.uri", "Document.uri", "ingest");
  l.addEdge("Document", "Chunk", "chunking");
  l.addEdge("Chunk.text", "Entity.name", "entity_extraction");
  l.addEdge("Source", "Memory", "memory_extraction");
  l.addEdge("Chunk.text", "Memory.content", "memory_extraction");
  l.addEdge("Memory.recallHits", "metric:recall_hit_rate", "ratio");
  l.addEdge("Memory.recallQueries", "metric:recall_hit_rate", "ratio");
  l.addEdge("Memory.lastAccessedAt", "metric:memory_freshness", "avg(age_days)");
  l.addEdge("Memory.forgotten", "metric:recall_hit_rate", "filter");
  l.addEdge("Memory.forgotten", "metric:memory_freshness", "filter");
  l.addEdge("Memory.content", "agent:recall", "retrieval");
  l.addEdge("metric:recall_hit_rate", "agent:recall", "ranking_feedback");
}

export interface EideticOntology {
  registry: OntologyRegistry;
  engine: OntologyEngine;
  actions: OntologyActions;
}

export function createEideticOntology(options: EngineOptions = {}): EideticOntology {
  const registry = new OntologyRegistry(options.clock);
  registerEideticTypes(registry);
  const engine = new OntologyEngine(registry, options);
  registerEideticLineage(engine);
  const actions = new OntologyActions(engine);
  registerEideticActions(actions);
  return { registry, engine, actions };
}
