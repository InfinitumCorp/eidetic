// © Infinitum Corporation®. All rights reserved.

import { openGcm, sealGcm } from "@eidetic/crypto";
import type { MasterKeys } from "../crypto/master-key.js";

const INF5_MAGIC = Buffer.from([0x49, 0x4e, 0x46, 0x35]); // "INF5"
/** A GCM envelope is at least header(8) + salt(32) + nonce(12) + tag(16) bytes. */
const MIN_ENVELOPE_BYTES = 8 + 32 + 12 + 16;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * inf512-v1 sealing for text columns that hold person data at rest.
 *
 * The envelope is stored base64-encoded in the same TEXT column, so no schema migration is needed:
 * plaintext rows and INF5 envelopes live side by side. Plaintext passes through on read unchanged —
 * that is the migration path; the next write of the row stores it sealed. A wrong key or a tampered
 * column fails closed instead of handing back another person's data.
 *
 * Deliberately not sealed here: columns used for lookup or uniqueness (CIDs, token hashes, store keys,
 * receipt hashes, purpose codes) stay searchable; the audit chain keeps its own integrity model.
 */
export class RecordFieldCipher {
  /** id of the master new values are sealed with: the first 8 bytes of the key material itself. */
  readonly keyId: string;

  constructor(private readonly keys: MasterKeys) {
    if (!keys.current || keys.current.length !== 64) throw new Error("an inf512 master key must be 64 bytes");
    for (const key of [keys.current, ...keys.previous]) {
      if (key.length !== 64) throw new Error("an inf512 master key must be 64 bytes");
    }
    this.keyId = Buffer.from(keys.current.subarray(0, 8)).toString("hex");
  }

  /** Seals on write. Deterministic only when a fixed salt/nonce is passed; writes normally use fresh ones. */
  seal(column: string, rowId: string, value: string, opts: { salt?: Uint8Array; nonce?: Uint8Array } = {}): string {
    const info = infoFor(column, rowId);
    const env = sealGcm(this.keys.current, info, new TextEncoder().encode(value), opts);
    return Buffer.from(env).toString("base64");
  }

  /**
   * Opens on read. Anything that does not parse as one of our envelopes comes back exactly as stored,
   * so data written before sealing existed keeps working until it is rewritten.
   */
  open(column: string, rowId: string, stored: string): string {
    const env = decodeEnvelope(stored);
    if (!env) return stored;
    let lastError: unknown;
    try {
      return plain(openGcm(this.keys.current, infoFor(column, rowId), env));
    } catch (error) {
      lastError = error;
    }
    for (const key of this.keys.previous) {
      try {
        return plain(openGcm(key, infoFor(column, rowId), env));
      } catch {
        // Try the next earlier master; a rotation re-wraps each row under the current one on its next write.
      }
    }
    throw new Error(`inf512: cannot open ${column} seal (wrong master, tampered column, or moved row): ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }
}

/**
 * Recognises an inf512-v1 GCM envelope among stored strings: clean base64 that decodes to the frozen
 * 8-byte header. Plaintext notes do not match (they either fail the base64 shape or decode to other
 * bytes). As upstream warns about `migrateToGcm`, only call this on data you know may be ours.
 */
function decodeEnvelope(stored: string): Uint8Array | null {
  const trimmed = stored.trim();
  if (trimmed.length === 0 || !BASE64_RE.test(trimmed)) return null;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(trimmed, "base64");
  } catch {
    return null;
  }
  if (bytes.length < MIN_ENVELOPE_BYTES) return null;
  if (!bytes.subarray(0, INF5_MAGIC.length).equals(INF5_MAGIC)) return null;
  if (bytes[4] !== 1 || bytes[5] !== 1 /* GCM */ || bytes[6] !== 1 || bytes[7] !== 0) return null;
  return new Uint8Array(bytes);
}

function plain(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/** info binds product, column, and row so a sealed field moved to another row or column refuses to open. */
export function infoFor(column: string, rowId: string): string {
  for (const part of [column, rowId]) {
    if (part.includes("|")) throw new Error("info components must not contain '|'");
  }
  return `inf512-v1|eidetic|${column}|${rowId}`;
}
