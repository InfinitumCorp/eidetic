// © Infinitum Corporation®. All rights reserved.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, describe, expect, it } from "vitest";
import { verifyKeycloakAccessToken } from "./keycloak-jwt.js";

const issuer = "https://idp.example/realms/eidetic";
const audience = "eidetic-api";

async function fixture() {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = await exportJWK(publicKey);
  jwk.kid = "test-key";
  jwk.alg = "RS256";
  jwk.use = "sig";
  const other = await generateKeyPair("RS256", { extractable: true });
  return { privateKey, otherKey: other.privateKey, jwks: { keys: [jwk] } };
}

async function token(key: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"], claims: Record<string, unknown>, exp = "2m") {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject("user-1")
    .setIssuedAt()
    .setExpirationTime(exp)
    .sign(key);
}

describe("Keycloak JWT verification", () => {
  it("accepts a token signed by the test JWKS and rejects bad signature, issuer, audience, and expiry", async () => {
    const { privateKey, otherKey, jwks } = await fixture();
    const accepted = await verifyKeycloakAccessToken(
      await token(privateKey, { realm_access: { roles: ["eidetic-reviewer"] } }),
      { issuer, audience, jwks },
    );
    expect(accepted).toEqual({ role: "reviewer", subject: "user-1" });

    expect(await verifyKeycloakAccessToken(await token(otherKey, { realm_access: { roles: ["eidetic-reviewer"] } }), { issuer, audience, jwks })).toBeNull();
    expect(
      await verifyKeycloakAccessToken(await token(privateKey, { realm_access: { roles: ["eidetic-reviewer"] } }), {
        issuer: "https://idp.example/realms/other",
        audience,
        jwks,
      }),
    ).toBeNull();
    expect(
      await verifyKeycloakAccessToken(await token(privateKey, { realm_access: { roles: ["eidetic-reviewer"] } }), {
        issuer,
        audience: "another-app",
        jwks,
      }),
    ).toBeNull();
    expect(await verifyKeycloakAccessToken(await token(privateKey, { realm_access: { roles: ["eidetic-reviewer"] } }, "-1m"), { issuer, audience, jwks })).toBeNull();
    expect(await verifyKeycloakAccessToken(await token(privateKey, { realm_access: { roles: ["eidetic-admin", "eidetic-operator"] } }), { issuer, audience, jwks })).toBeNull();
    expect(await verifyKeycloakAccessToken("not-a-jwt", { issuer, audience, jwks })).toBeNull();
  });

  it("refuses tokens with no subject, malformed realm roles or a disallowed algorithm", async () => {
    const { privateKey, jwks } = await fixture();
    const opts = { issuer, audience, jwks };
    const reviewer = { realm_access: { roles: ["eidetic-reviewer"] } };

    const noSub = await new SignJWT(reviewer)
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(issuer).setAudience(audience).setExpirationTime("2m").sign(privateKey);
    expect(await verifyKeycloakAccessToken(noSub, opts)).toBeNull();

    const emptySub = await new SignJWT(reviewer)
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(issuer).setAudience(audience).setSubject("").setExpirationTime("2m").sign(privateKey);
    expect(await verifyKeycloakAccessToken(emptySub, opts)).toBeNull();

    expect(await verifyKeycloakAccessToken(await token(privateKey, {}), opts)).toBeNull();
    expect(await verifyKeycloakAccessToken(await token(privateKey, { realm_access: { roles: "eidetic-reviewer" } }), opts)).toBeNull();
    expect(await verifyKeycloakAccessToken(await token(privateKey, { realm_access: { roles: [42, null] } }), opts)).toBeNull();
    // Non-string entries are dropped, so the one valid role still maps.
    expect(await verifyKeycloakAccessToken(await token(privateKey, { realm_access: { roles: [42, "eidetic-reviewer"] } }), opts))
      .toEqual({ role: "reviewer", subject: "user-1" });

    const hs = await new SignJWT(reviewer)
      .setProtectedHeader({ alg: "HS256", kid: "test-key" })
      .setIssuer(issuer).setAudience(audience).setSubject("user-1").setExpirationTime("2m")
      .sign(new TextEncoder().encode("0123456789abcdef0123456789abcdef"));
    expect(await verifyKeycloakAccessToken(hs, opts)).toBeNull();
  });

  describe("from the realm's key set URL", () => {
    const servers: Server[] = [];
    async function serve(status: number, body: string): Promise<string> {
      const server = createServer((_req, res) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body);
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}/certs`;
    }
    afterAll(async () => {
      await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    });

    it("accepts a good token and refuses a token signed by another key", async () => {
      const { privateKey, otherKey, jwks: keys } = await fixture();
      const jwks = await serve(200, JSON.stringify(keys));
      const claims = { realm_access: { roles: ["eidetic-auditor"] } };
      expect(await verifyKeycloakAccessToken(await token(privateKey, claims), { issuer, audience, jwks })).toEqual({ role: "auditor", subject: "user-1" });
      expect(await verifyKeycloakAccessToken(await token(otherKey, claims), { issuer, audience, jwks })).toBeNull();
      expect(await verifyKeycloakAccessToken(await token(privateKey, claims, "-1m"), { issuer, audience, jwks })).toBeNull();
    });

    it("is unavailable, not a refusal, when the key set cannot be had", async () => {
      const { privateKey } = await fixture();
      const good = await token(privateKey, { realm_access: { roles: ["eidetic-reviewer"] } });
      const failing = await serve(503, "{}");
      const blockPage = await serve(200, "<html>blocked</html>");
      const notKeys = await serve(200, JSON.stringify({ keys: "none" }));
      const closed = await serve(200, "{}");
      await new Promise((resolve) => servers.pop()!.close(resolve));
      for (const jwks of [failing, blockPage, notKeys, closed]) {
        expect(await verifyKeycloakAccessToken(good, { issuer, audience, jwks })).toEqual({ unavailable: true });
      }
      // A token that is not a JWT is refused before any key is needed.
      expect(await verifyKeycloakAccessToken("not-a-jwt", { issuer, audience, jwks: failing })).toBeNull();
    });
  });
});
