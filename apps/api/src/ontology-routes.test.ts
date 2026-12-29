// © Infinitum Corporation®. All rights reserved.
// The ontology on the ei·det·ic API: sign-in, reads, governed actions (policy, dry run, audit), MCP-style tools, persistence.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "@eidetic/contracts";
import { createEideticOntology, JsonFileOntologyStore, verifyExport, type EideticOntology } from "@eidetic/ontology";
import { createMemoryRuntime, seedReferenceData } from "@eidetic/pipeline";
import { createApp, MAX_BODY_BYTES } from "./app.js";
import { toOntologyActor } from "./ontology-routes.js";

const clock = () => new Date("2026-12-20T00:00:00Z");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function seed(o: EideticOntology): EideticOntology {
  const e = o.engine;
  e.createObject("Source", { id: "s1", kind: "upload" });
  // actor-operator is the demo operator's id, so the owner rule (ABAC) applies to m1.
  e.createObject("Memory", { id: "m1", content: "likes tea", owner: "actor-operator", createdAt: "2026-12-01T00:00:00Z", lastAccessedAt: "2026-12-18T00:00:00Z", recallQueries: 10, recallHits: 8 });
  e.createObject("Memory", { id: "m2", content: "lives in Paris", owner: "someone-else", createdAt: "2026-12-01T00:00:00Z", lastAccessedAt: "2026-12-10T00:00:00Z", recallQueries: 10, recallHits: 2 });
  e.createObject("Tag", { id: "food", label: "Food" });
  e.link("derived_from", "Memory:m1", "Source:s1");
  e.link("tagged", "Memory:m1", "Tag:food");
  e.createObject("Document", { id: "doc1", title: "Notes" });
  e.createObject("Chunk", { id: "c1", ordinal: 0, text: "Ann met Anne" });
  e.createObject("Entity", { id: "ann", name: "Ann", kind: "person" });
  e.createObject("Entity", { id: "anne", name: "Anne", kind: "person" });
  e.link("has_chunk", "Document:doc1", "Chunk:c1");
  e.link("mentions", "Chunk:c1", "Entity:ann");
  e.link("mentions", "Chunk:c1", "Entity:anne");
  return o;
}

async function testApp(ontology: EideticOntology | null = seed(createEideticOntology({ clock }))) {
  const runtime = createMemoryRuntime();
  await seedReferenceData(runtime.repos, { demoMode: true });
  return createApp({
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
    ontology,
  });
}

type App = Awaited<ReturnType<typeof testApp>>;
const as = (who: "admin" | "operator" | "reviewer" | "auditor") => ({ authorization: `Bearer dev-${who}`, "content-type": "application/json" });
const post = (app: App, path: string, body: unknown, who: Parameters<typeof as>[0] = "operator") =>
  app.request(`/v1/ontology${path}`, { method: "POST", headers: as(who), body: JSON.stringify(body) });
const get = (app: App, path: string, who: Parameters<typeof as>[0] = "operator") => app.request(`/v1/ontology${path}`, { headers: as(who) });

describe("ontology API", () => {
  it("needs a signed-in actor", async () => {
    const app = await testApp();
    expect((await app.request("/v1/ontology/schema")).status).toBe(401);
    expect((await app.request("/v1/ontology/tools/call", { method: "POST", body: "{}" })).status).toBe(401);
  });

  it("answers 503 when no ontology is configured", async () => {
    const app = await testApp(null);
    const res = await get(app, "/schema");
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe("ONTOLOGY_UNAVAILABLE");
  });

  it("maps ei·det·ic roles onto ontology roles", () => {
    expect(toOntologyActor({ id: "a", displayName: "A", role: "admin" }).roles).toEqual(["admin"]);
    expect(toOntologyActor({ id: "o", displayName: "O", role: "operator" }).roles).toEqual(["curator"]);
    expect(toOntologyActor({ id: "r", displayName: "R", role: "reviewer" }).roles).toEqual(["reader"]);
  });

  it("serves the schema, objects, search and link traversal", async () => {
    const app = await testApp();
    const schema = await (await get(app, "/schema")).json();
    expect(schema.objectTypes.map((t: { name: string }) => t.name).sort()).toEqual(["Chunk", "Document", "Entity", "Memory", "Source", "Tag"]);

    const obj = await get(app, "/objects/Memory:m1");
    expect(obj.status).toBe(200);
    expect((await obj.json()).object.properties.content).toBe("likes tea");
    expect((await get(app, "/objects/Memory:nope")).status).toBe(404);
    expect((await get(app, "/objects/not-a-ref")).status).toBe(422);

    const found = await (await post(app, "/search", { type: "Memory", where: { content: { contains: "PARIS" } } })).json();
    expect(found.total).toBe(1);
    expect(found.items[0].id).toBe("m2");
    expect((await post(app, "/search", { type: "Nope" })).status).toBe(422);
    expect((await post(app, "/search", { type: "Memory", limit: 10_000 })).status).toBe(422);
    expect((await post(app, "/search", { type: "Memory", sneaky: true })).status).toBe(422);

    const n = await (await post(app, "/neighbours", { ref: "Chunk:c1", linkType: "mentions" })).json();
    expect(n.neighbours.map((x: { object: { id: string } }) => x.object.id).sort()).toEqual(["ann", "anne"]);

    const t = await (await post(app, "/traverse", { start: "Document:doc1", maxDepth: 2 })).json();
    expect(t.hits.map((h: { object: { id: string } }) => h.object.id).sort()).toEqual(["ann", "anne", "c1"]);
    expect((await post(app, "/traverse", { start: "Document:doc1", maxDepth: 99 })).status).toBe(422);

    const p = await (await post(app, "/paths", { from: "Document:doc1", to: "Entity:ann" })).json();
    expect(p.paths).toEqual([["Document:doc1", "Chunk:c1", "Entity:ann"]]);
  });

  it("masks restricted columns per actor and refuses queries on them", async () => {
    const app = await testApp();
    // Reviewers and auditors see memories without their text; operators (curators) and admins see it.
    const asReviewer = await (await get(app, "/objects/Memory:m2", "reviewer")).json();
    expect(asReviewer.object.properties.content).toBeUndefined();
    expect(asReviewer.object.masked).toEqual(["content"]);
    expect(asReviewer.object.properties.owner).toBe("someone-else");
    expect((await (await get(app, "/objects/Memory:m2", "admin")).json()).object.properties.content).toBe("lives in Paris");

    const listed = await (await post(app, "/search", { type: "Memory" }, "auditor")).json();
    expect(listed.total).toBe(2);
    expect(listed.items.every((i: { properties: Record<string, unknown> }) => !("content" in i.properties))).toBe(true);

    const probe = await post(app, "/search", { type: "Memory", where: { content: { contains: "paris" } } }, "reviewer");
    expect(probe.status).toBe(403);
    const refusal = await probe.json();
    expect(refusal.error.code).toBe("FORBIDDEN");
    expect(JSON.stringify(refusal)).not.toContain("Paris");
    expect((await post(app, "/metrics", { metric: "recall_hit_rate", groupBy: { property: "content" } }, "reviewer")).status).toBe(403);
    expect((await post(app, "/metrics", { metric: "recall_hit_rate" }, "reviewer")).status).toBe(200);

    const hits = await (await post(app, "/traverse", { start: "Document:doc1", maxDepth: 1 }, "reviewer")).json();
    expect(hits.hits[0].object.masked).toEqual(["text"]);

    // Agents get the same masking through the tool surface.
    const tool = await post(app, "/tools/call", { name: "ontology.neighbours", arguments: { ref: "Tag:food" } }, "reviewer");
    expect(tool.status).toBe(200);
    expect((await tool.json()).content.neighbours[0].object.properties.content).toBeUndefined();
    expect((await post(app, "/tools/call", { name: "ontology.search", arguments: { type: "Memory", orderBy: { property: "content" } } }, "reviewer")).status).toBe(403);
  });

  it("computes governed metrics and lineage impact", async () => {
    const app = await testApp();
    const overall = await (await post(app, "/metrics", { metric: "recall_hit_rate" })).json();
    expect(overall.rows[0].value).toBeCloseTo(10 / 20);
    const byTag = await (await post(app, "/metrics", { metric: "recall_hit_rate", groupBy: { linkType: "tagged" } })).json();
    expect(byTag.rows.find((r: { group: string | null }) => r.group === "Tag:food").value).toBeCloseTo(0.8);
    expect((await post(app, "/metrics", { metric: "made_up" })).status).toBe(422);

    const impact = await (await post(app, "/lineage/impact", { node: "Memory.forgotten" })).json();
    const nodes = impact.impact.map((e: { node: string }) => e.node);
    expect(nodes).toContain("metric:recall_hit_rate");
    expect(nodes).toContain("agent:recall");
    const prov = await (await post(app, "/lineage/provenance", { node: "agent:recall" })).json();
    expect(prov.provenance.map((e: { node: string }) => e.node)).toContain("Memory.content");
  });

  it("runs governed actions: dry run, commit, policy denial, preconditions, audit chain", async () => {
    const ontology = seed(createEideticOntology({ clock }));
    const app = await testApp(ontology);

    const dry = await post(app, "/actions/pin_memory", { params: { memoryId: "m2", pinned: true }, dryRun: true });
    expect(dry.status).toBe(200);
    expect((await dry.json()).status).toBe("dry_run");
    expect(ontology.engine.getObject("Memory:m2")!.properties.pinned).not.toBe(true);

    const done = await post(app, "/actions/pin_memory", { params: { memoryId: "m2", pinned: true } });
    expect(done.status).toBe(200);
    const committed = await done.json();
    expect(committed.status).toBe("committed");
    expect(committed.audit.actorId).toBe("actor-operator");
    expect(ontology.engine.getObject("Memory:m2")!.properties.pinned).toBe(true);

    // forget_memory is admin-or-owner. The operator owns m1 but not m2; a reviewer owns neither.
    const ownForget = await post(app, "/actions/forget_memory", { params: { memoryId: "m1", reason: "asked to" } });
    expect(ownForget.status).toBe(200);
    const notOwner = await post(app, "/actions/forget_memory", { params: { memoryId: "m2", reason: "x" } }, "reviewer");
    expect(notOwner.status).toBe(403);
    expect((await notOwner.json()).status).toBe("denied");
    // Pinned memories cannot be forgotten, even by an admin.
    expect((await post(app, "/actions/forget_memory", { params: { memoryId: "m2", reason: "x" } }, "admin")).status).toBe(409);
    expect((await post(app, "/actions/pin_memory", { params: { memoryId: "m2", pinned: "yes" } })).status).toBe(422);
    expect((await post(app, "/actions/no_such_action", { params: {} })).status).toBe(404);

    // Audit: readable by admins and auditors only; denials are recorded; the chain verifies.
    expect((await get(app, "/audit")).status).toBe(403);
    const audit = await (await get(app, "/audit", "auditor")).json();
    expect(audit.verification).toEqual({ ok: true });
    expect(audit.entries.map((e: { outcome: string; action: string }) => `${e.action}:${e.outcome}`)).toEqual([
      "pin_memory:committed",
      "forget_memory:committed",
      "forget_memory:denied",
    ]);
    expect(Object.isFrozen(ontology.engine.auditLog()[0])).toBe(true);
  });

  it("refuses unknown body fields and malformed input on every read and action route", async () => {
    const app = await testApp();
    const bodies: Array<[string, unknown]> = [
      ["/neighbours", { ref: "Chunk:c1", sneaky: 1 }],
      ["/traverse", { start: "Document:doc1", sneaky: 1 }],
      ["/paths", { from: "Document:doc1", to: "Entity:ann", sneaky: 1 }],
      ["/metrics", { metric: "recall_hit_rate", sneaky: 1 }],
      ["/lineage/impact", { node: "Memory", sneaky: 1 }],
      ["/lineage/provenance", { node: "Memory", sneaky: 1 }],
    ];
    for (const [path, body] of bodies) expect((await post(app, path, body)).status, path).toBe(422);
    expect((await post(app, "/neighbours", { ref: "bad-ref" })).status).toBe(422);
    expect((await post(app, "/actions/no_such_action", { params: {} })).status).toBe(404);
    expect((await post(app, "/actions/pin_memory", { params: { memoryId: "m1", pinned: true }, sneaky: 1 })).status).toBe(422);
  });

  it("exposes MCP-style tools for agents, reads and actions alike", async () => {
    const ontology = seed(createEideticOntology({ clock }));
    const app = await testApp(ontology);
    const { tools } = await (await get(app, "/tools")).json();
    const names = tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(expect.arrayContaining(["ontology.search", "ontology.metric", "ontology.impact", "ontology.action.merge_entities"]));
    for (const t of tools) expect(t.inputSchema.type).toBe("object");

    const read = await (await post(app, "/tools/call", { name: "ontology.search", arguments: { type: "Entity" } })).json();
    expect(read.isError).toBe(false);
    expect(read.content.total).toBe(2);

    const plan = await post(app, "/tools/call", { name: "ontology.action.merge_entities", arguments: { entityId: "anne", intoEntityId: "ann", dryRun: true } });
    expect(plan.status).toBe(200);
    expect((await plan.json()).content.status).toBe("dry_run");
    expect(ontology.engine.getObject("Entity:anne")!.properties.mergedInto).toBeUndefined();

    const denied = await post(app, "/tools/call", { name: "ontology.action.merge_entities", arguments: { entityId: "anne", intoEntityId: "ann" } }, "reviewer");
    expect(denied.status).toBe(403);
    expect((await denied.json()).isError).toBe(true);

    const merged = await post(app, "/tools/call", { name: "ontology.action.merge_entities", arguments: { entityId: "anne", intoEntityId: "ann" } });
    expect(merged.status).toBe(200);
    expect(ontology.engine.getObject("Entity:anne")!.properties.mergedInto).toBe("ann");

    expect((await post(app, "/tools/call", { name: "ontology.drop_tables", arguments: {} })).status).toBe(404);
    expect((await post(app, "/tools/call", { name: "ontology.search", arguments: { type: "Entity", limit: -1 } })).status).toBe(422);
    expect((await post(app, "/tools/call", { name: "ontology.action.pin_memory", arguments: { memoryId: "m1", pinned: true, dryRun: "yes" } })).status).toBe(422);
  });

  it("ingests pipeline batches with lineage over HTTP and as an agent tool, governed by role", async () => {
    const ontology = seed(createEideticOntology({ clock }));
    const app = await testApp(ontology);
    const batch = {
      source: { id: "s2", kind: "connector", uri: "drive://q4.md" },
      document: { id: "doc2", title: "Q4", chunks: [{ id: "c9", ordinal: 0, text: "Ann owns the Q4 plan", entities: [{ id: "ann", name: "Ann" }, { id: "q4", name: "Q4 plan", kind: "project" }] }] },
      memories: [{ id: "m9", content: "Ann owns the Q4 plan", owner: "actor-operator", chunkIds: ["c9"], tags: [{ id: "work", label: "Work" }] }],
    };

    const plan = await post(app, "/ingest", { ...batch, dryRun: true });
    expect(plan.status).toBe(200);
    expect((await plan.json()).status).toBe("dry_run");
    expect(ontology.engine.getObject("Memory:m9")).toBeUndefined();

    const denied = await post(app, "/ingest", batch, "reviewer");
    expect(denied.status).toBe(403);
    expect((await denied.json()).status).toBe("denied");

    const done = await post(app, "/ingest", batch);
    expect(done.status).toBe(200);
    const body = await done.json();
    expect(body.status).toBe("committed");
    expect(body.audit).toMatchObject({ action: "ingest", target: "Source:s2", actorId: "actor-operator" });
    // Ann already existed: the new chunk mentions her rather than creating a second Ann.
    expect(ontology.engine.neighbours("Entity:ann", { linkType: "mentions", direction: "in" }).map((n) => n.object.id).sort()).toEqual(["c1", "c9"]);

    const prov = await (await post(app, "/lineage/provenance", { node: "Memory:m9" })).json();
    expect(JSON.stringify(prov)).toContain("Chunk:c9");
    const impact = await (await post(app, "/lineage/impact", { node: "Source:s2" })).json();
    expect(JSON.stringify(impact)).toContain("Entity:q4");

    const { tools } = await (await get(app, "/tools")).json();
    expect(tools.map((t: { name: string }) => t.name)).toContain("ontology.ingest");
    const again = await post(app, "/tools/call", { name: "ontology.ingest", arguments: batch });
    expect(again.status).toBe(200);
    const call = await again.json();
    expect(call.isError).toBe(false);
    expect(call.content.changes).toEqual([]);

    expect((await post(app, "/ingest", { source: { id: "bad id", kind: "x" } })).status).toBe(422);
    expect((await post(app, "/ingest", { source: { id: "s3", kind: "x" }, extra: 1 })).status).toBe(422);
    const broken = await post(app, "/ingest", { source: { id: "s3", kind: "x" }, memories: [{ id: "m10", content: "x", owner: "o", chunkIds: ["missing"] }] });
    expect(broken.status).toBe(422);
    expect(ontology.engine.getObject("Source:s3")).toBeUndefined();

    const audit = await (await get(app, "/audit", "auditor")).json();
    expect(audit.verification).toEqual({ ok: true });
    expect(JSON.stringify(audit.entries)).not.toContain("Q4 plan");
  });

  it("runs a read-only integrity check for admins and auditors, over HTTP and as an agent tool", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eidetic-ontology-integrity-"));
    dirs.push(dir);
    const file = join(dir, "ontology.json");
    seed(createEideticOntology({ clock, store: new JsonFileOntologyStore(file) })).engine.persist();
    const app = await testApp(createEideticOntology({ clock, store: new JsonFileOntologyStore(file) }));

    const clean = await get(app, "/integrity", "admin");
    expect(clean.status).toBe(200);
    expect(await clean.json()).toMatchObject({ ok: true, issues: [], counts: { errors: 0 } });
    for (const who of ["operator", "reviewer"] as const) {
      const refused = await get(app, "/integrity", who);
      expect(refused.status).toBe(403);
      expect(JSON.stringify(await refused.json())).toContain("Only admins and auditors can run the ontology integrity check.");
      expect((await post(app, "/tools/call", { name: "ontology.integrity", arguments: {} }, who)).status).toBe(403);
    }
    expect((await post(app, "/tools/call", { name: "ontology.integrity", arguments: { fix: true } }, "auditor")).status).toBe(422);
    const { tools } = await (await get(app, "/tools")).json();
    expect(tools.map((t: { name: string }) => t.name)).toContain("ontology.integrity");

    // A hand-edited snapshot: a memory loses its required owner and a link points at a missing chunk.
    const snap = JSON.parse(readFileSync(file, "utf8"));
    const memory = snap.objects.find((o: { type: string }) => o.type === "Memory");
    delete memory.properties.owner;
    snap.links.push({ id: "has_chunk|Document:gone|Chunk:gone", linkType: "has_chunk", source: "Document:gone", target: "Chunk:gone", createdAt: "2026-12-20T00:00:00.000Z" });
    writeFileSync(file, JSON.stringify(snap));
    const drifted = await testApp(createEideticOntology({ clock, store: new JsonFileOntologyStore(file) }));
    const call = await (await post(drifted, "/tools/call", { name: "ontology.integrity", arguments: {} }, "auditor")).json();
    expect(call.isError).toBe(false);
    expect(call.content.ok).toBe(false);
    const kinds = call.content.issues.map((i: { kind: string; subject: string }) => `${i.kind} ${i.subject}`);
    expect(kinds).toContain(`object_schema Memory:${memory.id}`);
    expect(kinds.filter((k: string) => k.startsWith("link_dangling"))).toHaveLength(2);
  });

  it("repairs dangling links for admins only, with a dry run, an audit entry and a persisted result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eidetic-ontology-repair-"));
    dirs.push(dir);
    const file = join(dir, "ontology.json");
    seed(createEideticOntology({ clock, store: new JsonFileOntologyStore(file) })).engine.persist();
    const snap = JSON.parse(readFileSync(file, "utf8"));
    snap.links.push({ id: "has_chunk|Document:gone|Chunk:gone", linkType: "has_chunk", source: "Document:gone", target: "Chunk:gone", createdAt: "2026-12-20T00:00:00.000Z" });
    writeFileSync(file, JSON.stringify(snap));
    const app = await testApp(createEideticOntology({ clock, store: new JsonFileOntologyStore(file) }));

    const { tools } = await (await get(app, "/tools")).json();
    expect(tools.map((t: { name: string }) => t.name)).toContain("ontology.repair");

    // Non-admins are refused and the refusal is audited; nothing changes.
    for (const who of ["operator", "reviewer", "auditor"] as const) {
      const refused = await post(app, "/repair", {}, who);
      expect(refused.status).toBe(403);
      const body = await refused.json();
      expect(body.status).toBe("denied");
      expect(body.steps).toEqual([]);
    }
    expect((await get(app, "/integrity", "admin")).status).toBe(200);
    expect((await (await get(app, "/integrity", "admin")).json()).ok).toBe(false);

    // A dry run returns the plan and leaves the dangling link in place.
    const dry = await post(app, "/repair", { dryRun: true }, "admin");
    expect(dry.status).toBe(200);
    const plan = await dry.json();
    expect(plan.status).toBe("dry_run");
    expect(plan.steps.map((s: { linkId: string }) => s.linkId)).toEqual(["has_chunk|Document:gone|Chunk:gone"]);
    expect(plan.audit).toBeUndefined();
    expect((await (await get(app, "/integrity", "admin")).json()).ok).toBe(false);

    // Strict body: unknown fields are refused with 422.
    expect((await post(app, "/repair", { fix: true }, "admin")).status).toBe(422);
    // A string dryRun is a schema error, never a commit: the dangling link is still reported.
    expect((await post(app, "/repair", { dryRun: "true" }, "admin")).status).toBe(422);
    expect((await (await get(app, "/integrity", "admin")).json()).ok).toBe(false);

    // An agent calls the repair tool: the same guarded operation.
    const call = await post(app, "/tools/call", { name: "ontology.repair", arguments: { dryRun: false } }, "admin");
    expect(call.status).toBe(200);
    const result = await call.json();
    expect(result.isError).toBe(false);
    expect(result.content.status).toBe("committed");
    expect(result.content.audit).toMatchObject({ action: "repair_ontology", outcome: "committed" });
    expect((await post(app, "/tools/call", { name: "ontology.repair", arguments: {} }, "operator")).status).toBe(403);

    // The repair is persisted: a fresh app loads the cleaned snapshot with an intact audit chain.
    const reloaded = createEideticOntology({ clock, store: new JsonFileOntologyStore(file) });
    expect(reloaded.engine.snapshot().links.some((l) => l.id === "has_chunk|Document:gone|Chunk:gone")).toBe(false);
    const app2 = await testApp(reloaded);
    expect((await (await get(app2, "/integrity", "admin")).json()).ok).toBe(true);
    const audit = await (await get(app2, "/audit", "admin")).json();
    expect(audit.verification).toEqual({ ok: true });
    expect(audit.entries.filter((e: { action: string }) => e.action === "repair_ontology").map((e: { outcome: string }) => e.outcome)).toEqual(["denied", "denied", "denied", "committed", "denied"]);
  });

  it("exports a verifiable bundle for admins only, over HTTP and as an agent tool", async () => {
    const app = await testApp(seed(createEideticOntology({ clock })));
    const { tools } = await (await get(app, "/tools")).json();
    expect(tools.map((t: { name: string }) => t.name)).toContain("ontology.export");
    for (const who of ["operator", "reviewer", "auditor"] as const) {
      const refused = await get(app, "/export", who);
      expect(refused.status).toBe(403);
      const body = await refused.json();
      expect(body.status).toBe("denied");
      expect(body.bundle).toBeUndefined();
      expect((await post(app, "/tools/call", { name: "ontology.export", arguments: {} }, who)).status).toBe(403);
    }
    const ok = await get(app, "/export", "admin");
    expect(ok.status).toBe(200);
    const { bundle } = await ok.json();
    expect(bundle.manifest.counts.objects).toBe(bundle.snapshot.objects.length);
    expect(verifyExport(bundle)).toEqual({ ok: true, errors: [] });
    const call = await (await post(app, "/tools/call", { name: "ontology.export", arguments: {} }, "admin")).json();
    expect(call.isError).toBe(false);
    expect(call.content.bundle.manifest.digest).toBe(bundle.manifest.digest);
    expect((await post(app, "/tools/call", { name: "ontology.export", arguments: { all: true } }, "admin")).status).toBe(422);
  });

  it("restores a verified export bundle for admins only, over HTTP and as an agent tool", async () => {
    const source = await testApp(seed(createEideticOntology({ clock })));
    const { bundle } = await (await get(source, "/export", "admin")).json();
    const dir = mkdtempSync(join(tmpdir(), "eidetic-ontology-restore-"));
    dirs.push(dir);
    const file = join(dir, "ontology.json");
    const app = await testApp(createEideticOntology({ clock, store: new JsonFileOntologyStore(file) }));
    const { tools } = await (await get(app, "/tools")).json();
    expect(tools.map((t: { name: string }) => t.name)).toContain("ontology.restore");

    for (const who of ["operator", "reviewer", "auditor"] as const) {
      const refused = await post(app, "/restore", { bundle }, who);
      expect(refused.status).toBe(403);
      expect((await refused.json()).status).toBe("denied");
    }
    expect((await post(app, "/restore", {}, "admin")).status).toBe(422);
    expect((await post(app, "/restore", { bundle, extra: 1 }, "admin")).status).toBe(422);

    const tampered = structuredClone(bundle);
    tampered.snapshot.objects[0].properties.tampered = true;
    const bad = await post(app, "/restore", { bundle: tampered }, "admin");
    expect(bad.status).toBe(422);
    expect((await bad.json()).status).toBe("invalid");

    const dry = await post(app, "/restore", { bundle, dryRun: true }, "admin");
    expect(dry.status).toBe(200);
    expect((await dry.json()).status).toBe("dry_run");

    const call = await post(app, "/tools/call", { name: "ontology.restore", arguments: { bundle } }, "admin");
    expect(call.status).toBe(200);
    const result = await call.json();
    expect(result.content.status).toBe("committed");
    expect(result.content.audit).toMatchObject({ action: "restore_ontology", outcome: "committed" });

    // A second restore of the same bundle now conflicts with the restore entry in the trail.
    expect((await post(app, "/restore", { bundle }, "admin")).status).toBe(422);

    // Persisted: a fresh load has the objects and an intact audit chain.
    const reloaded = createEideticOntology({ clock, store: new JsonFileOntologyStore(file) });
    expect(reloaded.engine.snapshot().objects).toEqual(bundle.snapshot.objects);
    const app2 = await testApp(reloaded);
    expect((await (await get(app2, "/audit", "admin")).json()).verification).toEqual({ ok: true });
  });

  it("refuses an oversized restore body with 413 before reading it, and leaves the ontology and audit trail unchanged", async () => {
    const o = seed(createEideticOntology({ clock }));
    const app = await testApp(o);
    const before = JSON.stringify(o.engine.snapshot());
    const auditBefore = (await (await get(app, "/audit", "admin")).json()).entries.length;
    const res = await app.request("/v1/ontology/restore", {
      method: "POST",
      headers: as("admin"),
      body: JSON.stringify({ bundle: { pad: "x".repeat(MAX_BODY_BYTES + 1) } }),
    });
    expect(res.status).toBe(413);
    expect((await res.json()).error).toMatchObject({ code: "VALIDATION", matchRan: false });
    expect(JSON.stringify(o.engine.snapshot())).toBe(before);
    expect((await (await get(app, "/audit", "admin")).json()).entries.length).toBe(auditBefore);
  });

  it("persists actions through the JSON store and reloads them with a verified audit chain", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eidetic-ontology-api-"));
    dirs.push(dir);
    const file = join(dir, "ontology.json");
    const first = seed(createEideticOntology({ clock, store: new JsonFileOntologyStore(file) }));
    const app = await testApp(first);
    expect((await post(app, "/actions/pin_memory", { params: { memoryId: "m1", pinned: true } })).status).toBe(200);

    const reloaded = createEideticOntology({ clock, store: new JsonFileOntologyStore(file) });
    const app2 = await testApp(reloaded);
    const obj = await (await get(app2, "/objects/Memory:m1")).json();
    expect(obj.object.properties.pinned).toBe(true);
    const audit = await (await get(app2, "/audit", "admin")).json();
    expect(audit.entries).toHaveLength(1);
    expect(audit.verification).toEqual({ ok: true });
  });
});
