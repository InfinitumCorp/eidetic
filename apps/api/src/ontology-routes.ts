// © Infinitum Corporation®. All rights reserved.
//
// The ontology read/query and action surface for people and AI agents (prefix /v1/ontology).
// Every route sits behind the API's sign-in middleware, so `actor` is always a signed-in ei·det·ic actor.
// Reads: schema, object search, neighbours, traversal, paths, governed metrics, lineage.
// Writes: only through governed Action Types (RBAC/ABAC/column policy, preconditions, dry run, hash-chained audit).
// Agents use the same operations through MCP-style tool descriptors (GET /tools, POST /tools/call).
// Admins and auditors can also read the audit trail and run a read-only integrity check.

import { Hono } from "hono";
import { z } from "zod";
import { EideticError, isWellFormedJson, type Actor, type Role } from "@eidetic/contracts";
import {
  MAX_TRAVERSAL_DEPTH,
  OntologyAccessError,
  checkIntegrity,
  OntologyReader,
  OntologyValidationError,
  INGEST_LIMITS,
  ingestBatch,
  repairOntology,
  exportOntology,
  restoreOntology,
  type RestoreResult,
  type ActionResult,
  type IngestBatch,
  type IngestResult,
  type RepairResult,
  type ExportResult,
  type Actor as OntologyActor,
  type EideticOntology,
  type ToolDescriptor,
} from "@eidetic/ontology";

type Variables = { actor: Actor; requestId: string };

/**
 * ei·det·ic roles mapped onto ontology roles. Admins may run every action; operators curate memories and
 * entities; reviewers and auditors read only (no action policy grants them anything).
 */
export const ONTOLOGY_ROLES: Record<Role, string[]> = {
  admin: ["admin"],
  operator: ["curator"],
  reviewer: ["reader"],
  auditor: ["reader", "auditor"],
};

export function toOntologyActor(actor: Actor): OntologyActor {
  return { id: actor.id, roles: ONTOLOGY_ROLES[actor.role] ?? [], attributes: { role: actor.role } };
}

const name = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);
const objectRef = z.string().min(3).max(200).regex(/^[A-Za-z][A-Za-z0-9_]{0,63}:[^\s]{1,128}$/, "must be an object reference Type:id");
const scalar = z.union([z.string().max(500), z.number(), z.boolean()]);
const condition = z.union([
  scalar,
  z
    .object({
      eq: scalar.optional(),
      ne: scalar.optional(),
      in: z.array(scalar).max(100).optional(),
      contains: z.string().max(200).optional(),
      gt: z.union([z.number(), z.string().max(64)]).optional(),
      gte: z.union([z.number(), z.string().max(64)]).optional(),
      lt: z.union([z.number(), z.string().max(64)]).optional(),
      lte: z.union([z.number(), z.string().max(64)]).optional(),
    })
    .strict(),
]);
const where = z
  .record(z.string().min(1).max(64), condition)
  .refine((r) => Object.keys(r).length <= 32, { message: "At most 32 filters." })
  .optional();
const direction = z.enum(["out", "in", "both"]);
const depth = z.number().int().min(1).max(MAX_TRAVERSAL_DEPTH);

export const searchBody = z
  .object({
    type: name,
    where,
    orderBy: z.object({ property: z.string().min(1).max(64), direction: z.enum(["asc", "desc"]).optional() }).strict().optional(),
    limit: z.number().int().min(1).max(500).default(50),
    offset: z.number().int().min(0).max(100_000).default(0),
  })
  .strict();
export const neighboursBody = z.object({ ref: objectRef, linkType: name.optional(), direction: direction.optional() }).strict();
export const traverseBody = z.object({ start: objectRef, linkTypes: z.array(name).max(20).optional(), direction: direction.optional(), maxDepth: depth.optional() }).strict();
export const pathsBody = z.object({ from: objectRef, to: objectRef, linkTypes: z.array(name).max(20).optional(), maxDepth: depth.optional() }).strict();
export const aggregateBody = z
  .object({
    metric: name,
    where,
    groupBy: z.union([z.object({ property: z.string().min(1).max(64) }).strict(), z.object({ linkType: name, direction: z.enum(["out", "in"]).optional() }).strict()]).optional(),
  })
  .strict();
export const lineageBody = z.object({ node: z.string().min(1).max(200), maxDepth: z.number().int().min(1).max(32).optional() }).strict();
export const actionBody = z.object({ params: z.record(z.string().min(1).max(64), z.unknown()), dryRun: z.boolean().default(false) }).strict();
const id = z.string().regex(/^[^\s:]{1,128}$/, "must be an id without spaces or ':'");
const text = z.string().min(1).max(10_000);
export const ingestBody = z
  .object({
    source: z.object({ id, kind: z.string().min(1).max(64), uri: z.string().max(2000).optional(), ingestedAt: z.string().datetime().optional() }).strict(),
    document: z
      .object({
        id,
        title: z.string().min(1).max(500),
        uri: z.string().max(2000).optional(),
        chunks: z
          .array(
            z
              .object({
                id,
                ordinal: z.number().int().min(0),
                text,
                entities: z.array(z.object({ id, name: z.string().min(1).max(500), kind: z.string().max(64).optional() }).strict()).max(INGEST_LIMITS.entitiesPerChunk).optional(),
              })
              .strict(),
          )
          .max(INGEST_LIMITS.chunks)
          .optional(),
      })
      .strict()
      .optional(),
    memories: z
      .array(
        z
          .object({
            id,
            content: text,
            owner: z.string().min(1).max(128),
            createdAt: z.string().datetime().optional(),
            chunkIds: z.array(id).max(INGEST_LIMITS.chunks).optional(),
            tags: z.array(z.object({ id, label: z.string().min(1).max(200) }).strict()).max(INGEST_LIMITS.tagsPerMemory).optional(),
          })
          .strict(),
      )
      .max(INGEST_LIMITS.memories)
      .optional(),
    dryRun: z.boolean().default(false),
  })
  .strict();
export const toolCallBody = z.object({ name: z.string().min(1).max(120), arguments: z.record(z.string().min(1).max(64), z.unknown()).default({}) }).strict();
export const repairBody = z.object({ dryRun: z.boolean().default(false) }).strict();

export const restoreBody = z.object({ bundle: z.unknown().refine((v) => v !== undefined, "bundle is required"), dryRun: z.boolean().default(false) }).strict();

export const ONTOLOGY_REQUEST_SCHEMAS = {
  OntologySearchRequest: searchBody,
  OntologyNeighboursRequest: neighboursBody,
  OntologyTraverseRequest: traverseBody,
  OntologyPathsRequest: pathsBody,
  OntologyAggregateRequest: aggregateBody,
  OntologyLineageRequest: lineageBody,
  OntologyActionRequest: actionBody,
  OntologyIngestRequest: ingestBody,
  OntologyRepairRequest: repairBody,
  OntologyRestoreRequest: restoreBody,
  OntologyToolCallRequest: toolCallBody,
};

/** HTTP status for an action outcome: refusals are errors, a plan or a commit is a success. */
export function actionStatus(result: ActionResult): 200 | 403 | 404 | 409 | 422 {
  switch (result.status) {
    case "committed":
    case "dry_run":
      return 200;
    case "denied":
      return 403;
    case "precondition_failed":
      return 409;
    default:
      return result.errors.some((e) => e.endsWith("is not registered")) ? 404 : 422;
  }
}

/** HTTP status for an ingest outcome, mirroring actions: a plan or a commit is a success. */
export function ingestStatus(result: IngestResult): 200 | 403 | 422 {
  return result.status === "committed" || result.status === "dry_run" ? 200 : result.status === "denied" ? 403 : 422;
}

/** HTTP status for a repair outcome: a plan or a commit is 200, a non-admin refusal is 403. */
export function repairStatus(result: RepairResult): 200 | 403 {
  return result.status === "denied" ? 403 : 200;
}

/** HTTP status for an export: a bundle is 200, a non-admin refusal is 403. */
export function exportStatus(result: ExportResult): 200 | 403 {
  return result.status === "denied" ? 403 : 200;
}

/** HTTP status for a restore: committed or dry run is 200, non-admin 403, a refused bundle 422. */
export function restoreStatus(result: RestoreResult): 200 | 403 | 422 {
  return result.status === "denied" ? 403 : result.status === "invalid" ? 422 : 200;
}

export const RESTORE_TOOL: ToolDescriptor = {
  name: "ontology.restore",
  description:
    "Restore the ontology from a verified export bundle (see ontology.export). Admins only. The target must be empty or its audit trail must be a prefix of the bundle's; set dryRun to validate without changing anything.",
  inputSchema: {
    type: "object",
    properties: { bundle: { type: "object" }, dryRun: { type: "boolean" } },
    required: ["bundle"],
    additionalProperties: false,
  },
};

export const EXPORT_TOOL: ToolDescriptor = {
  name: "ontology.export",
  description:
    "Export the full stored ontology (objects, links, lineage, audit trail) with a manifest of counts and a SHA-256 digest. Includes property values, so admins only.",
  inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
};

export const REPAIR_TOOL: ToolDescriptor = {
  name: "ontology.repair",
  description:
    "Remove stored links that are dangling or have an unregistered link type, as reported by the integrity check. Admins only; set dryRun to preview the plan. Other integrity issues are returned as manual.",
  inputSchema: {
    type: "object",
    properties: { dryRun: { type: "boolean" } },
    required: [],
    additionalProperties: false,
  },
};

export const INGEST_TOOL: ToolDescriptor = {
  name: "ontology.ingest",
  description:
    "Ingest one pipeline batch (source, document with chunks and entity mentions, extracted memories with tags) all-or-nothing, with per-object lineage. Admins and curators only; set dryRun to preview.",
  inputSchema: {
    type: "object",
    properties: {
      source: { type: "object", description: "{ id, kind, uri?, ingestedAt? }" },
      document: { type: "object", description: "{ id, title, uri?, chunks?: [{ id, ordinal, text, entities?: [{ id, name, kind? }] }] }" },
      memories: { type: "array", items: { type: "object" }, description: "[{ id, content, owner, createdAt?, chunkIds?, tags?: [{ id, label }] }]" },
      dryRun: { type: "boolean" },
    },
    required: ["source"],
    additionalProperties: false,
  },
};

/** True for ontology actors allowed to read the audit trail and run integrity checks. */
function canAudit(actor: OntologyActor): boolean {
  return actor.roles.includes("admin") || actor.roles.includes("auditor");
}

/** One read operation an agent can call by name. Each parses its own input, so HTTP and tool calls validate alike. */
interface ReadTool {
  descriptor: ToolDescriptor;
  schema: z.ZodType<unknown>;
  run: (input: never, actor: OntologyActor) => unknown;
}

function readTools(o: EideticOntology): ReadTool[] {
  const { engine, registry } = o;
  // Column-level read policy: every object an actor receives is masked for that actor.
  const reader = new OntologyReader(engine);
  const tool = <T>(
    toolName: string,
    description: string,
    schema: z.ZodType<T>,
    properties: ToolDescriptor["inputSchema"]["properties"],
    required: string[],
    run: (input: T, actor: OntologyActor) => unknown,
  ): ReadTool => ({
    descriptor: { name: toolName, description, inputSchema: { type: "object", properties, required, additionalProperties: false } },
    schema: schema as z.ZodType<unknown>,
    run: run as (input: never, actor: OntologyActor) => unknown,
  });
  return [
    tool("ontology.schema", "The object types, link types and governed metrics, with versions and deprecations.", z.object({}).strict(), {}, [], () => registry.toJSON()),
    tool(
      "ontology.search",
      "Filtered search over one object type. where: {property: value | {eq,ne,in,contains,gt,gte,lt,lte}}.",
      searchBody,
      { type: { type: "string" }, where: { type: "object" }, orderBy: { type: "object" }, limit: { type: "integer" }, offset: { type: "integer" } },
      ["type"],
      (q, actor) => reader.search(q, actor),
    ),
    tool(
      "ontology.neighbours",
      "Objects linked to one object, optionally over one link type and direction.",
      neighboursBody,
      { ref: { type: "string", description: "Type:id" }, linkType: { type: "string" }, direction: { type: "string" } },
      ["ref"],
      (q, actor) => ({ neighbours: reader.neighbours(q.ref, { linkType: q.linkType, direction: q.direction }, actor) }),
    ),
    tool(
      "ontology.traverse",
      `Breadth-first traversal from an object, at most ${MAX_TRAVERSAL_DEPTH} hops.`,
      traverseBody,
      { start: { type: "string" }, linkTypes: { type: "array", items: { type: "string" } }, direction: { type: "string" }, maxDepth: { type: "integer" } },
      ["start"],
      (q, actor) => ({ hits: reader.traverse(q.start, { linkTypes: q.linkTypes, direction: q.direction, maxDepth: q.maxDepth }, actor) }),
    ),
    tool(
      "ontology.paths",
      "Every simple path between two objects, up to a depth limit.",
      pathsBody,
      { from: { type: "string" }, to: { type: "string" }, linkTypes: { type: "array", items: { type: "string" } }, maxDepth: { type: "integer" } },
      ["from", "to"],
      (q) => ({ paths: reader.paths(q.from, q.to, { linkTypes: q.linkTypes, maxDepth: q.maxDepth }) }),
    ),
    tool(
      "ontology.metric",
      "Compute a governed metric (one canonical definition), optionally filtered and grouped by a property or a link.",
      aggregateBody,
      { metric: { type: "string" }, where: { type: "object" }, groupBy: { type: "object" } },
      ["metric"],
      (q, actor) => ({ metric: q.metric, rows: reader.aggregate(q.metric, { where: q.where, groupBy: q.groupBy }, actor) }),
    ),
    tool(
      "ontology.impact",
      "Everything downstream of an object, field (Type.field) or metric (metric:name): impact analysis.",
      lineageBody,
      { node: { type: "string" }, maxDepth: { type: "integer" } },
      ["node"],
      (q) => ({ node: q.node, impact: engine.lineage.impact(q.node, q.maxDepth) }),
    ),
    tool(
      "ontology.provenance",
      "Everything upstream of an object, field or metric: where its data came from.",
      lineageBody,
      { node: { type: "string" }, maxDepth: { type: "integer" } },
      ["node"],
      (q) => ({ node: q.node, provenance: engine.lineage.provenance(q.node, q.maxDepth) }),
    ),
    tool(
      "ontology.integrity",
      "Re-check stored objects, links, lineage and the audit chain against the current schema. Read-only; admins and auditors only. Issues name refs and property names, never values.",
      z.object({}).strict(),
      {},
      [],
      (_q, actor) => {
        if (!canAudit(actor)) throw new EideticError("FORBIDDEN", "Only admins and auditors can run the ontology integrity check.", 403, false);
        return checkIntegrity(engine);
      },
    ),
  ];
}

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new EideticError("VALIDATION", result.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "), 422, false);
  }
  return result.data;
}

async function readJson(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new EideticError("VALIDATION", "Request body must be JSON.", 422, false);
  }
  if (!isWellFormedJson(body)) throw new EideticError("VALIDATION", "Request body must be JSON.", 422, false);
  return body;
}

/**
 * Runs an engine read; schema errors from the ontology (unknown type, bad ref, unknown metric) become 422s and
 * column-policy refusals become 403s. The refusal names no property value, only that the query was refused.
 */
function guarded<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof OntologyValidationError) throw new EideticError("VALIDATION", err.errors.join("; "), 422, false);
    if (err instanceof OntologyAccessError) throw new EideticError("FORBIDDEN", "Your role cannot read or query that ontology property.", 403, false);
    throw err;
  }
}

export function createOntologyRoutes(ontology: EideticOntology): Hono<{ Variables: Variables }> {
  const r = new Hono<{ Variables: Variables }>();
  const tools = readTools(ontology);
  const byName = new Map(tools.map((t) => [t.descriptor.name, t]));
  const reader = new OntologyReader(ontology.engine);
  const runRead = (toolName: string, input: unknown, actor: Actor) => {
    const t = byName.get(toolName)!;
    const parsed = parse(t.schema, input);
    return guarded(() => t.run(parsed as never, toOntologyActor(actor)));
  };

  r.get("/schema", (c) => c.json(runRead("ontology.schema", {}, c.get("actor")) as object));
  r.post("/search", async (c) => c.json(runRead("ontology.search", await readJson(c), c.get("actor")) as object));
  r.get("/objects/:ref", (c) => {
    const key = parse(objectRef, c.req.param("ref"));
    const object = guarded(() => reader.getObject(key, toOntologyActor(c.get("actor"))));
    if (!object) throw new EideticError("NOT_FOUND", `${key} does not exist.`, 404, false);
    return c.json({ object });
  });
  r.post("/neighbours", async (c) => c.json(runRead("ontology.neighbours", await readJson(c), c.get("actor")) as object));
  r.post("/traverse", async (c) => c.json(runRead("ontology.traverse", await readJson(c), c.get("actor")) as object));
  r.post("/paths", async (c) => c.json(runRead("ontology.paths", await readJson(c), c.get("actor")) as object));
  r.post("/metrics", async (c) => c.json(runRead("ontology.metric", await readJson(c), c.get("actor")) as object));
  r.post("/lineage/impact", async (c) => c.json(runRead("ontology.impact", await readJson(c), c.get("actor")) as object));
  r.post("/lineage/provenance", async (c) => c.json(runRead("ontology.provenance", await readJson(c), c.get("actor")) as object));

  r.get("/actions", (c) => c.json({ actions: ontology.actions.describe() }));
  r.post("/actions/:name", async (c) => {
    const body = parse(actionBody, await readJson(c));
    const result = ontology.actions.run(c.req.param("name"), { actor: toOntologyActor(c.get("actor")), params: body.params, dryRun: body.dryRun });
    return c.json(result, actionStatus(result));
  });

  // Pipeline ingest: writes a whole batch with lineage; governed like an action (roles, dry run, audit).
  const runIngest = (input: unknown, actor: Actor): IngestResult => {
    const { dryRun, ...batch } = parse(ingestBody, input);
    return ingestBatch(ontology.engine, { actor: toOntologyActor(actor), batch: batch as IngestBatch, dryRun });
  };
  r.post("/ingest", async (c) => {
    const result = runIngest(await readJson(c), c.get("actor"));
    return c.json(result, ingestStatus(result));
  });

  // The ontology's own hash-chained audit trail: who ran which action on what, including denials.
  r.get("/audit", (c) => {
    const actor = c.get("actor");
    if (actor.role !== "admin" && actor.role !== "auditor") throw new EideticError("FORBIDDEN", "Only admins and auditors can read the ontology audit trail.", 403, false);
    const entries = ontology.engine.auditLog();
    return c.json({ entries, verification: ontology.engine.verifyAudit(entries) });
  });

  // Read-only integrity check of the stored ontology against the current registry.
  r.get("/integrity", (c) => c.json(runRead("ontology.integrity", {}, c.get("actor")) as object));

  // Admin-only guarded repair: prune links that are dangling or have an unregistered link type.
  const runRepair = (input: unknown, actor: Actor): RepairResult => {
    const { dryRun } = parse(repairBody, input);
    return repairOntology(ontology.engine, { actor: toOntologyActor(actor), dryRun });
  };
  // Admin-only export: manifest (counts, digest, audit head) plus the full snapshot.
  const runExport = (input: unknown, actor: Actor): ExportResult => {
    parse(z.object({}).strict(), input);
    return exportOntology(ontology.engine, { actor: toOntologyActor(actor) });
  };
  const runRestore = (input: unknown, actor: Actor): RestoreResult => {
    const { bundle, dryRun } = parse(restoreBody, input);
    return restoreOntology(ontology.engine, { actor: toOntologyActor(actor), bundle, dryRun });
  };
  r.post("/restore", async (c) => {
    const result = runRestore(await readJson(c), c.get("actor"));
    return c.json(result, restoreStatus(result));
  });
  r.get("/export", (c) => {
    const result = runExport({}, c.get("actor"));
    return c.json(result, exportStatus(result));
  });
  r.post("/repair", async (c) => {
    const result = runRepair(await readJson(c), c.get("actor"));
    return c.json(result, repairStatus(result));
  });

  // MCP-style agent surface: list tools, then call one by name with JSON arguments.
  r.get("/tools", (c) => c.json({ tools: [...tools.map((t) => t.descriptor), INGEST_TOOL, REPAIR_TOOL, EXPORT_TOOL, RESTORE_TOOL, ...ontology.actions.describe()] }));
  r.post("/tools/call", async (c) => {
    const call = parse(toolCallBody, await readJson(c));
    const read = byName.get(call.name);
    if (read) return c.json({ tool: call.name, isError: false, content: runRead(call.name, call.arguments, c.get("actor")) });
    if (call.name === INGEST_TOOL.name) {
      const result = runIngest(call.arguments, c.get("actor"));
      const status = ingestStatus(result);
      return c.json({ tool: call.name, isError: status !== 200, content: result }, status);
    }
    if (call.name === REPAIR_TOOL.name) {
      const result = runRepair(call.arguments, c.get("actor"));
      const status = repairStatus(result);
      return c.json({ tool: call.name, isError: status !== 200, content: result }, status);
    }
    if (call.name === RESTORE_TOOL.name) {
      const result = runRestore(call.arguments, c.get("actor"));
      const status = restoreStatus(result);
      return c.json({ tool: call.name, isError: status !== 200, content: result }, status);
    }
    if (call.name === EXPORT_TOOL.name) {
      const result = runExport(call.arguments, c.get("actor"));
      const status = exportStatus(result);
      return c.json({ tool: call.name, isError: status !== 200, content: result }, status);
    }
    const prefix = "ontology.action.";
    if (call.name.startsWith(prefix)) {
      const { dryRun, ...params } = call.arguments;
      if (dryRun !== undefined && typeof dryRun !== "boolean") throw new EideticError("VALIDATION", "dryRun must be a boolean.", 422, false);
      const result = ontology.actions.run(call.name.slice(prefix.length), { actor: toOntologyActor(c.get("actor")), params, dryRun: dryRun === true });
      const status = actionStatus(result);
      return c.json({ tool: call.name, isError: status !== 200, content: result }, status);
    }
    throw new EideticError("NOT_FOUND", `No ontology tool named ${call.name}.`, 404, false);
  });

  return r;
}
