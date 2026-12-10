// © Infinitum Corporation®. All rights reserved.

import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { canonicalJson } from "@eidetic/contracts";

export interface CheckpointSigner {
  readonly algorithm: "ed25519";
  publicKeyPem(): Promise<string>;
  sign(message: Uint8Array): Promise<string>;
}

export function checkpointSigningBytes(checkpoint: {
  computedAt: string;
  leafCount: number;
  merkleRoot: string;
  throughSeq: number;
}): Uint8Array {
  return Buffer.from(
    canonicalJson({
      computedAt: checkpoint.computedAt,
      leafCount: checkpoint.leafCount,
      merkleRoot: checkpoint.merkleRoot,
      throughSeq: checkpoint.throughSeq,
    }),
  );
}

/** The Ed25519 public key in a PEM, or null when the text is not one (an RSA or EC key, a private key, garbage). */
export function ed25519PublicKey(publicKeyPem: string): KeyObject | null {
  try {
    const key = createPublicKey(publicKeyPem);
    return key.asymmetricKeyType === "ed25519" ? key : null;
  } catch {
    return null;
  }
}

export function verifyEd25519Signature(message: Uint8Array, signatureField: string, publicKey: string | KeyObject | null): boolean {
  if (typeof signatureField !== "string" || !signatureField.startsWith("ed25519:")) return false;
  // Checkpoints are Ed25519. With null as the algorithm Node would also verify an RSA or EC signature under an RSA
  // or EC key, so any other key type is refused instead of accepted as "ed25519".
  const key = typeof publicKey === "string" ? ed25519PublicKey(publicKey) : publicKey;
  if (!key || key.type !== "public" || key.asymmetricKeyType !== "ed25519") return false;
  try {
    const raw = Buffer.from(signatureField.slice("ed25519:".length), "base64url");
    return verify(null, message, key, raw);
  } catch {
    return false;
  }
}

export function createEphemeralEd25519Signer(): CheckpointSigner {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return signerFromKeys(privateKey, publicKey);
}

export function createEd25519SignerFromPem(pem: string): CheckpointSigner {
  const privateKey = createPrivateKey(pem);
  // An RSA or EC key would sign, but every checkpoint would fail verification as Ed25519.
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error(`The audit signing key must be an Ed25519 private key, not ${privateKey.asymmetricKeyType ?? "an unknown type"}.`);
  }
  return signerFromKeys(privateKey, createPublicKey(privateKey));
}

function signerFromKeys(privateKey: KeyObject, publicKey: KeyObject): CheckpointSigner {
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  return {
    algorithm: "ed25519",
    publicKeyPem: () => Promise.resolve(publicKeyPem),
    sign(message: Uint8Array) {
      const raw = sign(null, message, privateKey);
      return Promise.resolve(`ed25519:${Buffer.from(raw).toString("base64url")}`);
    },
  };
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** DER prefix of an Ed25519 SubjectPublicKeyInfo; the 32 raw key bytes follow it. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * The transit key's public key as PEM. Vault and OpenBao return an Ed25519 public key as the base64 of its 32 raw
 * bytes (ECDSA and RSA keys come as PEM), so both forms are read. Anything that is not an Ed25519 key is refused.
 */
export function transitPublicKeyPem(value: string | undefined): string | null {
  const text = value?.trim();
  if (!text) return null;
  try {
    let key: KeyObject;
    if (text.includes("BEGIN PUBLIC KEY")) {
      key = createPublicKey(text);
    } else {
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
      const raw = Buffer.from(text, "base64");
      if (raw.length !== 32) return null;
      key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: "der", type: "spki" });
    }
    if (key.asymmetricKeyType !== "ed25519") return null;
    return key.export({ type: "spki", format: "pem" }).toString();
  } catch {
    return null;
  }
}

/**
 * OpenBao Transit signer. OpenBao is the MPL-2.0 open-source fork of Vault.
 * The transit key must be type=ed25519. Verifiers keep only the public key.
 *
 * The log is verified against one public key, so every checkpoint is signed with one key version: `keyVersion`
 * when set (OPENBAO_TRANSIT_KEY_VERSION), otherwise the latest version when the process first asks. Each sign call
 * names that version, so a rotation in OpenBao cannot switch a running process to a key its verify does not use.
 * Do not rotate the transit key under a live log; if it was rotated, pin the version the log was signed with.
 */
export function createOpenBaoTransitSigner(options: {
  address: string;
  token: string;
  keyName: string;
  keyVersion?: number;
  fetchImpl?: FetchLike;
  /**
   * How long one OpenBao call may take. Signing runs inside the audit append, which holds the log's lock, so a hung
   * OpenBao would otherwise stall every write. A timed-out sign fails that change; nothing is written.
   */
  timeoutMs?: number;
}): CheckpointSigner {
  // The name goes into the request path: a slash, "..", "?" or "#" would send the token to another OpenBao endpoint.
  if (!isTransitKeyName(options.keyName)) {
    throw new Error("The OpenBao transit key name may use only letters, digits, '-', '_' and '.', and must not start with '.'.");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = options.address.replace(/\/$/, "");
  let cachedPem: string | null = null;
  let pinnedVersion: number | null = null;
  const signer: CheckpointSigner = {
    algorithm: "ed25519",
    async publicKeyPem() {
      if (cachedPem) return cachedPem;
      const response = await fetchImpl(`${base}/v1/transit/keys/${options.keyName}`, {
        headers: { "X-Vault-Token": options.token },
        // Never follow a redirect: fetch keeps custom headers such as X-Vault-Token when it follows one to another host.
        redirect: "error",
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error("OpenBao transit key lookup failed. The checkpoint was not signed.");
      }
      const body = (await readJson(response, "OpenBao transit key lookup")) as {
        data?: { type?: string; latest_version?: unknown; keys?: Record<string, { public_key?: string }> };
      };
      if (body.data?.type && body.data.type !== "ed25519") {
        throw new Error("OpenBao transit key must be type ed25519. HMAC keys are not accepted.");
      }
      const latest = body.data?.latest_version;
      if (options.keyVersion === undefined && latest !== undefined && !(Number.isSafeInteger(latest) && (latest as number) >= 1)) {
        // A string or fraction here would be sent back as key_version and never match the "vault:vN" prefix.
        throw new Error("OpenBao returned an unexpected transit key version. The checkpoint was not signed.");
      }
      const version = options.keyVersion ?? (latest as number | undefined) ?? 1;
      const pem = transitPublicKeyPem(body.data?.keys?.[String(version)]?.public_key);
      if (!pem) {
        throw new Error(`OpenBao transit key did not include an Ed25519 public key for version ${version}.`);
      }
      cachedPem = pem;
      pinnedVersion = version;
      return pem;
    },
    async sign(message: Uint8Array) {
      // Resolve the version first, so the signature always matches the public key verify uses.
      const publicKeyPem = await signer.publicKeyPem();
      const response = await fetchImpl(`${base}/v1/transit/sign/${options.keyName}`, {
        method: "POST",
        headers: { "X-Vault-Token": options.token, "content-type": "application/json" },
        body: JSON.stringify({ input: Buffer.from(message).toString("base64"), key_version: pinnedVersion }),
        redirect: "error",
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error("OpenBao transit sign failed. The checkpoint was not written.");
      }
      const body = (await readJson(response, "OpenBao transit sign")) as { data?: { signature?: unknown } };
      const vaultSignature = typeof body.data?.signature === "string" ? body.data.signature : "";
      const parts = vaultSignature.split(":");
      if (parts.length !== 3 || parts[0] !== "vault" || !parts[2]) {
        throw new Error("OpenBao returned an unexpected transit signature.");
      }
      if (parts[1] !== `v${pinnedVersion}`) {
        throw new Error(`OpenBao signed with key ${parts[1]}, not v${pinnedVersion}. The checkpoint was not written.`);
      }
      const signature = `ed25519:${Buffer.from(parts[2], "base64").toString("base64url")}`;
      // A signature that does not verify would only be found at the next audit verify, as a broken log. Refuse it now.
      if (!verifyEd25519Signature(message, signature, publicKeyPem)) {
        throw new Error("OpenBao returned a signature that does not verify against the transit public key. The checkpoint was not written.");
      }
      return signature;
    },
  };
  return signer;
}

/** OpenBao transit key names as this API accepts them: no path separators, query or fragment characters. */
export function isTransitKeyName(value: string): boolean {
  return /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(value);
}

async function readJson(response: Response, what: string): Promise<{ data?: unknown } & Record<string, unknown>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    // A timeout while reading the body stays a TimeoutError; anything else is a body that is not JSON.
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) throw error;
    throw new Error(`${what} returned a body that is not JSON. The checkpoint was not written.`);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error(`${what} returned an unexpected body. The checkpoint was not written.`);
  }
  return body as { data?: unknown } & Record<string, unknown>;
}
