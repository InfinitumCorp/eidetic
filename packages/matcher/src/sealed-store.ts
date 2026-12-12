// © Infinitum Corporation®. All rights reserved.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { openGcm, sealGcm } from "@eidetic/crypto";
import type { BiometricStore } from "./index.js";

/** "EIDS1": a sealed template file, format 1 (legacy; kept so existing stores keep opening). */
const MAGIC = Buffer.from("EIDS1", "ascii");
const KEY_ID_BYTES = 8;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + KEY_ID_BYTES + IV_BYTES + TAG_BYTES;

/** "INF5" and a version-1 GCM envelope's fixed lengths: header(8) salt(32) nonce(12) tag(16). */
const INF5_MAGIC = Buffer.from([0x49, 0x4e, 0x46, 0x35]);
const INF5_MIN_BYTES = 8 + 32 + 12 + 16;
export const INF512_PRODUCT = "eidetic";
export const INF512_PURPOSE_TEMPLATE = "template";

/**
 * The info string every template envelope is bound to: product|purpose|store key. A sealed file copied
 * onto another person's path does not open under that path's info — matching as someone else stays
 * impossible. The store key is the record id the work definition binds into the info string.
 */
export function templateInfo(key: string): string {
  return `inf512-v1|${INF512_PRODUCT}|${INF512_PURPOSE_TEMPLATE}|${key}`;
}

export interface TemplateSealing {
  /**
   * The master new templates are sealed with: 64 bytes of inf512-v1 key material. (32-byte keys from
   * before inf512 are accepted for legacy operation but only used for reading, never for new writes.)
   */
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

/**
 * Parse a sealing key given as base64 (as `openssl rand -base64 64` prints it, wrapped across lines) or 128 hex
 * chars. All whitespace is ignored, so a key file written straight from openssl loads.
 */
export function parseTemplateKey(value: string, name = "TEMPLATE_SEALING_KEY"): Buffer {
  const trimmed = value.replace(/\s+/g, "");
  let bytes = Buffer.alloc(0);
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, "base64");
    if (decoded.length === 32 || decoded.length === 64) bytes = decoded;
  }
  if (bytes.length === 0 && /^[0-9a-fA-F]{128}$/.test(trimmed)) bytes = Buffer.from(trimmed, "hex");
  if (bytes.length !== 32 && bytes.length !== 64) {
    throw new Error(
      `${name} must be 64 random bytes (inf512-v1; base64 or hex). Legacy 32-byte keys still read. Make one with: openssl rand -base64 64`,
    );
  }
  return bytes;
}

/**
 * Seals every template with AES-256-GCM before it reaches the store underneath, and opens it on the way back.
 *
 * New seals use the frozen inf512-v1 envelope (`INF5|1|1|1|0 | salt | nonce | ct | tag`) under a 512-bit
 * master, subkey derived per file with HKDF-SHA-512 and the store key bound into the info string.
 * Files sealed in the old house format ("EIDS1") still open, and `reseal` migrates them to inf512-v1.
 * The template's own key path is the authenticated data, so a sealed file copied onto another person's path does not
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
      if (key.length !== 32 && key.length !== 64) throw new Error("A template sealing key must be 32 or 64 bytes.");
    }
    this.current = { id: Buffer.from(templateKeyId(all[0]), "hex"), key: all[0] };
    this.keys = new Map(all.map((key) => [templateKeyId(key), key]));
  }

  /** Key id of the key new templates are sealed with. */
  get keyId(): string {
    return this.current.id.toString("hex");
  }

  async put(key: string, bytes: Uint8Array, forceInf512 = false): Promise<void> {
    void forceInf512; // kept for API compatibility: a 64-byte master always writes inf512-v1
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

  /** Whether a stored file is sealed, and with which format and key. For re-sealing after a key rotation. */
  async describe(
    key: string,
  ): Promise<{ sealed: false } | { sealed: true; keyId: string; current: boolean; format: "inf512-v1" | "legacy" }> {
    const raw = Buffer.from(await this.inner.get(key));
    const parsed = isSealed(raw);
    if (!parsed) return { sealed: false };
    // Being in the current format says nothing about which key sealed the file: a template sealed under an
    // earlier key is in the current format too, so both formats identify the key. An inf512 envelope does not
    // carry a key id, so it is identified by trying the keys this process holds.
    if (parsed === "inf512") {
      const sealedWith = this.matchInf512Key(key, raw);
      const current = sealedWith === this.keyId;
      return { sealed: true, keyId: sealedWith ?? this.keyId, current, format: "inf512-v1" };
    }
    assertWhole(raw);
    const keyId = raw.subarray(MAGIC.length, MAGIC.length + KEY_ID_BYTES).toString("hex");
    return { sealed: true, keyId, current: keyId === this.keyId, format: "legacy" };
  }

  /** Read a template and write it back under the current key. Returns false when it already was. */
  async reseal(key: string): Promise<boolean> {
    const state = await this.describe(key);
    // A legacy-format file is re-sealed into inf512-v1 even when its key is already the current one.
    if (state.sealed && state.current && state.format === "inf512-v1") return false;
    await this.put(key, await this.get(key), true);
    return true;
  }

  /** Which of this process's keys opens an inf512 envelope, or undefined when none does. */
  private matchInf512Key(key: string, raw: Buffer): string | undefined {
    for (const [keyId, secret] of this.keys) {
      try {
        openGcm(secret, templateInfo(key), new Uint8Array(raw));
        return keyId;
      } catch {
        // try the next key
      }
    }
    return undefined;
  }

  private seal(key: string, bytes: Uint8Array): Buffer {
    // A reseal always writes the frozen format when this process holds a 64-byte master, so it converts instead
    // of re-encrypting in place. A 32-byte key cannot produce an inf512 envelope.
    if (this.current.key.length === 64) {
      // inf512-v1: fresh 32-byte salt per file derives a fresh AES-256 subkey, so no two files share one.
      const env = sealGcm(this.current.key, templateInfo(key), new Uint8Array(bytes));
      return Buffer.concat([INF5_MAGIC, Buffer.from(env.subarray(4))]);
    }
    // Legacy 32-byte path, unchanged behaviour for deployments not yet holding a 64-byte master.
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.current.key, iv);
    cipher.setAAD(Buffer.from(key, "utf8"));
    const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
    return Buffer.concat([MAGIC, this.current.id, iv, cipher.getAuthTag(), body]);
  }

  private open(key: string, stored: Uint8Array): Uint8Array {
    const raw = Buffer.from(stored);
    const kind = isSealed(raw);
    if (!kind) {
      if (this.sealing.allowPlaintext) return raw;
      throw new Error("template is not sealed");
    }
    if (kind === "inf512") {
      // An inf512 envelope carries no key id, so after a rotation a template sealed under an earlier master is
      // opened by trying the current key first, then the previous ones. Every key failing is fail closed.
      for (const secret of [this.current.key, ...[...this.keys.values()].filter((k) => k !== this.current.key)]) {
        if (secret.length !== 64) continue;
        try {
          return new Uint8Array(openGcm(secret, templateInfo(key), new Uint8Array(raw)));
        } catch {
          // try the next key
        }
      }
      throw new Error("template seal did not verify");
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
 * Whether a stored file carries a sealed-file marker. A legacy file cut short after the marker still counts as sealed
 * (and is then refused by assertWhole): treating it as an old unsealed file would, in demo mode, read the broken bytes
 * as a template and re-seal them as if they were good.
 */
function isSealed(raw: Buffer): false | "inf512" | "legacy" {
  if (raw.length >= INF5_MIN_BYTES && raw.subarray(0, INF5_MAGIC.length).equals(INF5_MAGIC)) {
    // Version 1, alg GCM, HKDF-SHA-512, flags 0 — the frozen header.
    if (raw[4] === 1 && raw[5] === 1 && raw[6] === 1 && raw[7] === 0) return "inf512";
  }
  return raw.length >= MAGIC.length && raw.subarray(0, MAGIC.length).equals(MAGIC) ? "legacy" : false;
}

function assertWhole(raw: Buffer): void {
  if (raw.length < HEADER_BYTES) throw new Error("template seal is truncated");
}
