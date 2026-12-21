// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { OUT_OF_SCOPE_PATTERN, type Actor, type PurposeDefinition } from "@eidetic/contracts";
import { MIL_PURPOSES } from "@eidetic/mil";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  OpaPolicyDecider,
  attachGeoRoutingAnnotation,
  authorizeSearch,
  mapKeycloakRoles,
  mapVerifiedKeycloakClaims,
  type PolicyInput,
} from "./index.js";

const operator: Actor = { id: "actor-operator", displayName: "Mira Calder", role: "operator" };
const admin: Actor = { id: "actor-admin", displayName: "Idris Hale", role: "admin" };

const purpose: PurposeDefinition = {
  code: "record_reconciliation",
  title: "Record reconciliation",
  description: "Consented workforce reconciliation.",
  edition: "business",
  legalBases: ["consent", "contract"],
  datasetIds: ["workforce_records"],
  allowedRoles: ["operator"],
  active: true,
};

function input(overrides: Partial<PolicyInput> = {}): PolicyInput {
  return {
    actor: operator,
    purpose,
    legalBasis: "consent",
    datasetId: "workforce_records",
    edition: "business",
    milEnabled: false,
    ...overrides,
  };
}

describe("geo routing annotation", () => {
  it("leaves the decision object unchanged when geo routing is off", () => {
    const decision = authorizeSearch(input());
    expect(attachGeoRoutingAnnotation(decision, null)).toBe(decision);
    const noted = attachGeoRoutingAnnotation(decision, {
      countryCode: "US",
      categories: ["example"],
      usedForIdentityMatch: false,
    });
    expect(noted.allow).toBe(true);
    expect(noted.geoRouting).toEqual({ countryCode: "US", categories: ["example"], usedForIdentityMatch: false });
    expect(decision).toEqual({ allow: true });
  });
});

describe("authorizeSearch", () => {
  it("allows an operator with an approved purpose, basis, and dataset", () => {
    expect(authorizeSearch(input())).toEqual({ allow: true });
  });

  it("denies a missing purpose, the wrong role, basis, dataset, and edition", () => {
    expect(authorizeSearch(input({ purpose: null }))).toMatchObject({ code: "PURPOSE_UNKNOWN" });
    expect(authorizeSearch(input({ actor: admin }))).toMatchObject({ code: "ROLE_NOT_PERMITTED" });
    expect(authorizeSearch(input({ legalBasis: "legal_obligation" }))).toMatchObject({ code: "LEGAL_BASIS_REJECTED" });
    expect(authorizeSearch(input({ datasetId: "personal_memory" }))).toMatchObject({ code: "DATASET_OUT_OF_SCOPE" });
    expect(authorizeSearch(input({ edition: "civilian" }))).toMatchObject({ code: "EDITION_MISMATCH" });
  });

  it("denies MIL and out-of-scope purposes before a match could run", () => {
    expect(authorizeSearch(input({ edition: "mil" }))).toMatchObject({ code: "MIL_NOT_ENABLED" });
    expect(authorizeSearch(input({ edition: "mil", milEnabled: true }))).toMatchObject({ code: "EDITION_MISMATCH" });
    expect(authorizeSearch(input({ purpose: { ...purpose, code: "mass_camera_watch" } }))).toMatchObject({ code: "FORBIDDEN" });
    const identity = MIL_PURPOSES[0];
    expect(
      authorizeSearch(input({ edition: "mil", milEnabled: false, purpose: identity, datasetId: identity.datasetIds[0], legalBasis: "consent" })),
    ).toMatchObject({ code: "MIL_NOT_ENABLED" });
    expect(
      authorizeSearch(
        input({
          edition: "mil",
          milEnabled: true,
          purpose: identity,
          datasetId: identity.datasetIds[0],
          legalBasis: "consent",
          consent: { state: "granted" },
        }),
      ),
    ).toEqual({ allow: true });
    expect(
      authorizeSearch(
        input({
          edition: "mil",
          milEnabled: true,
          purpose: { ...identity, code: "covert_roster", title: "Covert roster" },
          datasetId: identity.datasetIds[0],
          legalBasis: "consent",
        }),
      ),
    ).toMatchObject({ code: "MIL_NOT_IMPLEMENTED" });
    expect(
      authorizeSearch(
        input({
          edition: "mil",
          milEnabled: true,
          purpose: { ...identity, title: "Personnel watchlist" },
          datasetId: identity.datasetIds[0],
          legalBasis: "consent",
        }),
      ),
    ).toMatchObject({ code: "FORBIDDEN" });
  });

  it("fails closed when OPA does not explicitly allow", async () => {
    const down = new OpaPolicyDecider("http://opa.invalid", () => Promise.reject(new Error("down")));
    await expect(down.decide(input())).resolves.toMatchObject({ allow: false, code: "POLICY_UNAVAILABLE" });
    const refuse = new OpaPolicyDecider(
      "http://opa.local",
      async () => new Response(JSON.stringify({ result: { allow: false } }), { status: 200 }),
    );
    await expect(refuse.decide(input())).resolves.toMatchObject({ allow: false });
  });

  it("maps a single Keycloak realm role and refuses dual roles", () => {
    expect(mapKeycloakRoles(["eidetic-reviewer"])).toBe("reviewer");
    expect(mapKeycloakRoles(["eidetic-admin", "eidetic-operator"])).toBeNull();
    expect(mapKeycloakRoles(["offline_access"])).toBeNull();
    // Names every object inherits are not roles, alone or beside a real one.
    expect(mapKeycloakRoles(["constructor"])).toBeNull();
    expect(mapKeycloakRoles(["toString"])).toBeNull();
    expect(mapKeycloakRoles(["__proto__"])).toBeNull();
    expect(mapKeycloakRoles(["eidetic-reviewer", "constructor"])).toBe("reviewer");
  });

  it("denies withdrawn consent inside the same gate as purpose", () => {
    expect(authorizeSearch(input({ consent: { state: "withdrawn" } }))).toMatchObject({
      allow: false,
      code: "CONSENT_WITHDRAWN",
    });
    expect(authorizeSearch(input({ consent: { state: "expired" } }))).toMatchObject({
      allow: false,
      code: "CONSENT_EXPIRED",
    });
    expect(authorizeSearch(input({ consent: { state: "missing" } }))).toMatchObject({ code: "CONSENT_REQUIRED" });
    expect(authorizeSearch(input({ consent: { state: "granted" } }))).toEqual({ allow: true });
  });

  it("accepts Keycloak claims only after issuer and expiry checks", () => {
    const issuer = "https://idp.example/realms/eidetic";
    expect(
      mapVerifiedKeycloakClaims(
        { iss: issuer, exp: 2_000, realm_access: { roles: ["eidetic-operator"] } },
        issuer,
        1_000,
      ),
    ).toBe("operator");
    expect(
      mapVerifiedKeycloakClaims(
        { iss: issuer, exp: 1, realm_access: { roles: ["eidetic-operator"] } },
        issuer,
        5_000,
      ),
    ).toBeNull();
    expect(mapVerifiedKeycloakClaims({ iss: "https://other", exp: 9_000, realm_access: { roles: ["eidetic-operator"] } }, issuer, 1_000)).toBeNull();
  });

  it("maps claims whose roles are not an array to no role instead of throwing", () => {
    for (const roles of ["eidetic-admin", { 0: "eidetic-admin" }, 7, null]) {
      const claims = { iss: "https://kc", exp: 9_000, realm_access: { roles } } as unknown as Parameters<typeof mapVerifiedKeycloakClaims>[0];
      expect(mapVerifiedKeycloakClaims(claims, "https://kc", 1_000)).toBeNull();
    }
  });

  it("never treats an unknown consent state as consent", () => {
    const revoked = authorizeSearch(input({ consent: { state: "revoked" } as unknown as PolicyInput["consent"] }));
    expect(revoked).toMatchObject({ allow: false, code: "CONSENT_REQUIRED" });
    expect(authorizeSearch(input({ consent: {} as unknown as PolicyInput["consent"] }))).toMatchObject({ allow: false, code: "CONSENT_REQUIRED" });
    expect(authorizeSearch(input({ consent: { state: "granted" } }))).toEqual({ allow: true });
  });

  it("denies expired consent with its own code, before a match could run", () => {
    expect(authorizeSearch(input({ consent: { state: "expired" } }))).toMatchObject({ allow: false, code: "CONSENT_EXPIRED" });
  });

  it("refuses law-enforcement, watchlist and defense purposes", () => {
    for (const title of ["Police watchlist", "Law enforcement lookup", "Army roster", "Ad targeting", "Defence contractor badge"]) {
      expect(authorizeSearch(input({ purpose: { ...purpose, title } }))).toMatchObject({ allow: false, code: "FORBIDDEN" });
    }
  });

  it("refuses border purposes and look-alike spellings of refused words", () => {
    // Cyrillic о and е, a zero-width space, and full-width letters.
    for (const title of ["Border crossing check", "Pоlice lookup", "Wеapon permits", "Sur​veillance feed", "Ｍｉｌｉｔａｒｙ roster"]) {
      expect(authorizeSearch(input({ purpose: { ...purpose, title } }))).toMatchObject({ allow: false, code: "FORBIDDEN" });
    }
    expect(authorizeSearch(input({ purpose: { ...purpose, title: "Сверка записей сотрудников" } }))).toEqual({ allow: true });
  });

  it("reads the refusal code OPA returns, and fails closed on a reply that is not JSON", async () => {
    const reply = (body: string) => () => Promise.resolve(new Response(body, { status: 200 }));
    const coded = new OpaPolicyDecider("http://opa.local", reply(JSON.stringify({ result: { allow: false, deny: ["CONSENT_EXPIRED"], code: "CONSENT_EXPIRED" } })));
    expect(await coded.decide(input())).toMatchObject({ allow: false, code: "CONSENT_EXPIRED" });
    const garbled = new OpaPolicyDecider("http://opa.local", reply("<html>proxy error</html>"));
    expect(await garbled.decide(input())).toMatchObject({ allow: false, code: "POLICY_UNAVAILABLE" });
  });

  it("fails closed, without throwing, on a JSON reply that is not a decision document", async () => {
    const reply = (body: string) => () => Promise.resolve(new Response(body, { status: 200 }));
    for (const body of ["null", "[]", "true", "42", JSON.stringify({ result: null }), JSON.stringify({ result: [{ allow: true }] })]) {
      const decider = new OpaPolicyDecider("http://opa.local", reply(body));
      const decision = await decider.decide(input());
      expect(decision.allow).toBe(false);
    }
    const nullBody = new OpaPolicyDecider("http://opa.local", reply("null"));
    expect(await nullBody.decide(input())).toMatchObject({ allow: false, code: "POLICY_UNAVAILABLE" });
  });

  it("replaces an empty or oversized OPA denial message with the standard refusal", async () => {
    const reply = (message: string) => () =>
      Promise.resolve(new Response(JSON.stringify({ result: { allow: false, code: "FORBIDDEN", message } }), { status: 200 }));
    for (const message of ["", "   ", "x".repeat(501)]) {
      const decision = await new OpaPolicyDecider("http://opa.local", reply(message)).decide(input());
      expect(decision).toEqual({ allow: false, code: "FORBIDDEN", message: "OPA did not allow this search. The match did not run." });
    }
    const kept = await new OpaPolicyDecider("http://opa.local", reply("Refused by the site policy.")).decide(input());
    expect(kept).toMatchObject({ message: "Refused by the site policy." });
  });

  it("releases the body of a refused OPA reply", async () => {
    let cancelled = false;
    const stream = new ReadableStream({ cancel: () => void (cancelled = true) });
    const decider = new OpaPolicyDecider("http://opa.local", () => Promise.resolve(new Response(stream, { status: 503 })));
    expect(await decider.decide(input())).toMatchObject({ allow: false, code: "POLICY_UNAVAILABLE" });
    expect(cancelled).toBe(true);
  });

  it("does not follow a redirect from OPA: the search fails closed", async () => {
    const seen: RequestInit[] = [];
    const redirecting = new OpaPolicyDecider("http://opa.local", (_url, init) => {
      seen.push(init ?? {});
      // What fetch does with redirect: "error" when the answer is a 3xx.
      return init?.redirect === "error"
        ? Promise.reject(new TypeError("fetch failed"))
        : Promise.resolve(new Response(JSON.stringify({ result: { allow: true } }), { status: 200 }));
    });
    expect(await redirecting.decide(input())).toMatchObject({ allow: false, code: "POLICY_UNAVAILABLE" });
    expect(seen[0]?.redirect).toBe("error");
  });

  it("keeps the Rego bundle aligned with the embedded denial order", () => {
    const rego = readFileSync(path.resolve(process.cwd(), "deploy/opa/eidetic.rego"), "utf8");
    const codes = ["MIL_NOT_ENABLED", "MIL_NOT_IMPLEMENTED", "PURPOSE_UNKNOWN", "FORBIDDEN", "CONSENT_WITHDRAWN", "CONSENT_EXPIRED", "CONSENT_REQUIRED"];
    let cursor = 0;
    for (const code of codes) {
      const at = rego.indexOf(code, cursor);
      expect(at).toBeGreaterThan(-1);
      cursor = at + code.length;
    }
  });

  it("refuses the same out-of-scope words in the Rego bundle as the embedded policy", () => {
    const rego = readFileSync(path.resolve(process.cwd(), "deploy/opa/eidetic.rego"), "utf8");
    const list = /out_of_scope := \[([^\]]*)\]/.exec(rego)?.[1] ?? "";
    const needles = [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(needles.join("|")).toBe(OUT_OF_SCOPE_PATTERN.source);
    const shipped = /mil_purposes := \{([^}]*)\}/.exec(rego)?.[1] ?? "";
    const codes = [...shipped.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(codes).toEqual(MIL_PURPOSES.map((purpose) => purpose.code));
    expect(OUT_OF_SCOPE_PATTERN.flags).toContain("i");
    expect(rego).toMatch(/contains\(lower\(field\), needle\)/);
  });
});

describe("OPA timeouts", () => {
  it("fails closed when OPA does not answer in time", async () => {
    const hang = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    const decider = new OpaPolicyDecider("http://opa.internal:8181", hang, 20);
    const decision = await decider.decide({} as never);
    expect(decision).toMatchObject({ allow: false, code: "POLICY_UNAVAILABLE" });
  });
});
