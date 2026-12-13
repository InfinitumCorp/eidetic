// © Infinitum Corporation®. All rights reserved.
// The OPA bundle and the embedded decider make the same decision, with the same refusal code, for the same input.
// Runs when an `opa` binary is available: set OPA_BIN, or put opa on PATH. Skipped otherwise, like the Postgres test.

import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Actor, PurposeDefinition } from "@eidetic/contracts";
import { MIL_PURPOSES } from "@eidetic/mil";
import { authorizeSearch, opaInput, type PolicyInput } from "./index.js";

const opa = process.env.OPA_BIN || "opa";
const available = spawnSync(opa, ["version"], { encoding: "utf8" }).status === 0;
const bundle = path.resolve(process.cwd(), "deploy/opa/eidetic.rego");

const operator: Actor = { id: "actor-operator", displayName: "Operator", role: "operator" };
const purpose: PurposeDefinition = {
  code: "record_reconciliation",
  title: "Record reconciliation",
  description: "Consented workforce reconciliation.",
  edition: "business",
  legalBases: ["consent"],
  datasetIds: ["workforce_records"],
  allowedRoles: ["operator"],
  active: true,
};
const base: PolicyInput = {
  actor: operator,
  purpose,
  legalBasis: "consent",
  datasetId: "workforce_records",
  edition: "business",
  milEnabled: false,
};

const identity = MIL_PURPOSES[0];
const cases: Array<[string, unknown]> = [
  ["allowed", base],
  ["allowed with granted consent", { ...base, consent: { state: "granted" } }],
  ["no purpose", { ...base, purpose: null }],
  ["mil off", { ...base, edition: "mil" }],
  ["mil on with a business purpose", { ...base, edition: "mil", milEnabled: true }],
  ["mil identity check allowed", { ...base, edition: "mil", milEnabled: true, purpose: identity, datasetId: identity.datasetIds[0], legalBasis: "consent", consent: { state: "granted" } }],
  ["mil identity check without consent", { ...base, edition: "mil", milEnabled: true, purpose: identity, datasetId: identity.datasetIds[0], legalBasis: "consent", consent: { state: "missing" } }],
  ["mil flag off with a shipped purpose", { ...base, edition: "mil", milEnabled: false, purpose: identity, datasetId: identity.datasetIds[0] }],
  ["unshipped mil purpose", { ...base, edition: "mil", milEnabled: true, purpose: { ...identity, code: "unit_roster_probe" }, datasetId: identity.datasetIds[0] }],
  ["mil purpose with a watchlist title", { ...base, edition: "mil", milEnabled: true, purpose: { ...identity, title: "Personnel watchlist" }, datasetId: identity.datasetIds[0] }],
  ["out of scope code", { ...base, purpose: { ...purpose, code: "police_watchlist" } }],
  ["out of scope title", { ...base, purpose: { ...purpose, title: "Law enforcement lookup" } }],
  ["out of scope dataset", { ...base, datasetId: "army_roster", purpose: { ...purpose, datasetIds: ["army_roster"] } }],
  ["inactive", { ...base, purpose: { ...purpose, active: false } }],
  ["edition mismatch", { ...base, edition: "civilian" }],
  ["role", { ...base, actor: { ...operator, role: "reviewer" } }],
  ["legal basis", { ...base, legalBasis: "contract" }],
  ["dataset", { ...base, datasetId: "facility_access" }],
  ["not enrolled", { ...base, consent: { state: "not_enrolled" } }],
  ["withdrawn", { ...base, consent: { state: "withdrawn" } }],
  ["expired", { ...base, consent: { state: "expired" } }],
  ["missing", { ...base, consent: { state: "missing" } }],
  ["unknown consent state", { ...base, consent: { state: "revoked" } }],
  ["consent without a state", { ...base, consent: {} }],
  // Look-alike spellings: the embedded decider folds them before the scope check, and OPA gets the folded text.
  ["out of scope dataset in Cyrillic letters", { ...base, datasetId: "pоlice_records" }],
  ["out of scope title in Greek letters", { ...base, purpose: { ...purpose, title: "ροlice desk" } }],
  ["out of scope code with an invisible character", { ...base, purpose: { ...purpose, code: "pol​ice_lookup" } }],
  ["out of scope title in full-width letters", { ...base, purpose: { ...purpose, title: "Ｐｏｌｉｃｅ desk" } }],
  ["two refusals: inactive and withdrawn", { ...base, purpose: { ...purpose, active: false }, consent: { state: "withdrawn" } }],
];

function viaOpa(input: unknown): { allow: boolean; code: string | null } {
  const run = spawnSync(opa, ["eval", "--format", "json", "--stdin-input", "--data", bundle, "data.eidetic.authorize"], {
    input: JSON.stringify(input),
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(run.stderr);
  const value = JSON.parse(run.stdout).result[0].expressions[0].value as { allow: boolean; code?: string };
  return { allow: value.allow, code: value.code ?? null };
}

describe.skipIf(!available)("OPA bundle parity", () => {
  it.each(cases)("%s", (_name, input) => {
    const embedded = authorizeSearch(input as PolicyInput);
    expect(viaOpa(opaInput(input as PolicyInput))).toEqual({ allow: embedded.allow, code: embedded.allow ? null : embedded.code });
  });
});
