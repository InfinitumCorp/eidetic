import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEideticOntology, JsonFileOntologyStore, type Actor, type EideticOntology } from "./index.js";

const clock = () => new Date("2026-12-20T00:00:00Z");
const admin: Actor = { id: "root", roles: ["admin"] };
const curator: Actor = { id: "cur", roles: ["curator"] };
const alice: Actor = { id: "alice", roles: ["user"] };
const mallory: Actor = { id: "mallory", roles: ["user"] };

function seeded(options: Parameters<typeof createEideticOntology>[0] = {}): EideticOntology {
  const o = createEideticOntology({ clock, ...options });
  const e = o.engine;
  e.createObject("Source", { id: "s1", kind: "upload" });
  e.createObject("Memory", { id: "m1", content: "likes tea", owner: "alice", createdAt: "2026-12-01T00:00:00Z", lastAccessedAt: "2026-12-18T00:00:00Z", recallQueries: 10, recallHits: 8 });
  e.createObject("Memory", { id: "m2", content: "lives in Paris", owner: "alice", createdAt: "2026-12-01T00:00:00Z", lastAccessedAt: "2026-12-10T00:00:00Z", recallQueries: 10, recallHits: 2 });
  e.createObject("Memory", { id: "m3", content: "old", owner: "bob", createdAt: "2026-11-01T00:00:00Z", lastAccessedAt: "2026-11-20T00:00:00Z", recallQueries: 0, recallHits: 0, pinned: true });
  e.createObject("Tag", { id: "food", label: "Food" });
  e.createObject("Tag", { id: "place", label: "Place" });
  e.link("derived_from", "Memory:m1", "Source:s1");
  e.link("tagged", "Memory:m1", "Tag:food");
  e.link("tagged", "Memory:m2", "Tag:place");
  e.createObject("Document", { id: "doc1", title: "Notes" });
  e.createObject("Chunk", { id: "c1", ordinal: 0, text: "Ann met Anne" });
  e.createObject("Chunk", { id: "c2", ordinal: 1, text: "Anne again" });
  e.createObject("Entity", { id: "ann", name: "Ann", kind: "person" });
  e.createObject("Entity", { id: "anne", name: "Anne", kind: "person" });
  e.link("has_chunk", "Document:doc1", "Chunk:c1");
  e.link("has_chunk", "Document:doc1", "Chunk:c2");
  e.link("mentions", "Chunk:c1", "Entity:ann");
  e.link("mentions", "Chunk:c1", "Entity:anne");
  e.link("mentions", "Chunk:c2", "Entity:anne");
  return o;
}

describe("Eidetic ontology seed", () => {
  it("registers the product's object, link, metric and action types", () => {
    const { registry, actions } = createEideticOntology({ clock });
    expect(registry.listObjectTypes().map((t) => t.name).sort()).toEqual(["Chunk", "Document", "Entity", "Memory", "Source", "Tag"]);
    expect(registry.listLinkTypes().map((l) => `${l.sourceType}-${l.name}-${l.targetType}`).sort()).toEqual([
      "Chunk-mentions-Entity",
      "Document-has_chunk-Chunk",
      "Memory-derived_from-Source",
      "Memory-tagged-Tag",
    ]);
    expect(registry.listMetrics().map((m) => m.name).sort()).toEqual(["memory_freshness", "recall_hit_rate"]);
    expect(actions.list().map((a) => a.name).sort()).toEqual(["forget_memory", "merge_entities", "pin_memory"]);
  });

  it("computes recall hit rate and freshness, overall and per tag", () => {
    const { engine } = seeded();
    expect(engine.metricValue("recall_hit_rate")).toBeCloseTo(10 / 20);
    expect(engine.metricValue("memory_freshness")).toBeCloseTo((2 + 10 + 30) / 3);
    const byTag = engine.aggregate("recall_hit_rate", { groupBy: { linkType: "tagged" } });
    expect(byTag).toEqual([
      { group: "Tag:food", count: 1, value: 0.8 },
      { group: "Tag:place", count: 1, value: 0.2 },
      { group: null, count: 1, value: null },
    ]);
  });

  it("answers impact analysis over the seeded schema lineage", () => {
    const { engine } = seeded();
    const impacted = engine.lineage.impact("Chunk.text").map((i) => i.node);
    expect(impacted).toEqual(expect.arrayContaining(["Entity.name", "Memory.content", "agent:recall"]));
    expect(engine.lineage.impact("Memory.recallHits").map((i) => i.node)).toEqual(["metric:recall_hit_rate", "agent:recall"]);
  });

  it("publishes MCP-style tool descriptors for the actions", () => {
    const { actions } = createEideticOntology({ clock });
    const forget = actions.describe().find((d) => d.name === "ontology.action.forget_memory")!;
    expect(forget.inputSchema).toMatchObject({ type: "object", required: ["memoryId", "reason"], additionalProperties: false });
    expect(forget.inputSchema.properties.memoryId).toEqual({ type: "string" });
  });
});

describe("governed actions", () => {
  it("validates parameters before anything else", () => {
    const { actions } = seeded();
    expect(actions.run("pin_memory", { actor: admin, params: { memoryId: "m1" } })).toMatchObject({ status: "invalid", errors: ["missing required parameter 'pinned'"] });
    expect(actions.run("pin_memory", { actor: admin, params: { memoryId: "m1", pinned: "yes" } }).errors).toEqual(["parameter 'pinned' must be boolean"]);
    expect(actions.run("pin_memory", { actor: admin, params: { memoryId: "m1", pinned: true, extra: 1 } }).errors).toEqual(["unknown parameter 'extra'"]);
    expect(actions.run("pin_memory", { actor: admin, params: { memoryId: "zz", pinned: true } }).errors).toEqual(["'Memory:zz' does not exist"]);
    expect(actions.run("nope", { actor: admin, params: {} }).status).toBe("invalid");
  });

  it("treats inherited object keys as unknown properties and invalid query fields", () => {
    const { engine } = seeded();
    expect(() => engine.createObject("Tag", { id: "t9", label: "x", constructor: 1 } as never)).toThrow(/unknown property 'constructor'/);
    expect(() => engine.search({ type: "Memory", where: { toString: "x" } as never })).toThrow(/not a property/);
    expect(() => engine.search({ type: "Memory", orderBy: { property: "constructor", direction: "asc" } as never })).toThrow(/not a property/);
  });

  it("rejects inherited object keys as metric properties", () => {
    const { registry } = seeded();
    expect(() => registry.registerMetric({ name: "bad_metric", objectType: "Memory", aggregation: "avg", property: "constructor" })).toThrow(/not a property/);
  });

  it("treats inherited object keys as unknown parameters", () => {
    const { actions } = seeded();
    const r = actions.run("pin_memory", { actor: admin, params: JSON.parse('{"memoryId":"m1","pinned":true,"constructor":1,"__proto__":{"x":1}}') });
    expect(r.status).toBe("invalid");
    expect(r.errors).toContain("unknown parameter 'constructor'");
  });

  it("denies by role and ownership (RBAC + ABAC) and audits the denial", () => {
    const { actions, engine } = seeded();
    const denied = actions.run("forget_memory", { actor: mallory, params: { memoryId: "m1", reason: "x" } });
    expect(denied.status).toBe("denied");
    expect(denied.audit).toMatchObject({ outcome: "denied", actorId: "mallory", target: "Memory:m1" });
    expect(engine.getObject("Memory:m1")?.properties.forgotten).toBeUndefined();
    expect(actions.run("merge_entities", { actor: alice, params: { entityId: "anne", intoEntityId: "ann" } }).status).toBe("denied");
    // The owner may forget their own memory.
    expect(actions.run("forget_memory", { actor: alice, params: { memoryId: "m1", reason: "outdated" } }).status).toBe("committed");
  });

  it("rejects an actor without an id", () => {
    const { actions } = seeded();
    expect(actions.run("pin_memory", { actor: { id: "", roles: ["admin"] }, params: { memoryId: "m1", pinned: true } }).status).toBe("denied");
  });

  it("applies attribute and column-level policies", () => {
    const { actions } = seeded();
    actions.register({
      name: "edit_entity_kind",
      objectType: "Entity",
      targetParam: "entityId",
      description: "Change an entity's kind or name.",
      parameters: { entityId: { type: "string", required: true }, kind: { type: "string" }, name: { type: "string" } },
      policy: { anyRole: ["curator", "admin"], requireAttributes: { region: "eu" }, protectedProperties: { name: ["admin"] } },
      plan: (ctx) => [{ op: "update", ref: `Entity:${ctx.target.id}`, set: Object.fromEntries(Object.entries(ctx.params).filter(([k]) => k !== "entityId")) }],
    });
    const eu = { ...curator, attributes: { region: "eu" } };
    expect(actions.run("edit_entity_kind", { actor: curator, params: { entityId: "ann", kind: "org" } }).errors).toEqual(["attribute 'region' does not match"]);
    expect(actions.run("edit_entity_kind", { actor: eu, params: { entityId: "ann", kind: "org" }, dryRun: true }).status).toBe("dry_run");
    const col = actions.run("edit_entity_kind", { actor: eu, params: { entityId: "ann", name: "Annie" } });
    expect(col.status).toBe("denied");
    expect(col.errors).toEqual(["property 'name' may only be changed by [admin]"]);
    expect(actions.run("edit_entity_kind", { actor: { ...admin, attributes: { region: "eu" } }, params: { entityId: "ann", name: "Annie" } }).status).toBe("committed");
  });

  it("refuses ungoverned or malformed action types at registration", () => {
    const { actions } = seeded();
    const base = { objectType: "Tag", targetParam: "tagId", description: "x", parameters: { tagId: { type: "string" as const, required: true } }, plan: () => [] };
    expect(() => actions.register({ ...base, name: "open_door", policy: {} })).toThrow(/ungoverned/);
    expect(() => actions.register({ ...base, name: "pin_memory", policy: { anyRole: ["admin"] } })).toThrow(/already registered/);
    expect(() => actions.register({ ...base, name: "x_tag", targetParam: "missing", policy: { anyRole: ["admin"] } })).toThrow(/target parameter/);
    expect(() => actions.register({ ...base, name: "y_tag", policy: { ownerProperty: "owner" } })).toThrow(/owner property/);
  });

  it("rejects bad names, parameter types and protected properties at registration", () => {
    const { actions } = seeded();
    const base = { objectType: "Tag", targetParam: "tagId", description: "x", parameters: { tagId: { type: "string" as const, required: true } }, policy: { anyRole: ["admin"] }, plan: () => [] };
    expect(() => actions.register({ ...base, name: "BadName" })).toThrow(/snake_case/);
    expect(() => actions.register({ ...base, name: "z_tag", objectType: "Nope" })).toThrow(/is not registered/);
    expect(() => actions.register({ ...base, name: "z_tag", parameters: { ...base.parameters, "Bad-Param": { type: "string" as const } } })).toThrow(/parameter name 'Bad-Param' is invalid/);
    expect(() => actions.register({ ...base, name: "z_tag", parameters: { ...base.parameters, w: { type: "blob" as never } } })).toThrow(/unknown type 'blob'/);
    expect(() => actions.register({ ...base, name: "z_tag", policy: { anyRole: ["admin"], protectedProperties: { ghost: ["admin"] } } })).toThrow(/protected property 'ghost'/);
    expect(actions.get("z_tag")).toBeUndefined();
  });

  it("rejects unknown actions, non-object params and missing targets", () => {
    const { actions, engine } = seeded();
    const before = engine.auditLog().length;
    expect(actions.run("nope", { actor: admin, params: {} })).toMatchObject({ status: "invalid", errors: ["action 'nope' is not registered"] });
    expect(actions.run("pin_memory", { actor: admin, params: [] as never }).errors).toEqual(["parameters must be an object"]);
    expect(actions.run("pin_memory", { actor: admin, params: { memoryId: "ghost", pinned: true } })).toMatchObject({ status: "invalid", errors: ["'Memory:ghost' does not exist"] });
    expect(engine.auditLog()).toHaveLength(before);
  });

  it("matches \"$\" attribute policies against the target property, and does not audit dry-run denials", () => {
    const { actions, engine } = seeded();
    actions.register({
      name: "touch_memory",
      objectType: "Memory",
      targetParam: "memoryId",
      description: "Touch a memory.",
      parameters: { memoryId: { type: "string", required: true } },
      policy: { anyRole: ["user"], requireAttributes: { tenant: "$owner" } },
      plan: (ctx) => [{ op: "update", ref: `Memory:${ctx.target.id}`, set: { recallQueries: 11 } }],
    });
    const wrong = { ...alice, attributes: { tenant: "bob" } };
    expect(actions.run("touch_memory", { actor: alice, params: { memoryId: "m1" } }).errors).toEqual(["attribute 'tenant' does not match"]);
    const before = engine.auditLog().length;
    const dry = actions.run("touch_memory", { actor: wrong, params: { memoryId: "m1" }, dryRun: true });
    expect(dry.status).toBe("denied");
    expect(dry.audit).toBeUndefined();
    expect(engine.auditLog()).toHaveLength(before);
    expect(actions.run("touch_memory", { actor: wrong, params: { memoryId: "m1" } }).audit).toMatchObject({ outcome: "denied" });
    expect(actions.run("touch_memory", { actor: { ...alice, attributes: { tenant: "alice" } }, params: { memoryId: "m1" } }).status).toBe("committed");
  });

  it("reports a throwing plan as invalid without committing", () => {
    const { actions, engine } = seeded();
    actions.register({
      name: "boom_tag",
      objectType: "Tag",
      targetParam: "tagId",
      description: "Always fails to plan.",
      parameters: { tagId: { type: "string", required: true } },
      policy: { anyRole: ["admin"] },
      plan: () => {
        throw new Error("cannot plan");
      },
    });
    const before = engine.auditLog().length;
    expect(actions.run("boom_tag", { actor: admin, params: { tagId: "food" } })).toMatchObject({ status: "invalid", errors: ["cannot plan"] });
    expect(engine.auditLog()).toHaveLength(before);
  });

  it("checks preconditions", () => {
    const { actions } = seeded();
    expect(actions.run("forget_memory", { actor: admin, params: { memoryId: "m3", reason: "x" } })).toMatchObject({ status: "precondition_failed", errors: ["Memory:m3 is pinned; unpin it first"] });
    expect(actions.run("forget_memory", { actor: admin, params: { memoryId: "m1", reason: "   " } }).errors).toEqual(["a reason is required"]);
    expect(actions.run("merge_entities", { actor: curator, params: { entityId: "ann", intoEntityId: "ann" } }).errors).toEqual(["an entity cannot be merged into itself"]);
    expect(actions.run("merge_entities", { actor: curator, params: { entityId: "ann", intoEntityId: "ghost" } }).errors).toEqual(["Entity:ghost does not exist"]);
  });

  it("dry-runs return the planned change and commit nothing", () => {
    const { actions, engine } = seeded();
    const before = engine.snapshot();
    const r = actions.run("forget_memory", { actor: admin, params: { memoryId: "m2", reason: "user request" }, dryRun: true });
    expect(r.status).toBe("dry_run");
    expect(r.changes).toEqual([{ op: "update", ref: "Memory:m2", set: { forgotten: true, forgottenAt: "2026-12-20T00:00:00.000Z", forgetReason: "user request" } }]);
    expect(r.audit).toBeUndefined();
    expect(engine.snapshot()).toEqual(before);
    // A denied dry run is not audited either.
    expect(actions.run("forget_memory", { actor: mallory, params: { memoryId: "m2", reason: "x" }, dryRun: true }).audit).toBeUndefined();
    expect(engine.auditLog()).toHaveLength(0);
  });

  it("forget_memory is soft: the record stays, metrics exclude it, it cannot be forgotten twice", () => {
    const { actions, engine } = seeded();
    const r = actions.run("forget_memory", { actor: admin, params: { memoryId: "m2", reason: "user request" } });
    expect(r.status).toBe("committed");
    expect(engine.getObject("Memory:m2")?.properties).toMatchObject({ forgotten: true, forgetReason: "user request", content: "lives in Paris" });
    expect(engine.metricValue("recall_hit_rate")).toBeCloseTo(8 / 10);
    expect(actions.run("forget_memory", { actor: admin, params: { memoryId: "m2", reason: "again" } }).status).toBe("precondition_failed");
    expect(actions.run("pin_memory", { actor: admin, params: { memoryId: "m2", pinned: true } }).status).toBe("precondition_failed");
    expect(engine.lineage.upstream("Memory:m2")).toEqual([expect.objectContaining({ from: "agent:root", transformation: "action:forget_memory" })]);
  });

  it("merge_entities moves mentions to the survivor without duplicating links", () => {
    const { actions, engine } = seeded();
    const r = actions.run("merge_entities", { actor: curator, params: { entityId: "anne", intoEntityId: "ann" } });
    expect(r.status).toBe("committed");
    expect(engine.neighbours("Entity:anne", { linkType: "mentions" })).toEqual([]);
    expect(engine.neighbours("Entity:ann", { linkType: "mentions" }).map((n) => n.object.id)).toEqual(["c1", "c2"]);
    expect(engine.getObject("Entity:anne")?.properties.mergedInto).toBe("ann");
    expect(actions.run("merge_entities", { actor: curator, params: { entityId: "anne", intoEntityId: "ann" } }).status).toBe("precondition_failed");
  });

  it("keeps an append-only, hash-chained audit log that detects tampering", () => {
    const { actions, engine } = seeded();
    actions.run("pin_memory", { actor: alice, params: { memoryId: "m1", pinned: true } });
    actions.run("forget_memory", { actor: mallory, params: { memoryId: "m2", reason: "x" } });
    actions.run("pin_memory", { actor: curator, params: { memoryId: "m1", pinned: false } });
    const log = engine.auditLog();
    expect(log.map((e) => [e.seq, e.action, e.outcome])).toEqual([
      [1, "pin_memory", "committed"],
      [2, "forget_memory", "denied"],
      [3, "pin_memory", "committed"],
    ]);
    expect(log[0]!.prevHash).toBe("0".repeat(64));
    expect(log[1]!.prevHash).toBe(log[0]!.hash);
    expect(log[0]!.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(engine.verifyAudit()).toEqual({ ok: true });
    expect(Object.isFrozen(log[0])).toBe(true);
    expect(() => {
      (log[0] as { actorId: string }).actorId = "x";
    }).toThrow();
    // The returned list is a copy: removing from it does not touch the log.
    log.pop();
    expect(engine.auditLog()).toHaveLength(3);
    const forged = engine.auditLog().map((e) => ({ ...e }));
    forged[1]!.reason = "nothing to see";
    expect(engine.verifyAudit(forged)).toMatchObject({ ok: false, brokenAt: 2 });
    expect(engine.verifyAudit(engine.auditLog().slice(1))).toMatchObject({ ok: false, brokenAt: 1 });
  });

  it("persists actions and audit across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "eidetic-ontology-"));
    try {
      const path = join(dir, "ontology.json");
      const a = seeded({ store: new JsonFileOntologyStore(path) });
      a.actions.run("forget_memory", { actor: admin, params: { memoryId: "m2", reason: "gdpr" } });
      const b = createEideticOntology({ clock, store: new JsonFileOntologyStore(path) });
      expect(b.engine.getObject("Memory:m2")?.properties.forgotten).toBe(true);
      expect(b.engine.auditLog()).toHaveLength(1);
      expect(b.engine.verifyAudit()).toEqual({ ok: true });
      expect(b.engine.metricValue("recall_hit_rate")).toBeCloseTo(0.8);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
