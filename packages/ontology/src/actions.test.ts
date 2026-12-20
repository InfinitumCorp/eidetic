// © Infinitum Corporation®. All rights reserved.
// OntologyActions: registration guards, parameter validation, authorization and audit behaviour.

import { describe, expect, it } from "vitest";
import { emptySnapshot } from "./store.js";
import { OntologyActions, OntologyEngine, OntologyRegistry, type ActionType, type Actor } from "./index.js";

const clock = () => new Date("2026-12-20T00:00:00Z");
const admin: Actor = { id: "adm", roles: ["admin"] };
const owner: Actor = { id: "ann", roles: ["reader"] };
const stranger: Actor = { id: "eve", roles: ["reader"] };

function setup() {
  const registry = new OntologyRegistry(clock);
  registry.registerObjectType({
    name: "Note",
    primaryKey: "id",
    properties: { id: { type: "string", required: true }, owner: { type: "string" }, body: { type: "string" }, secret: { type: "string" } },
  });
  const engine = new OntologyEngine(registry, { clock });
  engine.createObject("Note", { id: "n1", owner: "ann", body: "hi" });
  const actions = new OntologyActions(engine);
  const def: ActionType = {
    name: "edit_note",
    objectType: "Note",
    targetParam: "noteId",
    description: "Edit a note",
    parameters: { noteId: { type: "string", required: true }, body: { type: "string" } },
    policy: { anyRole: ["admin"], ownerProperty: "owner", protectedProperties: { secret: ["admin"] } },
    plan: (ctx) => [{ op: "update", ref: `Note:${ctx.target.id}`, set: { body: ctx.params.body } }],
  };
  return { engine, actions, def };
}

describe("OntologyActions.register", () => {
  it("rejects ungoverned, duplicate, badly named and unbound actions", () => {
    const { actions, def } = setup();
    expect(() => actions.register({ ...def, policy: {} })).toThrow(/ungoverned/);
    expect(() => actions.register({ ...def, name: "Bad-Name" })).toThrow(/snake_case/);
    expect(() => actions.register({ ...def, objectType: "Nope" })).toThrow(/not registered/);
    expect(() => actions.register({ ...def, targetParam: "missing" })).toThrow(/target parameter/);
    expect(() => actions.register({ ...def, policy: { anyRole: ["admin"], protectedProperties: { ghost: ["admin"] } } })).toThrow(/protected property 'ghost'/);
    actions.register(def);
    expect(() => actions.register(def)).toThrow(/already registered/);
  });
});

describe("OntologyActions.run", () => {
  it("leaves no unaudited change behind when the audit entry cannot be persisted", () => {
    const registry = new OntologyRegistry(clock);
    registry.registerObjectType({ name: "Note", primaryKey: "id", properties: { id: { type: "string", required: true }, owner: { type: "string" }, body: { type: "string" } } });
    let saves = 0;
    let failOn = Infinity;
    const store = { load: () => emptySnapshot(), save: () => { if (++saves >= failOn) throw new Error("disk full"); } };
    const engine = new OntologyEngine(registry, { clock, store: store as never });
    engine.createObject("Note", { id: "n1", owner: "ann", body: "hi" });
    const actions = new OntologyActions(engine);
    actions.register({
      name: "edit_note", objectType: "Note", targetParam: "noteId", description: "Edit", parameters: { noteId: { type: "string", required: true }, body: { type: "string" } },
      policy: { anyRole: ["admin"] }, plan: (ctx) => [{ op: "update", ref: `Note:${ctx.target.id}`, set: { body: ctx.params.body } }],
    });
    failOn = saves + 2; // the change saves, the audit save fails
    expect(() => actions.run("edit_note", { actor: admin, params: { noteId: "n1", body: "yo" } })).toThrow(/disk full/);
    expect(engine.getObject("Note:n1")!.properties.body).toBe("hi");
    expect(engine.auditLog()).toHaveLength(0);
    expect(engine.lineage.all()).toHaveLength(0);
    failOn = Infinity;
    expect(actions.run("edit_note", { actor: admin, params: { noteId: "n1", body: "yo" } }).status).toBe("committed");
    expect(engine.lineage.all()).toHaveLength(1);
  });

  it("commits for an allowed role and for the owner, and audits the commit", () => {
    const { engine, actions, def } = setup();
    actions.register(def);
    const r = actions.run("edit_note", { actor: owner, params: { noteId: "n1", body: "yo" } });
    expect(r.status).toBe("committed");
    expect(r.audit?.outcome).toBe("committed");
    expect(engine.getObject("Note:n1")!.properties.body).toBe("yo");
    expect(actions.run("edit_note", { actor: admin, params: { noteId: "n1", body: "z" } }).status).toBe("committed");
  });

  it("denies strangers, audits the denial, but does not audit dry-run denials", () => {
    const { engine, actions, def } = setup();
    actions.register(def);
    const before = engine.auditLog().length;
    const dry = actions.run("edit_note", { actor: stranger, params: { noteId: "n1", body: "x" }, dryRun: true });
    expect(dry.status).toBe("denied");
    expect(dry.audit).toBeUndefined();
    const real = actions.run("edit_note", { actor: stranger, params: { noteId: "n1", body: "x" } });
    expect(real.status).toBe("denied");
    expect(real.audit?.outcome).toBe("denied");
    expect(engine.getObject("Note:n1")!.properties.body).toBe("hi");
    expect(engine.auditLog().length).toBe(before + 1);
  });

  it("returns dry_run without mutating", () => {
    const { engine, actions, def } = setup();
    actions.register(def);
    const r = actions.run("edit_note", { actor: admin, params: { noteId: "n1", body: "preview" }, dryRun: true });
    expect(r.status).toBe("dry_run");
    expect(r.changes).toHaveLength(1);
    expect(engine.getObject("Note:n1")!.properties.body).toBe("hi");
  });

  it("reports invalid for unknown action, missing target, bad params and missing actor", () => {
    const { actions, def } = setup();
    actions.register(def);
    expect(actions.run("nope", { actor: admin, params: {} }).status).toBe("invalid");
    expect(actions.run("edit_note", { actor: admin, params: { noteId: "zzz" } })).toMatchObject({ status: "invalid", errors: ["'Note:zzz' does not exist"] });
    expect(actions.run("edit_note", { actor: admin, params: { noteId: "n1", body: 5 } }).errors).toEqual(["parameter 'body' must be string"]);
    expect(actions.run("edit_note", { actor: undefined as unknown as Actor, params: { noteId: "n1" } }).status).toBe("denied");
  });

  it("enforces column protection on updates and on created objects of the bound type", () => {
    const { engine, actions, def } = setup();
    actions.register({ ...def, plan: (ctx) => [{ op: "update", ref: `Note:${ctx.target.id}`, set: { secret: "s" } }] });
    expect(actions.run("edit_note", { actor: owner, params: { noteId: "n1" } }).status).toBe("denied");
    expect(actions.run("edit_note", { actor: admin, params: { noteId: "n1" } }).status).toBe("committed");

    actions.register({ ...def, name: "clone_note", plan: () => [{ op: "create", type: "Note", properties: { id: "n2", secret: "s" } }] });
    const denied = actions.run("clone_note", { actor: owner, params: { noteId: "n1" } });
    expect(denied.status).toBe("denied");
    expect(engine.getObject("Note:n2")).toBeUndefined();
  });

  it("enforces requireAttributes, including $property references to the target", () => {
    const { actions, def } = setup();
    actions.register({ ...def, policy: { anyRole: ["reader"], requireAttributes: { dept: "legal", team: "$owner", ghost: "$nope" } } });
    const run = (attributes?: Record<string, string>) => actions.run("edit_note", { actor: { id: "x", roles: ["reader"], ...(attributes ? { attributes } : {}) }, params: { noteId: "n1", body: "b" } });
    // No attributes at all: every requirement fails.
    expect(run().errors).toEqual(["attribute 'dept' does not match", "attribute 'team' does not match", "attribute 'ghost' does not match"]);
    // Literal and $owner match (target owner is "ann"); $nope never matches a missing property.
    const partial = run({ dept: "legal", team: "ann", ghost: "undefined" });
    expect(partial.status).toBe("denied");
    expect(partial.errors).toEqual(["attribute 'ghost' does not match"]);
    expect(run({ dept: "sales", team: "bob", ghost: "x" }).errors).toHaveLength(3);
  });

  it("maps precondition failures and plan errors", () => {
    const { actions, def } = setup();
    actions.register({ ...def, name: "pre", preconditions: [() => "not now"] });
    expect(actions.run("pre", { actor: admin, params: { noteId: "n1" } })).toMatchObject({ status: "precondition_failed", errors: ["not now"] });
    actions.register({ ...def, name: "boom", plan: () => { throw new Error("kaput"); } });
    expect(actions.run("boom", { actor: admin, params: { noteId: "n1" } })).toMatchObject({ status: "invalid", errors: ["kaput"] });
  });
});

describe("OntologyActions.describe", () => {
  it("emits closed JSON schemas with required params", () => {
    const { actions, def } = setup();
    actions.register(def);
    const [d] = actions.describe();
    expect(d!.name).toBe("ontology.action.edit_note");
    expect(d!.inputSchema.required).toEqual(["noteId"]);
    expect(d!.inputSchema.additionalProperties).toBe(false);
  });
});
