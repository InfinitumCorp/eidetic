// © Infinitum Corporation®. All rights reserved.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { BiometricStore } from "./index.js";

/** "EIDS1": a sealed template file, format 1. */
const MAGIC = Buffer.from("EIDS1", "ascii");
const KEY_ID_BYTES = 8;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + KEY_ID_BYTES + IV_BYTES + TAG_BYTES;

export interface TemplateSealing {
  /** The key new templates are sealed with: 32 bytes for AES-256-GCM. */
  key: Uint8Array;
  /** Earlier keys, still accepted for reading templates sealed before a rotation. */
  previousKeys?: Uint8Array[];
  /**
   * Read template files written before sealing was turned on. Demo mode only: in production an unsealed file is
   * refused, so nobody can plant a template in the store without the key.
   */
  allowPlaintext?: boolean;
}

/** The first 8 bytes of SHA-256 over the key. Names the key in each file without revealing it. */
export function templateKeyId(key: Uint8Array): string {
  return createHash("sha256").update(key).digest().subarray(0, KEY_ID_BYTES).toString("hex");
}

/** Parse a sealing key given as base64 (as `openssl rand -base64 32` prints it). */
export function parseTemplateKey(value: string, name = "TEMPLATE_SEALING_KEY"): Buffer {
  const trimmed = value.trim();
  const bytes = /^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) ? Buffer.from(trimmed, "base64") : Buffer.alloc(0);
  if (bytes.length !== 32) throw new Error(`${name} must be 32 random bytes in base64. Make one with: openssl rand -base64 32`);
  return bytes;
}

/**
 * Seals every template with AES-256-GCM before it reaches the store underneath, and opens it on the way back. The
 * template's own key path is the authenticated data, so a sealed file copied onto another person's path does not
 * open: it cannot be used to make one person match as another. A file that fails to open is refused (fail closed).
 */
export class SealedBiometricStore implements BiometricStore {
  private readonly current: { id: Buffer; key: Buffer };
  private readonly keys: Map<string, Buffer>;

  constructor(
    private readonly inner: BiometricStore,
    private readonly sealing: TemplateSealing,
  ) {
    const all = [sealing.key, ...(sealing.previousKeys ?? [])].map((key) => Buffer.from(key));
    for (const key of all) {
      if (key.length !== 32) throw new Error("A template sealing key must be 32 bytes.");
    }
    this.current = { id: Buffer.from(templateKeyId(all[0]), "hex"), key: all[0] };
    this.keys = new Map(all.map((key) => [templateKeyId(key), key]));
  }

  /** Key id of the key new templates are sealed with. */
  get keyId(): string {
    return this.current.id.toString("hex");
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    await this.inner.put(key, this.seal(key, bytes));
  }

  async get(key: string): Promise<Uint8Array> {
    return this.open(key, await this.inner.get(key));
  }

  delete(key: string): Promise<void> {
    return this.inner.delete(key);
  }

  has(key: string): Promise<boolean | null> {
    return this.inner.has ? this.inner.has(key) : Promise.resolve(null);
  }

  /** Whether a stored file is sealed, and with which key. For re-sealing after a key rotation. */
  async describe(key: string): Promise<{ sealed: false } | { sealed: true; keyId: string; current: boolean }> {
    const raw = Buffer.from(await this.inner.get(key));
    if (!isSealed(raw)) return { sealed: false };
    assertWhole(raw);
    const keyId = raw.subarray(MAGIC.length, MAGIC.length + KEY_ID_BYTES).toString("hex");
    return { sealed: true, keyId, current: keyId === this.keyId };
  }

  /** Read a template and write it back under the current key. Returns false when it already was. */
  async reseal(key: string): Promise<boolean> {
    const state = await this.describe(key);
    if (state.sealed && state.current) return false;
    await this.put(key, await this.get(key));
    return true;
  }

  private seal(key: string, bytes: Uint8Array): Buffer {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.current.key, iv);
    cipher.setAAD(Buffer.from(key, "utf8"));
    const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
    return Buffer.concat([MAGIC, this.current.id, iv, cipher.getAuthTag(), body]);
  }

  private open(key: string, stored: Uint8Array): Uint8Array {
    const raw = Buffer.from(stored);
    if (!isSealed(raw)) {
      if (this.sealing.allowPlaintext) return raw;
      throw new Error("template is not sealed");
    }
    assertWhole(raw);
    let offset = MAGIC.length;
    const keyId = raw.subarray(offset, (offset += KEY_ID_BYTES)).toString("hex");
    const iv = raw.subarray(offset, (offset += IV_BYTES));
    const tag = raw.subarray(offset, (offset += TAG_BYTES));
    const secret = this.keys.get(keyId);
    if (!secret) throw new Error("template sealed with a key this process does not hold");
    try {
      const decipher = createDecipheriv("aes-256-gcm", secret, iv);
      decipher.setAAD(Buffer.from(key, "utf8"));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(raw.subarray(offset)), decipher.final()]);
    } catch {
      throw new Error("template seal did not verify");
    }
  }
}

/**
 * Whether a stored file carries the sealed-file marker. A file cut short after the marker still counts as sealed
 * (and is then refused by assertWhole): treating it as an old unsealed file would, in demo mode, read the broken bytes
 * as a template and re-seal them as if they were good.
 */
function isSealed(raw: Buffer): boolean {
  return raw.length >= MAGIC.length && raw.subarray(0, MAGIC.length).equals(MAGIC);
}

function assertWhole(raw: Buffer): void {
  if (raw.length < HEADER_BYTES) throw new Error("template seal is truncated");
}
