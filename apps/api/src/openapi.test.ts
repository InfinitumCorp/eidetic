// © Infinitum Corporation®. All rights reserved.

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "@eidetic/contracts";
import { createMemoryRuntime, seedReferenceData } from "@eidetic/pipeline";
import { createEideticOntology } from "@eidetic/ontology";
import { createApp, REQUEST_SCHEMAS } from "./app.js";
import { buildOpenApi, ROUTES } from "./openapi.js";

async function testApp() {
  const runtime = createMemoryRuntime();
  await seedReferenceData(runtime.repos, { demoMode: true });
  return createApp({
    ontology: createEideticOntology(),
    service: runtime.service,
    repos: runtime.repos,
    authenticate: async (header) => {
      if (!header?.startsWith("Bearer ")) return null;
      return runtime.repos.actors.findByTokenHash(sha256Hex(header.slice("Bearer ".length).trim()));
    },
    demoMode: true,
    matcherMode: "mock",
    milEnabled: false,
    dbPing: async () => true,
    adapters: { policy: "local" },
  });
}

describe("OpenAPI document", () => {
  it("documents every route the API registers, and nothing it does not", async () => {
    const app = await testApp();
    const served = new Set(
      app.routes
        .filter((route) => route.method !== "ALL" && !route.path.endsWith("/*"))
        .map((route) => `${route.method} ${route.path}`),
    );
    const documented = new Set(ROUTES.map((route) => `${route.method.toUpperCase()} ${route.path}`));
    expect([...served].filter((route) => !documented.has(route))).toEqual([]);
    expect([...documented].filter((route) => !served.has(route))).toEqual([]);
  });

  it("lists the roles each GET route really lets in", async () => {
    const app = await testApp();
    for (const route of ROUTES.filter((item) => item.method === "get" && !item.open)) {
      const path = route.path.replace(/:[A-Za-z]+/g, "missing");
      for (const role of ["admin", "operator", "reviewer", "auditor"] as const) {
        const status = (await app.request(path, { headers: { authorization: `Bearer dev-${role}` } })).status;
        const listed = !route.roles || route.roles.includes(role);
        expect(status === 403, `${path} as ${role} answered ${status}`).toBe(!listed);
      }
    }
  });

  it("points every request body at a schema the routes parse with", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as { components: { schemas: Record<string, { type?: string; properties?: object }> } };
    for (const route of ROUTES) {
      for (const key of [route.body, route.query].filter(Boolean) as string[]) {
        expect(doc.components.schemas[key]?.type).toBe("object");
      }
    }
    // Defaults make a field optional for the caller.
    expect((doc.components.schemas.SearchRequest as { required?: string[] }).required).not.toContain("edition");
  });

  it("is served to signed-in callers", async () => {
    const app = await testApp();
    expect((await app.request("/v1/openapi.json")).status).toBe(401);
    const res = await app.request("/v1/openapi.json", { headers: { authorization: "Bearer dev-auditor" } });
    expect(res.status).toBe(200);
    const doc = (await res.json()) as { openapi: string; paths: Record<string, unknown> };
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.paths["/v1/subjects/{cid}/withdraw"]).toBeDefined();
  });

  it("matches the committed docs/openapi.json (run pnpm openapi after changing a route)", () => {
    const committed = readFileSync(path.resolve(process.cwd(), "docs/openapi.json"), "utf8").replace(/\r\n/g, "\n");
    expect(committed).toBe(`${JSON.stringify(buildOpenApi(REQUEST_SCHEMAS), null, 2)}\n`);
  });
  it("gives every ontology POST route a request body schema from the schema the route parses with", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as { paths: Record<string, Record<string, { requestBody?: { content: Record<string, { schema: { $ref: string } }> } }>>; components: { schemas: Record<string, { type?: string; properties?: Record<string, unknown> }> } };
    const posts = ROUTES.filter((r) => r.method === "post" && r.path.startsWith("/v1/ontology/"));
    expect(posts.length).toBeGreaterThan(0);
    for (const r of posts) {
      const express = r.path.replace(/:(\w+)/g, "{$1}");
      const ref = doc.paths[express]?.post?.requestBody?.content["application/json"]?.schema.$ref;
      expect(ref, r.path).toMatch(/^#\/components\/schemas\/Ontology\w+Request$/);
      expect(doc.components.schemas[ref!.split("/").pop()!], r.path).toBeDefined();
    }
    expect(Object.keys(doc.components.schemas.OntologySearchRequest.properties ?? {})).toContain("type");
  });
  it("documents 404 and 409 on the ontology routes that really return them", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as unknown as { paths: Record<string, Record<string, { responses: Record<string, unknown> }>> };
    expect(doc.paths["/v1/ontology/objects/{ref}"]!.get!.responses["404"]).toBeDefined();
    expect(doc.paths["/v1/ontology/actions/{name}"]!.post!.responses["409"]).toBeDefined();
    expect(doc.paths["/v1/ontology/tools/call"]!.post!.responses["404"]).toBeDefined();
    expect(doc.paths["/v1/ontology/search"]!.post!.responses["404"]).toBeUndefined();
  });
  it("documents 401 on every ontology route and 403/422 on the admin restore and repair routes", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as unknown as { paths: Record<string, Record<string, { responses: Record<string, unknown> }>> };
    for (const r of ROUTES.filter((x) => x.path.startsWith("/v1/ontology/"))) {
      const express = r.path.replace(/:(\w+)/g, "{$1}");
      expect(doc.paths[express]![r.method]!.responses["401"], r.path).toBeDefined();
    }
    for (const p of ["/v1/ontology/restore", "/v1/ontology/repair"]) {
      expect(doc.paths[p]!.post!.responses["403"], p).toBeDefined();
    }
    expect(doc.paths["/v1/ontology/restore"]!.post!.responses["422"]).toBeDefined();
  });
  it("describes the ontology integrity response body", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as unknown as { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema?: { $ref: string } }> }> }>>; components: { schemas: Record<string, { required?: string[] }> } };
    const ref = doc.paths["/v1/ontology/integrity"]!.get!.responses["200"]!.content!["application/json"]!.schema!.$ref;
    expect(ref).toBe("#/components/schemas/OntologyIntegrityReport");
    expect(doc.components.schemas.OntologyIntegrityReport!.required).toEqual(["ok", "checkedAt", "counts", "issues"]);
  });
  it("describes the ontology repair response body", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as unknown as { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema?: { $ref: string } }> }> }>>; components: { schemas: Record<string, { required?: string[]; properties?: Record<string, { enum?: string[] }> }> } };
    const ref = doc.paths["/v1/ontology/repair"]!.post!.responses["200"]!.content!["application/json"]!.schema!.$ref;
    expect(ref).toBe("#/components/schemas/OntologyRepairResult");
    const schema = doc.components.schemas.OntologyRepairResult!;
    expect(schema.required).toContain("status");
    expect(schema.properties!.status!.enum).toEqual(["committed", "dry_run", "denied"]);
  });
  it("describes the ontology export response body", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as unknown as { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema?: { $ref: string } }> }> }>>; components: { schemas: Record<string, { required?: string[]; properties?: Record<string, { enum?: string[] }> }> } };
    const ref = doc.paths["/v1/ontology/export"]!.get!.responses["200"]!.content!["application/json"]!.schema!.$ref;
    expect(ref).toBe("#/components/schemas/OntologyExportResult");
    expect(doc.components.schemas.OntologyExportResult!.properties!.status!.enum).toEqual(["exported", "denied"]);
  });
  it("describes the ontology audit trail response body", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as unknown as { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema?: { $ref: string } }> }> }>>; components: { schemas: Record<string, { required?: string[]; properties?: Record<string, unknown> }> } };
    const ref = doc.paths["/v1/ontology/audit"]!.get!.responses["200"]!.content!["application/json"]!.schema!.$ref;
    expect(ref).toBe("#/components/schemas/OntologyAuditTrail");
    expect(doc.components.schemas.OntologyAuditTrail!.required).toEqual(["entries", "verification"]);
  });
  it("describes the ontology restore response body", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as unknown as { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema?: { $ref: string } }> }> }>>; components: { schemas: Record<string, { required?: string[]; properties?: Record<string, { enum?: string[] }> }> } };
    const ref = doc.paths["/v1/ontology/restore"]!.post!.responses["200"]!.content!["application/json"]!.schema!.$ref;
    expect(ref).toBe("#/components/schemas/OntologyRestoreResult");
    expect(doc.components.schemas.OntologyRestoreResult!.properties!.status!.enum).toEqual(["committed", "dry_run", "denied", "invalid"]);
  });
  it("describes the ontology actions list response body", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as unknown as { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema?: { $ref: string } }> }> }>>; components: { schemas: Record<string, { required?: string[] }> } };
    const ref = doc.paths["/v1/ontology/actions"]!.get!.responses["200"]!.content!["application/json"]!.schema!.$ref;
    expect(ref).toBe("#/components/schemas/OntologyActionList");
    expect(doc.components.schemas.OntologyActionList!.required).toEqual(["actions"]);
  });

  it("describes the ontology schema response body", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as unknown as { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema?: { $ref: string } }> }> }>>; components: { schemas: Record<string, { required?: string[] }> } };
    const ref = doc.paths["/v1/ontology/schema"]!.get!.responses["200"]!.content!["application/json"]!.schema!.$ref;
    expect(ref).toBe("#/components/schemas/OntologySchema");
    expect(doc.components.schemas.OntologySchema!.required).toEqual(["objectTypes", "linkTypes", "metrics"]);
  });

  it("describes the ontology search response body", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as unknown as { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema?: { $ref: string } }> }> }>>; components: { schemas: Record<string, { required?: string[] }> } };
    const ref = doc.paths["/v1/ontology/search"]!.post!.responses["200"]!.content!["application/json"]!.schema!.$ref;
    expect(ref).toBe("#/components/schemas/OntologySearchResult");
    expect(doc.components.schemas.OntologySearchResult!.required).toEqual(["total", "items"]);
  });

  it("describes the ontology neighbours response body", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as unknown as { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema?: { $ref: string } }> }> }>>; components: { schemas: Record<string, { required?: string[] }> } };
    const ref = doc.paths["/v1/ontology/neighbours"]!.post!.responses["200"]!.content!["application/json"]!.schema!.$ref;
    expect(ref).toBe("#/components/schemas/OntologyNeighbours");
    expect(doc.components.schemas.OntologyNeighbours!.required).toEqual(["neighbours"]);
  });

  it("describes the ontology traverse and paths response bodies", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as unknown as { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema?: { $ref: string } }> }> }>>; components: { schemas: Record<string, { required?: string[] }> } };
    expect(doc.paths["/v1/ontology/traverse"]!.post!.responses["200"]!.content!["application/json"]!.schema!.$ref).toBe("#/components/schemas/OntologyTraverse");
    expect(doc.paths["/v1/ontology/paths"]!.post!.responses["200"]!.content!["application/json"]!.schema!.$ref).toBe("#/components/schemas/OntologyPaths");
    expect(doc.components.schemas.OntologyTraverse!.required).toEqual(["hits"]);
    expect(doc.components.schemas.OntologyPaths!.required).toEqual(["paths"]);
  });

  it("describes the ontology metrics response body", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as unknown as { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema?: { $ref: string } }> }> }>>; components: { schemas: Record<string, { required?: string[] }> } };
    expect(doc.paths["/v1/ontology/metrics"]!.post!.responses["200"]!.content!["application/json"]!.schema!.$ref).toBe("#/components/schemas/OntologyMetricResult");
    expect(doc.components.schemas.OntologyMetricResult!.required).toEqual(["metric", "rows"]);
  });
  it("describes the ontology lineage impact and provenance response bodies", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as unknown as { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema?: { $ref: string } }> }> }>>; components: { schemas: Record<string, { required?: string[] }> } };
    expect(doc.paths["/v1/ontology/lineage/impact"]!.post!.responses["200"]!.content!["application/json"]!.schema!.$ref).toBe("#/components/schemas/OntologyImpact");
    expect(doc.paths["/v1/ontology/lineage/provenance"]!.post!.responses["200"]!.content!["application/json"]!.schema!.$ref).toBe("#/components/schemas/OntologyProvenance");
    expect(doc.components.schemas.OntologyImpact!.required).toEqual(["impact"]);
    expect(doc.components.schemas.OntologyProvenance!.required).toEqual(["provenance"]);
  });
  it("describes the ontology ingest response body", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as unknown as { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema?: { $ref: string } }> }> }>>; components: { schemas: Record<string, { required?: string[] }> } };
    expect(doc.paths["/v1/ontology/ingest"]!.post!.responses["200"]!.content!["application/json"]!.schema!.$ref).toBe("#/components/schemas/OntologyIngestResult");
    expect(doc.components.schemas.OntologyIngestResult!.required).toEqual(["status", "errors", "changes", "lineage", "skipped", "counts"]);
  });
  it("describes the ontology object, tool list and tool call responses", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as unknown as { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema?: { $ref: string } }> }> }>>; components: { schemas: Record<string, { required?: string[] }> } };
    const ref = (path: string, m: string) => doc.paths[path]![m]!.responses["200"]!.content!["application/json"]!.schema!.$ref;
    expect(ref("/v1/ontology/objects/{ref}", "get")).toBe("#/components/schemas/OntologyObjectResult");
    expect(ref("/v1/ontology/tools", "get")).toBe("#/components/schemas/OntologyToolList");
    expect(ref("/v1/ontology/tools/call", "post")).toBe("#/components/schemas/OntologyToolCallResult");
    expect(doc.components.schemas.OntologyToolCallResult!.required).toEqual(["tool", "isError", "content"]);
  });
  it("describes the ontology action run response", () => {
    const doc = buildOpenApi(REQUEST_SCHEMAS) as unknown as { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema?: { $ref: string } }> }> }>>; components: { schemas: Record<string, { required?: string[] }> } };
    expect(doc.paths["/v1/ontology/actions/{name}"]!.post!.responses["200"]!.content!["application/json"]!.schema!.$ref).toBe("#/components/schemas/OntologyActionResult");
    expect(doc.components.schemas.OntologyActionResult!.required).toEqual(["action", "status", "errors", "changes"]);
  });
});
