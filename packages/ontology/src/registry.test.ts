import { describe, expect, it } from "vitest";
import { OntologyRegistry, OntologyValidationError } from "./index.js";

const fixed = () => new Date("2026-12-20T10:00:00Z");

function withPair(): OntologyRegistry {
  const r = new OntologyRegistry(fixed);
  r.registerObjectType({ name: "A", primaryKey: "id", properties: { id: { type: "string", required: true }, n: { type: "number" }, at: { type: "datetime" } } });
  r.registerObjectType({ name: "B", primaryKey: "id", properties: { id: { type: "string", required: true } } });
  return r;
}

describe("ontology registry", () => {
  it("registers an object type at version 1 with history", () => {
    const t = withPair().getObjectType("A")!;
    expect(t.schemaVersion).toBe(1);
    expect(t.history).toEqual([{ version: 1, at: "2026-12-20T10:00:00.000Z", change: "registered" }]);
  });

  it("rejects bad names, unknown property types and a missing or optional primary key", () => {
    const r = new OntologyRegistry(fixed);
    expect(() => r.registerObjectType({ name: "lower", primaryKey: "id", properties: { id: { type: "string", required: true } } })).toThrow(/PascalCase/);
    expect(() => r.registerObjectType({ name: "X", primaryKey: "id", properties: { id: { type: "uuid" as never, required: true } } })).toThrow(/unknown type/);
    expect(() => r.registerObjectType({ name: "X", primaryKey: "key", properties: { id: { type: "string", required: true } } })).toThrow(/not a declared property/);
    expect(() => r.registerObjectType({ name: "X", primaryKey: "id", properties: { id: { type: "string" } } })).toThrow(/must be required/);
    expect(() => r.registerObjectType({ name: "X", primaryKey: "id", properties: { id: { type: "boolean", required: true } } })).toThrow(/string or integer/);
  });

  it("is idempotent for an identical definition and bumps the version on change", () => {
    const r = withPair();
    const def = { name: "A", primaryKey: "id", properties: { id: { type: "string" as const, required: true }, n: { type: "number" as const }, at: { type: "datetime" as const } } };
    expect(r.registerObjectType(def).schemaVersion).toBe(1);
    const v2 = r.registerObjectType({ ...def, properties: { ...def.properties, label: { type: "string" } } });
    expect(v2.schemaVersion).toBe(2);
    expect(v2.history.at(-1)).toMatchObject({ version: 2, change: "added label" });
    const { n: _n, ...withoutN } = v2.properties;
    const v3 = r.registerObjectType({ ...def, properties: withoutN });
    expect(v3.schemaVersion).toBe(3);
    expect(v3.history.at(-1)!.change).toBe("removed n");
  });

  it("records inherited-looking property names as added in schema history", () => {
    const r = withPair();
    const v2 = r.registerObjectType({ name: "B", primaryKey: "id", properties: { id: { type: "string", required: true }, toString: { type: "string" as const } } });
    expect(v2.history.at(-1)!.change).toBe("added toString");
  });

  it("refuses to change a primary key", () => {
    const r = withPair();
    expect(() => r.registerObjectType({ name: "A", primaryKey: "n", properties: { id: { type: "string", required: true }, n: { type: "integer", required: true } } })).toThrow(/cannot change/);
  });

  it("deprecates with a reason and keeps the flag across later versions", () => {
    const r = withPair();
    r.deprecateObjectType("A", "use B", "B");
    expect(r.getObjectType("A")!.deprecated).toMatchObject({ reason: "use B", replacedBy: "B" });
    const v2 = r.registerObjectType({ name: "A", primaryKey: "id", properties: { id: { type: "string", required: true } } });
    expect(v2.deprecated?.reason).toBe("use B");
    expect(() => r.deprecateObjectType("A", "x", "Missing")).toThrow(OntologyValidationError);
  });

  it("validates link types against registered endpoint types and cardinality", () => {
    const r = withPair();
    expect(r.registerLinkType({ name: "a_to_b", sourceType: "A", targetType: "B", cardinality: "one-to-many" }).cardinality).toBe("one-to-many");
    expect(() => r.registerLinkType({ name: "a_to_c", sourceType: "A", targetType: "C", cardinality: "one-to-many" })).toThrow(/'C' is not registered/);
    expect(() => r.registerLinkType({ name: "bad", sourceType: "A", targetType: "B", cardinality: "some" as never })).toThrow(/cardinality/);
    expect(() => r.registerLinkType({ name: "a_to_b", sourceType: "B", targetType: "A", cardinality: "one-to-many" })).toThrow(/different definition/);
  });

  it("gives each metric exactly one canonical definition and checks its properties", () => {
    const r = withPair();
    r.registerMetric({ name: "total_n", objectType: "A", aggregation: "sum", property: "n" });
    expect(() => r.registerMetric({ name: "total_n", objectType: "A", aggregation: "avg", property: "n" })).toThrow(/canonical/);
    expect(() => r.registerMetric({ name: "avg_id", objectType: "A", aggregation: "avg", property: "id" })).toThrow(/numeric/);
    expect(() => r.registerMetric({ name: "age", objectType: "A", aggregation: "avg", property: "at" })).toThrow(/numeric/);
    expect(r.registerMetric({ name: "age", objectType: "A", aggregation: "avg", property: "at", transform: "age_days" }).transform).toBe("age_days");
    expect(() => r.registerMetric({ name: "rate", objectType: "A", aggregation: "ratio", numerator: "n" })).toThrow(/denominator is required/);
    expect(() => r.registerMetric({ name: "f", objectType: "A", aggregation: "count", filter: { nope: 1 } })).toThrow(/filter property/);
  });

  it("validates object writes: unknown, missing and mistyped properties", () => {
    const r = withPair();
    expect(r.validateObject("A", { id: "a1", n: 2, at: "2026-01-01T00:00:00Z" })).toEqual([]);
    expect(r.validateObject("A", { n: 2 })).toContain("missing required property 'id'");
    expect(r.validateObject("A", { id: "a1", n: "2" })).toContain("property 'n' must be number");
    expect(r.validateObject("A", { id: "a1", at: "not a date" })).toContain("property 'at' must be datetime");
    expect(r.validateObject("A", { id: "a1", extra: true })).toContain("unknown property 'extra' on 'A'");
    expect(r.validateObject("A", { n: 3 }, { partial: true })).toEqual([]);
    expect(r.validateObject("Nope", {})).toEqual(["object type 'Nope' is not registered"]);
  });
  it("validates column-level readRoles and ownerReadable declarations", () => {
    const r = new OntologyRegistry(fixed);
    const def = (props: Record<string, unknown>, ownerProperty?: string) =>
      ({ name: "Doc", primaryKey: "id", ...(ownerProperty ? { ownerProperty } : {}), properties: { id: { type: "string", required: true }, owner: { type: "string" }, ...props } }) as never;
    expect(() => r.registerObjectType(def({ s: { type: "string", readRoles: [] } }))).toThrow(/non-empty list/);
    expect(() => r.registerObjectType(def({ s: { type: "string", readRoles: [""] } }))).toThrow(/non-empty list/);
    expect(() => r.registerObjectType({ name: "Doc", primaryKey: "id", properties: { id: { type: "string", required: true, readRoles: ["admin"] } } })).toThrow(/primary key 'id' cannot be read-restricted/);
    expect(() => r.registerObjectType(def({ s: { type: "string", ownerReadable: true } }))).toThrow(/no ownerProperty/);
    expect(() => r.registerObjectType(def({ s: { type: "string", ownerReadable: "yes" } }))).toThrow(/must be a boolean/);
    expect(() => r.registerObjectType(def({}, "missing"))).toThrow(/not a declared property/);
    expect(() => r.registerObjectType(def({ n: { type: "number" } }, "n"))).toThrow(/must be a string/);
    expect(() => r.registerObjectType(def({ owner2: { type: "string" } }, "owner2")) ).not.toThrow();
    const t = r.registerObjectType(def({ s: { type: "string", readRoles: ["admin"], ownerReadable: true } }, "owner"));
    expect(t.properties.s?.readRoles).toEqual(["admin"]);
  });

  it("copies caller-supplied roles and tags so later mutation cannot alter the registered type", () => {
    const r = new OntologyRegistry(fixed);
    const roles = ["admin"];
    const tags = ["pii"];
    r.registerObjectType({ name: "Doc", primaryKey: "id", tags, properties: { id: { type: "string", required: true }, s: { type: "string", readRoles: roles } } });
    roles.push("everyone");
    tags.push("x");
    const t = r.getObjectType("Doc")!;
    expect(t.properties.s?.readRoles).toEqual(["admin"]);
    expect(t.tags).toEqual(["pii"]);
  });

  it("validates string[] and json values and rejects non-object property bags", () => {
    const r = new OntologyRegistry(fixed);
    r.registerObjectType({ name: "Doc", primaryKey: "id", properties: { id: { type: "string", required: true }, l: { type: "string[]" }, j: { type: "json" }, i: { type: "integer" } } });
    expect(r.validateObject("Doc", { id: "d", l: ["a"], j: { k: 1 }, i: 2 })).toEqual([]);
    expect(r.validateObject("Doc", { id: "d", l: ["a", 1] })).toContain("property 'l' must be string[]");
    expect(r.validateObject("Doc", { id: "d", j: "str" })).toContain("property 'j' must be json");
    expect(r.validateObject("Doc", { id: "d", i: 1.5 })).toContain("property 'i' must be integer");
    expect(r.validateObject("Doc", [] as never)).toEqual(["properties must be an object"]);
    expect(r.validateObject("Doc", { id: null as never })).toContain("missing required property 'id'");
  });
});
