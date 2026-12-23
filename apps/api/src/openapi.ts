// © Infinitum Corporation®. All rights reserved.

import { z } from "zod";
import { PRODUCT } from "@eidetic/contracts";

type Method = "get" | "post" | "put";
type Role = "admin" | "operator" | "reviewer" | "auditor";

export interface RouteDoc {
  method: Method;
  /** Hono pattern, e.g. /v1/subjects/:cid/withdraw. */
  path: string;
  tag: string;
  summary: string;
  /** Who may call it. Omitted: any signed-in role. */
  roles?: Role[];
  /** Key into the request schemas. */
  body?: string;
  query?: string;
  status?: number;
  /** Extra documented error statuses beyond 401/403/422. */
  errors?: number[];
  /** Key into RESPONSE_SCHEMAS: the JSON body of the success response. */
  response?: string;
  /** No bearer token needed. */
  open?: boolean;
}

/**
 * Every route the API serves. A test compares this list with the routes Hono registered, so a new route cannot
 * ship undocumented. Assistant passthroughs (@conjure, @scalvs, @search) are listed once each.
 */
export const ROUTES: RouteDoc[] = [
  { method: "get", path: "/v1/health", tag: "Service", summary: "Liveness and database status. 503 when the database is down.", open: true },
  { method: "get", path: "/v1/openapi.json", tag: "Service", summary: "This document." },
  { method: "get", path: "/v1/me", tag: "Service", summary: "The signed-in actor and role." },
  { method: "get", path: "/v1/edition", tag: "Service", summary: "Product, MIL status and adapter names." },
  { method: "get", path: "/v1/seams", tag: "Service", summary: "External systems and whether each is wired, mocked or off." },
  { method: "get", path: "/v1/sites/:assetId", tag: "Service", summary: "Describe a site asset." },

  { method: "get", path: "/v1/settings/geo-routing", tag: "Geo routing", summary: "Whether country and site-category labels are on." },
  { method: "put", path: "/v1/settings/geo-routing", tag: "Geo routing", summary: "Turn geo routing on or off.", roles: ["admin"], body: "GeoRoutingSettings" },
  { method: "post", path: "/v1/geo/lookup", tag: "Geo routing", summary: "Label an IP or domain. Never used for identity matching.", roles: ["admin"], body: "GeoLookupRequest" },

  { method: "get", path: "/v1/purposes", tag: "Purposes", summary: "Published purposes." },
  { method: "post", path: "/v1/purposes", tag: "Purposes", summary: "Publish or edit a purpose. Audited.", roles: ["admin"], body: "PurposeRequest", status: 201 },

  { method: "get", path: "/v1/subjects", tag: "Subjects and consent", summary: "Enrolled subjects and their consent.", roles: ["admin", "auditor"] },
  { method: "post", path: "/v1/subjects", tag: "Subjects and consent", summary: "Enroll a subject with consent per purpose. Audited.", roles: ["admin"], body: "EnrollRequest", status: 201 },
  { method: "get", path: "/v1/subjects/:cid/access-report", tag: "Subjects and consent", summary: "Subject access report: consents and audit activity. The export is audited.", roles: ["admin", "auditor"] },
  { method: "post", path: "/v1/subjects/:cid/withdraw", tag: "Subjects and consent", summary: "Withdraw all consent and purge the sealed template. Audited.", roles: ["admin"] },
  { method: "post", path: "/v1/subjects/:cid/erase", tag: "Subjects and consent", summary: "Right to erasure: withdraw all consent, purge the sealed template and remove the display name and record attributes. The CID stays for the audit chain. Audited.", roles: ["admin"] },
  { method: "post", path: "/v1/subjects/:cid/consents/:purposeCode/withdraw", tag: "Subjects and consent", summary: "Withdraw consent for one purpose. Withdrawing the last one is a full withdrawal and purges the template. Audited.", roles: ["admin"] },
  { method: "post", path: "/v1/subjects/:cid/consents/:purposeCode/renew", tag: "Subjects and consent", summary: "Renew an expiring consent with a new signed receipt and a later expiry. Same datasets and legal basis. Audited.", roles: ["admin"], body: "RenewalRequest" },
  { method: "post", path: "/v1/consents/sweep", tag: "Subjects and consent", summary: "Purge templates whose consent has all lapsed. Audited per subject.", roles: ["admin"] },

  { method: "post", path: "/v1/searches", tag: "Search and review", summary: "Run a consent-checked search. Results are unconfirmed until a reviewer decides. Audited.", body: "SearchRequest", status: 201 },
  { method: "get", path: "/v1/searches/allowance", tag: "Search and review", summary: "The caller's searches left this hour. A hint only; the limit is enforced on every search." },
  { method: "get", path: "/v1/reviews", tag: "Search and review", summary: "Review queue, newest first. The pending queue is whole; decided lists default to the newest 200 (?limit= up to 500). Operators see only their own searches.", query: "ReviewsQuery" },
  { method: "get", path: "/v1/reviews/:id", tag: "Search and review", summary: "One review with its candidates." },
  { method: "post", path: "/v1/reviews/:id/decide", tag: "Search and review", summary: "Record a reviewer's decision. The searcher cannot decide their own search. Audited.", roles: ["reviewer"], body: "DecisionRequest" },

  { method: "get", path: "/v1/stats/usage", tag: "Audit", summary: "Searches run and refused, refusal codes, decisions and pending reviews over the last ?hours= (1 to 2160, default 24). No biometric data.", roles: ["admin", "auditor"], query: "UsageQuery" },
  { method: "get", path: "/v1/audit", tag: "Audit", summary: "The hash-chained audit log, newest first, paged. Filter by ?action=, ?actor= (actor id), ?from= (at or after) and ?to= (before).", roles: ["admin", "auditor"], query: "AuditQuery" },
  { method: "get", path: "/v1/audit/verify", tag: "Audit", summary: "Recompute the hash chain and Merkle checkpoints.", roles: ["admin", "auditor"] },
  { method: "get", path: "/v1/audit/export", tag: "Audit", summary: "The whole log as a signed export, verifiable offline. Taking it is audited, and the file includes that entry.", roles: ["admin", "auditor"] },

  { method: "post", path: "/v1/bias/evaluations", tag: "Bias", summary: "Record a bias evaluation for a model release.", roles: ["admin"], body: "BiasEvaluationRequest", status: 201 },
  { method: "post", path: "/v1/bias/fixture-evaluations", tag: "Bias", summary: "Run a bias evaluation over synthetic fixtures.", roles: ["admin"], body: "BiasFixtureEvaluationRequest", status: 201 },
  { method: "get", path: "/v1/bias/evaluations/:releaseId", tag: "Bias", summary: "A recorded bias report.", roles: ["admin", "auditor"] },

  { method: "post", path: "/v1/demo/seed", tag: "Demo", summary: "Seed the synthetic review queue. Only when DEMO_MODE is on.", roles: ["admin"], status: 201 },

  { method: "get", path: "/v1/conjure", tag: "Assistants", summary: "@conjure passthrough. Only the actor's text leaves. Off on MIL." },
  { method: "post", path: "/v1/conjure", tag: "Assistants", summary: "@conjure passthrough. Only the actor's text leaves. Off on MIL." },
  { method: "get", path: "/v1/openclaw", tag: "Assistants", summary: "@scalvs passthrough. Only the actor's text leaves. Off on MIL." },
  { method: "post", path: "/v1/openclaw", tag: "Assistants", summary: "@scalvs passthrough. Only the actor's text leaves. Off on MIL." },
  { method: "get", path: "/v1/search", tag: "Assistants", summary: "@search passthrough: a web answer with numbered sources. Off on MIL." },
  { method: "post", path: "/v1/search", tag: "Assistants", summary: "@search passthrough: a web answer with numbered sources. Off on MIL." },
  { method: "get", path: "/v1/ontology/schema", tag: "Ontology", summary: "The registered object, link and metric types.", response: "OntologySchema" },
  { method: "post", path: "/v1/ontology/search", tag: "Ontology", summary: "Filtered object search.", body: "OntologySearchRequest", response: "OntologySearchResult" },
  { method: "get", path: "/v1/ontology/objects/:ref", tag: "Ontology", summary: "One object by Type:key reference.", errors: [404], response: "OntologyObjectResult" },
  { method: "post", path: "/v1/ontology/neighbours", tag: "Ontology", summary: "Linked objects one hop away.", body: "OntologyNeighboursRequest", response: "OntologyNeighbours" },
  { method: "post", path: "/v1/ontology/traverse", tag: "Ontology", summary: "Multi-hop link traversal with a depth limit.", body: "OntologyTraverseRequest", response: "OntologyTraverse" },
  { method: "post", path: "/v1/ontology/paths", tag: "Ontology", summary: "Paths between two objects.", body: "OntologyPathsRequest", response: "OntologyPaths" },
  { method: "post", path: "/v1/ontology/metrics", tag: "Ontology", summary: "Governed metric, optionally grouped.", body: "OntologyMetricRequest", response: "OntologyMetricResult" },
  { method: "post", path: "/v1/ontology/lineage/impact", tag: "Ontology", summary: "Everything downstream of an object or field.", body: "OntologyLineageRequest", response: "OntologyImpact" },
  { method: "post", path: "/v1/ontology/lineage/provenance", tag: "Ontology", summary: "Everything upstream of an object or field.", body: "OntologyLineageRequest", response: "OntologyProvenance" },
  { method: "get", path: "/v1/ontology/actions", tag: "Ontology", summary: "Governed action types and their parameters.", response: "OntologyActionList" },
  { method: "post", path: "/v1/ontology/actions/:name", tag: "Ontology", summary: "Run a governed action, or dry-run it. Policy checked and audited.", errors: [404, 409], body: "OntologyActionRequest", response: "OntologyActionResult" },
  { method: "post", path: "/v1/ontology/ingest", tag: "Ontology", summary: "Ingest a batch with lineage. Governed and audited.", body: "OntologyIngestRequest", response: "OntologyIngestResult" },
  { method: "get", path: "/v1/ontology/audit", tag: "Ontology", summary: "The ontology's hash-chained audit trail.", roles: ["admin", "auditor"], response: "OntologyAuditTrail" },
  { method: "get", path: "/v1/ontology/integrity", tag: "Ontology", summary: "Read-only integrity check of the stored ontology.", response: "OntologyIntegrityReport", roles: ["admin", "auditor"] },
  { method: "post", path: "/v1/ontology/restore", tag: "Ontology", summary: "Restore from a verified export bundle. Admin only, audited.", roles: ["admin"], body: "OntologyRestoreRequest", response: "OntologyRestoreResult" },
  { method: "get", path: "/v1/ontology/export", tag: "Ontology", summary: "Export a snapshot with a digest manifest. Admin only, audited.", response: "OntologyExportResult", roles: ["admin"] },
  { method: "post", path: "/v1/ontology/repair", tag: "Ontology", summary: "Prune dangling or unregistered-type links. Admin only; dryRun previews.", response: "OntologyRepairResult", roles: ["admin"], body: "OntologyRepairRequest" },
  { method: "get", path: "/v1/ontology/tools", tag: "Ontology", summary: "MCP-style tool descriptors for AI agents.", response: "OntologyToolList" },
  { method: "post", path: "/v1/ontology/tools/call", tag: "Ontology", summary: "Call an ontology tool by name with JSON arguments.", errors: [404], body: "OntologyToolCallRequest", response: "OntologyToolCallResult" },
];

const ERROR_SCHEMA = {
  type: "object",
  required: ["error"],
  properties: {
    error: {
      type: "object",
      required: ["code", "message", "matchRan", "requestId"],
      properties: {
        code: { type: "string", description: "A stable code such as CONSENT_REQUIRED, FORBIDDEN or VALIDATION." },
        message: { type: "string", description: "A sentence a person can act on." },
        matchRan: { type: "boolean", description: "Whether a biometric match ran before the refusal. Almost always false." },
        requestId: { type: "string", description: "Matches the X-Request-Id header. Quote it when asking for support." },
      },
    },
  },
};

/** Hand-written JSON Schemas for response bodies, keyed by RouteDoc.response. */
export const RESPONSE_SCHEMAS: Record<string, Record<string, unknown>> = {
  OntologyExportResult: {
    type: "object",
    required: ["status", "errors"],
    properties: {
      status: { enum: ["exported", "denied"] },
      errors: { type: "array", items: { type: "string" } },
      bundle: {
        type: "object",
        required: ["manifest", "snapshot"],
        properties: {
          manifest: {
            type: "object",
            required: ["format", "version", "exportedAt", "exportedBy", "counts", "digest", "auditHead"],
            properties: {
              format: { enum: ["eidetic-ontology-export"] },
              version: { enum: [1] },
              exportedAt: { type: "string" },
              exportedBy: { type: "string" },
              counts: { type: "object", required: ["objects", "links", "lineage", "audit"], properties: Object.fromEntries(["objects", "links", "lineage", "audit"].map((k) => [k, { type: "integer" }])) },
              digest: { type: "string", description: "SHA-256 hex of the canonical snapshot JSON." },
              auditHead: { type: ["string", "null"] },
            },
          },
          snapshot: { type: "object" },
        },
      },
    },
  },
  OntologyRestoreResult: {
    type: "object",
    required: ["action", "status", "errors"],
    properties: {
      action: { enum: ["restore_ontology"] },
      status: { enum: ["committed", "dry_run", "denied", "invalid"] },
      errors: { type: "array", items: { type: "string" } },
      counts: { type: "object", required: ["objects", "links", "lineage", "audit"], properties: Object.fromEntries(["objects", "links", "lineage", "audit"].map((k) => [k, { type: "integer" }])) },
      audit: { type: "object", description: "The hash-chained restore_ontology audit entry, present on commit." },
    },
  },
  OntologyAuditTrail: {
    type: "object",
    required: ["entries", "verification"],
    properties: {
      entries: {
        type: "array",
        items: {
          type: "object",
          required: ["seq", "recordedAt", "actorId", "action", "outcome", "target", "payloadHash", "changes", "prevHash", "hash"],
          properties: {
            seq: { type: "integer" },
            recordedAt: { type: "string" },
            actorId: { type: "string" },
            action: { type: "string" },
            outcome: { enum: ["committed", "denied"] },
            target: { type: ["string", "null"] },
            payloadHash: { type: "string" },
            changes: { type: "array", items: {} },
            reason: { type: "string" },
            prevHash: { type: "string" },
            hash: { type: "string" },
          },
        },
      },
      verification: {
        type: "object",
        required: ["ok"],
        properties: { ok: { type: "boolean" }, brokenAt: { type: "integer" }, reason: { type: "string" } },
      },
    },
  },
  OntologySchema: {
    type: "object",
    required: ["objectTypes", "linkTypes", "metrics"],
    properties: Object.fromEntries(["objectTypes", "linkTypes", "metrics"].map((k) => [k, { type: "array", items: { type: "object", required: ["name"], properties: { name: { type: "string" } } } }])),
  },
  OntologySearchResult: {
    type: "object",
    required: ["total", "items"],
    properties: { total: { type: "integer" }, items: { type: "array", items: { type: "object" } } },
  },
  OntologyNeighbours: {
    type: "object",
    required: ["neighbours"],
    properties: {
      neighbours: {
        type: "array",
        items: { type: "object", required: ["link", "direction", "object"], properties: { link: { type: "object" }, direction: { type: "string", enum: ["out", "in"] }, object: { type: "object" } } },
      },
    },
  },
  OntologyTraverse: {
    type: "object",
    required: ["hits"],
    properties: { hits: { type: "array", items: { type: "object" } } },
  },
  OntologyPaths: {
    type: "object",
    required: ["paths"],
    properties: { paths: { type: "array", items: { type: "array", items: { type: "object" } } } },
  },
  OntologyMetricResult: {
    type: "object",
    required: ["metric", "rows"],
    properties: { metric: { type: "string" }, rows: { type: "array", items: { type: "object" } } },
  },
  OntologyImpact: {
    type: "object",
    required: ["impact"],
    properties: { impact: { type: "array", items: { type: "object", required: ["node"], properties: { node: { type: "string" } } } } },
  },
  OntologyProvenance: {
    type: "object",
    required: ["provenance"],
    properties: { provenance: { type: "array", items: { type: "object", required: ["node"], properties: { node: { type: "string" } } } } },
  },
  OntologyObjectResult: {
    type: "object",
    required: ["object"],
    properties: { object: { type: "object" } },
  },
  OntologyActionResult: {
    type: "object",
    required: ["action", "status", "errors", "changes"],
    properties: {
      action: { type: "string" },
      status: { enum: ["committed", "dry_run", "denied", "invalid", "precondition_failed"] },
      errors: { type: "array", items: { type: "string" } },
      changes: { type: "array", items: { type: "object" } },
      audit: { type: "object", description: "The hash-chained audit entry, present when the run was recorded." },
    },
  },
  OntologyToolList: {
    type: "object",
    required: ["tools"],
    properties: { tools: { type: "array", items: { type: "object", required: ["name"], properties: { name: { type: "string" }, description: { type: "string" }, inputSchema: { type: "object" } } } } },
  },
  OntologyToolCallResult: {
    type: "object",
    required: ["tool", "isError", "content"],
    properties: { tool: { type: "string" }, isError: { type: "boolean" }, content: {} },
  },
  OntologyIngestResult: {
    type: "object",
    required: ["status", "errors", "changes", "lineage", "skipped", "counts"],
    properties: {
      status: { enum: ["committed", "dry_run", "denied", "invalid"] },
      errors: { type: "array", items: { type: "string" } },
      changes: { type: "array", items: { type: "object" } },
      lineage: {
        type: "array",
        items: { type: "object", required: ["from", "to", "transformation"], properties: { from: { type: "string" }, to: { type: "string" }, transformation: { type: "string" } } },
      },
      skipped: { type: "array", items: { type: "object", required: ["ref", "reason"], properties: { ref: { type: "string" }, reason: { type: "string" } } } },
      counts: {
        type: "object",
        required: ["created", "updated", "linked", "unchanged"],
        properties: Object.fromEntries(["created", "updated", "linked", "unchanged"].map((k) => [k, { type: "integer" }])),
      },
      audit: { type: "object", description: "The hash-chained ingest audit entry, present on commit or denial." },
    },
  },
  OntologyActionList: {
    type: "object",
    required: ["actions"],
    properties: { actions: { type: "array", items: { type: "object", required: ["name"], properties: { name: { type: "string" } } } } },
  },
  OntologyIntegrityReport: {
    type: "object",
    required: ["ok", "checkedAt", "counts", "issues"],
    properties: {
      ok: { type: "boolean" },
      checkedAt: { type: "string" },
      counts: {
        type: "object",
        required: ["objects", "links", "lineageEdges", "auditEntries", "errors", "warnings"],
        properties: Object.fromEntries(["objects", "links", "lineageEdges", "auditEntries", "errors", "warnings"].map((k) => [k, { type: "integer" }])),
      },
      issues: {
        type: "array",
        items: {
          type: "object",
          required: ["kind", "severity", "subject", "detail"],
          properties: { kind: { type: "string" }, severity: { enum: ["error", "warning"] }, subject: { type: "string" }, detail: { type: "string" } },
        },
      },
    },
  },
  OntologyRepairResult: {
    type: "object",
    required: ["action", "status", "errors", "steps", "lineageSteps", "manual"],
    properties: {
      action: { enum: ["repair_ontology"] },
      status: { enum: ["committed", "dry_run", "denied"] },
      errors: { type: "array", items: { type: "string" } },
      steps: {
        type: "array",
        items: {
          type: "object",
          required: ["op", "linkId", "linkType", "source", "target", "issue"],
          properties: { op: { enum: ["unlink"] }, linkId: { type: "string" }, linkType: { type: "string" }, source: { type: "string" }, target: { type: "string" }, issue: { enum: ["link_unknown_type", "link_dangling"] } },
        },
      },
      lineageSteps: {
        type: "array",
        items: { type: "object", required: ["op", "subject", "issue"], properties: { op: { enum: ["unlink_lineage"] }, subject: { type: "string" }, issue: { enum: ["lineage_dangling_object"] } } },
      },
      manual: {
        type: "array",
        items: { type: "object", required: ["kind", "severity", "subject", "detail"], properties: { kind: { type: "string" }, severity: { enum: ["error", "warning"] }, subject: { type: "string" }, detail: { type: "string" } } },
      },
      audit: { type: "object" },
    },
  },
};

function toOpenApiPath(path: string): string {
  return path.replace(/:([A-Za-z]+)/g, "{$1}");
}

/** Build the OpenAPI 3.1 document from the route list and the zod schemas the routes parse with. */
export function buildOpenApi(schemas: Record<string, z.ZodType>): Record<string, unknown> {
  const components: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(schemas)) {
    const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
    delete json.$schema;
    components[name] = json;
  }
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of ROUTES) {
    const path = toOpenApiPath(route.path);
    const params = [...route.path.matchAll(/:([A-Za-z]+)/g)].map((match) => ({
      name: match[1],
      in: "path",
      required: true,
      schema: { type: "string" },
    }));
    if (route.query) {
      const query = components[route.query] as { properties?: Record<string, unknown> };
      for (const [name, schema] of Object.entries(query.properties ?? {})) params.push({ name, in: "query", required: false, schema: schema as { type: string } });
    }
    const status = String(route.status ?? 200);
    const roles = route.roles ? `Roles: ${route.roles.join(", ")}.` : route.open ? "No sign-in needed." : "Any signed-in role.";
    paths[path] ??= {};
    paths[path][route.method] = {
      tags: [route.tag],
      summary: route.summary,
      description: roles,
      operationId: `${route.method}${path.replace(/[{}]/g, "").replace(/[^A-Za-z0-9]+(.)?/g, (_, next: string | undefined) => (next ?? "").toUpperCase())}`,
      ...(route.open ? { security: [] } : {}),
      ...(params.length ? { parameters: params } : {}),
      ...(route.body
        ? { requestBody: { required: true, content: { "application/json": { schema: { $ref: `#/components/schemas/${route.body}` } } } } }
        : {}),
      responses: {
        [status]: { description: "OK", headers: { "X-Request-Id": { $ref: "#/components/headers/RequestId" } }, content: { "application/json": route.response ? { schema: { $ref: `#/components/schemas/${route.response}` } } : {} } },
        ...(route.open ? {} : { "401": { $ref: "#/components/responses/Error" }, "403": { $ref: "#/components/responses/Error" } }),
        ...(route.body || route.query ? { "422": { $ref: "#/components/responses/Error" } } : {}),
        ...Object.fromEntries((route.errors ?? []).map((code) => [String(code), { $ref: "#/components/responses/Error" }])),
        default: { $ref: "#/components/responses/Error" },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: `${PRODUCT} API`,
      version: "1",
      description:
        "Consent-first identity matching. A search runs only when purpose, legal basis and consent allow it; every attempt is audited; a match is never final until a person decides.",
    },
    servers: [{ url: "/" }],
    security: [{ bearer: [] }],
    tags: [...new Set(ROUTES.map((route) => route.tag))].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "A Cumulus ID session token." } },
      headers: { RequestId: { description: "The caller's well-formed X-Request-Id, or a new one.", schema: { type: "string" } } },
      responses: { Error: { description: "Refused or failed. The body says whether a match ran.", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } } },
      schemas: { Error: ERROR_SCHEMA, ...RESPONSE_SCHEMAS, ...components },
    },
  };
}
