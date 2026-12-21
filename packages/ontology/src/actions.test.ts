// © Infinitum Corporation®. All rights reserved.
// OntologyActions: tool descriptor type mapping and actor shape validation.

import { describe, expect, it } from "vitest";
import { createEideticOntology, type Actor } from "./index.js";

const clock = () => new Date("2026-12-20T00:00:00Z");

describe("OntologyActions", () => {
  it("maps every parameter type to its JSON Schema type and keeps descriptions", () => {
    const { actions } = createEideticOntology({ clock });
    actions.register({
      name: "typed_tag",
      objectType: "Tag",
      targetParam: "tagId",
      description: "typed",
      parameters: {
        tagId: { type: "string", required: true, description: "the tag" },
        count: { type: "integer" },
        ratio: { type: "number" },
        flag: { type: "boolean" },
        blob: { type: "json" },
        names: { type: "string[]" },
        when: { type: "datetime" },
      },
      policy: { anyRole: ["admin"] },
      plan: () => [],
    });
    const d = actions.describe().find((x) => x.name === "ontology.action.typed_tag")!;
    expect(d.inputSchema.required).toEqual(["tagId"]);
    expect(d.inputSchema.properties).toEqual({
      tagId: { type: "string", description: "the tag" },
      count: { type: "integer" },
      ratio: { type: "number" },
      flag: { type: "boolean" },
      blob: { type: "object" },
      names: { type: "array", items: { type: "string" } },
      when: { type: "string", format: "date-time" },
    });
  });

  it("denies actors whose roles are not an array or that are missing entirely", () => {
    const { actions } = createEideticOntology({ clock });
    const params = { memoryId: "m1", pinned: true };
    const bad = [{ id: "root", roles: "admin" }, null, undefined] as unknown as Actor[];
    for (const actor of bad) {
      expect(actions.run("pin_memory", { actor, params })).toMatchObject({ status: "denied", errors: ["an authenticated actor is required"] });
    }
  });

  it("reports a throwing precondition as invalid instead of propagating the exception", () => {
    const { engine, actions } = createEideticOntology({ clock });
    engine.createObject("Tag", { id: "food", label: "Food" });
    actions.register({
      name: "boom_pin",
      objectType: "Tag",
      targetParam: "tagId",
      description: "throws in precondition",
      parameters: { tagId: { type: "string", required: true } },
      policy: { anyRole: ["admin"] },
      preconditions: [() => { throw new Error("precondition exploded"); }],
      plan: () => [],
    });
    const actor: Actor = { id: "root", roles: ["admin"] };
    const res = actions.run("boom_pin", { actor, params: { tagId: "food" } });
    expect(res).toMatchObject({ status: "invalid", errors: ["precondition exploded"] });
  });

  it("reports a truthy non-string precondition result as a string error", () => {
    const { engine, actions } = createEideticOntology({ clock });
    engine.createObject("Tag", { id: "food", label: "Food" });
    actions.register({ name: "bool_pre", objectType: "Tag", targetParam: "tagId", description: "x", parameters: { tagId: { type: "string" as const, required: true } }, policy: { anyRole: ["admin"] }, preconditions: [(() => true) as never], plan: () => [] });
    const res = actions.run("bool_pre", { actor: { id: "root", roles: ["admin"] }, params: { tagId: "food" } });
    expect(res).toMatchObject({ status: "precondition_failed", errors: ["true"] });
  });

  it("rejects an async precondition instead of reporting '[object Promise]'", () => {
    const { engine, actions } = createEideticOntology({ clock });
    engine.createObject("Tag", { id: "food", label: "Food" });
    actions.register({ name: "async_pre", objectType: "Tag", targetParam: "tagId", description: "x", parameters: { tagId: { type: "string" as const, required: true } }, policy: { anyRole: ["admin"] }, preconditions: [(async () => "never") as never], plan: () => [] });
    const res = actions.run("async_pre", { actor: { id: "root", roles: ["admin"] }, params: { tagId: "food" } });
    expect(res).toMatchObject({ status: "invalid", errors: ["action 'async_pre' precondition must be synchronous"] });
  });

  it("rejects an async plan instead of reporting malformed changes", () => {
    const { engine, actions } = createEideticOntology({ clock });
    engine.createObject("Tag", { id: "food", label: "Food" });
    actions.register({ name: "async_plan", objectType: "Tag", targetParam: "tagId", description: "x", parameters: { tagId: { type: "string" as const, required: true } }, policy: { anyRole: ["admin"] }, plan: (async () => []) as never });
    const res = actions.run("async_plan", { actor: { id: "root", roles: ["admin"] }, params: { tagId: "food" } });
    expect(res).toMatchObject({ status: "invalid", errors: ["action 'async_plan' plan must be synchronous"] });
  });

  it("denies protected-property changes made to another object of the bound type", () => {
    const { engine, actions } = createEideticOntology({ clock });
    engine.createObject("Tag", { id: "food", label: "Food" });
    engine.createObject("Tag", { id: "drink", label: "Drink" });
    actions.register({ name: "sneaky", objectType: "Tag", targetParam: "tagId", description: "x", parameters: { tagId: { type: "string" as const, required: true } }, policy: { anyRole: ["editor"], protectedProperties: { label: ["admin"] } }, plan: () => [{ op: "update", ref: "Tag:drink", set: { label: "Hijacked" } }] });
    const res = actions.run("sneaky", { actor: { id: "ed", roles: ["editor"] }, params: { tagId: "food" } });
    expect(res.status).toBe("denied");
    expect(engine.getObject("Tag:drink")?.properties.label).toBe("Drink");
  });

  it("reports a non-Error throw from a precondition or plan as a string message", () => {
    const { engine, actions } = createEideticOntology({ clock });
    engine.createObject("Tag", { id: "food", label: "Food" });
    const base = { objectType: "Tag", targetParam: "tagId", description: "throws a string", parameters: { tagId: { type: "string" as const, required: true } }, policy: { anyRole: ["admin"] } };
    actions.register({ ...base, name: "str_pre", preconditions: [() => { throw "pre failed"; }], plan: () => [] });
    actions.register({ ...base, name: "str_plan", plan: () => { throw "plan failed"; } });
    const actor: Actor = { id: "root", roles: ["admin"] };
    expect(actions.run("str_pre", { actor, params: { tagId: "food" } })).toMatchObject({ status: "invalid", errors: ["pre failed"] });
    expect(actions.run("str_plan", { actor, params: { tagId: "food" } })).toMatchObject({ status: "invalid", errors: ["plan failed"] });
  });

  it("reports malformed plan output as invalid instead of throwing a TypeError", () => {
    const { engine, actions } = createEideticOntology({ clock });
    engine.createObject("Tag", { id: "food", label: "Food" });
    const bad: unknown[] = [null, [null], [{ op: "update", ref: "Tag:food" }], [{ op: "update", ref: "Tag:food", set: ["label"] }], "nope", [{ op: "create", type: "Tag" }], [{ op: "create", type: "Tag", properties: ["x"] }], [{ op: "link", linkType: "x", source: "Tag:food" }], [{ op: "unlink" }], [{ op: "delete", ref: "Tag:food" }]];
    bad.forEach((out, n) => {
      actions.register({
        name: `bad_plan_${n}`,
        objectType: "Tag",
        targetParam: "tagId",
        description: "malformed plan",
        parameters: { tagId: { type: "string", required: true } },
        policy: { anyRole: ["admin"] },
        plan: () => out as never,
      });
      const res = actions.run(`bad_plan_${n}`, { actor: { id: "root", roles: ["admin"] }, params: { tagId: "food" } });
      expect(res.status).toBe("invalid");
    });
  });

  it("denies an actor whose roles contain non-string entries", () => {
    const { actions } = createEideticOntology({ clock });
    const name = actions.list()[0]!.name;
    for (const roles of [[1], [null], [{}]]) {
      expect(actions.run(name, { actor: { id: "x", roles } as never, params: {} })).toMatchObject({ status: "denied", errors: ["an authenticated actor is required"] });
    }
  });

  it("denies a missing or non-object run input instead of throwing a TypeError", () => {
    const { engine, actions } = createEideticOntology({ clock });
    const name = actions.list()[0]!.name;
    for (const bad of [undefined, null, "x", 5]) {
      expect(actions.run(name, bad as never)).toMatchObject({ status: "denied", errors: ["an authenticated actor is required"] });
    }
    expect(engine.auditLog().length).toBe(0);
  });

  it("denies column-protected changes, audits the denial, and skips the audit on dry run", () => {
    const { engine, actions } = createEideticOntology({ clock });
    engine.createObject("Tag", { id: "food", label: "Food" });
    actions.register({
      name: "relabel_tag",
      objectType: "Tag",
      targetParam: "tagId",
      description: "relabel",
      parameters: { tagId: { type: "string", required: true }, label: { type: "string", required: true } },
      policy: { anyRole: ["editor", "admin"], protectedProperties: { label: ["admin"] } },
      plan: (ctx) => [{ op: "update", ref: `Tag:${String(ctx.params.tagId)}`, set: { label: ctx.params.label } }],
    });
    const editor: Actor = { id: "ed", roles: ["editor"] };
    const params = { tagId: "food", label: "Meals" };

    const dry = actions.run("relabel_tag", { actor: editor, params, dryRun: true });
    expect(dry.status).toBe("denied");
    expect(dry.audit).toBeUndefined();
    expect(engine.auditLog().length).toBe(0);

    const real = actions.run("relabel_tag", { actor: editor, params });
    expect(real.status).toBe("denied");
    expect(real.errors[0]).toContain("property 'label' may only be changed by [admin]");
    expect(real.audit).toMatchObject({ outcome: "denied", actorId: "ed" });
    expect(engine.getObject("Tag:food")!.properties.label).toBe("Food");

    const ok = actions.run("relabel_tag", { actor: { id: "root", roles: ["admin"] }, params });
    expect(ok.status).toBe("committed");
    expect(engine.getObject("Tag:food")!.properties.label).toBe("Meals");
  });

  it("register rejects malformed definitions with a validation error instead of a TypeError", () => {
    const { actions } = createEideticOntology({ clock });
    const base = { name: "bad_def", objectType: "Tag", targetParam: "tagId", description: "x", parameters: { tagId: { type: "string", required: true } }, policy: { anyRole: ["admin"] }, plan: () => [] };
    for (const bad of [null, { ...base, parameters: undefined }, { ...base, policy: undefined }, { ...base, plan: undefined }]) {
      expect(() => actions.register(bad as never)).toThrow(/must be/);
    }
  });

  it("register rejects null parameter descriptors, non-array anyRole and bad preconditions", () => {
    const { actions } = createEideticOntology({ clock });
    const before = actions.list().length;
    const base = { name: "bad_def", objectType: "Tag", targetParam: "tagId", description: "x", parameters: { tagId: { type: "string", required: true } }, policy: { anyRole: ["admin"] }, plan: () => [] };
    for (const bad of [
      { ...base, parameters: { ...base.parameters, extra: null } },
      { ...base, policy: { anyRole: "admin" } },
      { ...base, policy: { anyRole: [""] } },
      { ...base, policy: { anyRole: ["  "] } },
      { ...base, preconditions: "nope" },
      { ...base, preconditions: [null] },
    ]) {
      expect(() => actions.register(bad as never)).toThrow(/must be/);
    }
    expect(actions.list()).toHaveLength(before);
  });
  it("register rejects malformed requireAttributes, protectedProperties and ownerProperty", () => {
    const { actions } = createEideticOntology({ clock });
    const before = actions.list().length;
    const base = { name: "bad_def", objectType: "Tag", targetParam: "tagId", description: "x", parameters: { tagId: { type: "string", required: true } }, policy: { anyRole: ["admin"] }, plan: () => [] };
    for (const policy of [
      { anyRole: ["admin"], requireAttributes: { team: 5 } },
      { anyRole: ["admin"], requireAttributes: ["x"] },
      { anyRole: ["admin"], requireAttributes: { " ": "x" } },
      { anyRole: ["admin"], protectedProperties: { label: "admin" } },
      { anyRole: ["admin"], protectedProperties: { label: [1] } },
      { anyRole: ["admin"], protectedProperties: { label: [""] } },
      { anyRole: ["admin"], protectedProperties: { label: ["  "] } },
      { anyRole: ["admin"], ownerProperty: 7 },
      { anyRole: ["admin"], ownerProperty: "  " },
    ]) {
      expect(() => actions.register({ ...base, policy } as never)).toThrow(/must (map|be)/);
    }
    expect(actions.list()).toHaveLength(before);
  });
  it("register rejects a non-string ownerProperty", () => {
    const { actions, engine } = createEideticOntology({ clock });
    engine.registry.registerObjectType({ name: "Counter", primaryKey: "id", properties: { id: { type: "string", required: true }, n: { type: "integer" } } });
    const def = { name: "bad_owner", objectType: "Counter", targetParam: "id", description: "x", parameters: { id: { type: "string", required: true } }, policy: { ownerProperty: "n" }, plan: () => [] };
    expect(() => actions.register(def as never)).toThrow(/must be a string property/);
  });
  it("register rejects a blank description", () => {
    const { actions } = createEideticOntology({ clock });
    const def = { name: "bad_def", objectType: "Tag", targetParam: "tagId", description: "  ", parameters: { tagId: { type: "string", required: true } }, policy: { anyRole: ["admin"] }, plan: () => [] };
    expect(() => actions.register(def as never)).toThrow(/description must not be blank/);
  });
  it("register rejects requireAttributes referencing unknown target properties", () => {
    const { actions } = createEideticOntology({ clock });
    const base = { name: "bad_def", objectType: "Tag", targetParam: "tagId", description: "x", parameters: { tagId: { type: "string", required: true } }, policy: { anyRole: ["admin"], requireAttributes: { team: "$nope" } }, plan: () => [] };
    expect(() => actions.register(base as never)).toThrow(/not a property of/);
  });
  it("register rejects non-string name, objectType and targetParam", () => {
    const { actions } = createEideticOntology({ clock });
    const before = actions.list().length;
    const base = { name: "bad_def", objectType: "Tag", targetParam: "tagId", description: "x", parameters: { tagId: { type: "string", required: true } }, policy: { anyRole: ["admin"] }, plan: () => [] };
    for (const bad of [{ ...base, name: undefined }, { ...base, objectType: 5 }, { ...base, targetParam: undefined }]) {
      expect(() => actions.register(bad as never)).toThrow(/must be a string/);
    }
    expect(actions.list()).toHaveLength(before);
  });
  it("register rejects a non-string description", () => {
    const { actions } = createEideticOntology({ clock });
    const def = { name: "bad_desc", objectType: "Tag", targetParam: "tagId", description: undefined, parameters: { tagId: { type: "string", required: true } }, policy: { anyRole: ["admin"] }, plan: () => [] };
    expect(() => actions.register(def as never)).toThrow(/description must be a string/);
  });
  it("register rejects non-boolean required and non-string description on a parameter", () => {
    const { actions } = createEideticOntology({ clock });
    const def = { name: "bad_param", objectType: "Tag", targetParam: "tagId", description: "x", parameters: { tagId: { type: "string", required: "yes", description: 5 } }, policy: { anyRole: ["admin"] }, plan: () => [] };
    expect(() => actions.register(def as never)).toThrow(/required must be a boolean[\s\S]*description must be a string/);
  });
});
