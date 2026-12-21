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

  it("reports malformed plan output as invalid instead of throwing a TypeError", () => {
    const { engine, actions } = createEideticOntology({ clock });
    engine.createObject("Tag", { id: "food", label: "Food" });
    const bad: unknown[] = [null, [null], [{ op: "update", ref: "Tag:food" }], "nope"];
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

  it("denies a missing or non-object run input instead of throwing a TypeError", () => {
    const { engine, actions } = createEideticOntology({ clock });
    const name = actions.list()[0]!.name;
    for (const bad of [undefined, null, "x", 5]) {
      expect(actions.run(name, bad as never)).toMatchObject({ status: "denied", errors: ["an authenticated actor is required"] });
    }
    expect(engine.auditLog().length).toBe(0);
  });
});
