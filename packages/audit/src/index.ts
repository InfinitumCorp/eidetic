// © Infinitum Corporation®. All rights reserved.

import {
  canonicalJson,
  sealAttestation,
  sha256Hex,
  type AuditAttestation,
} from "@eidetic/contracts";
import {
  checkpointSigningBytes,
  createEphemeralEd25519Signer,
  ed25519PublicKey,
  verifyEd25519Signature,
  type CheckpointSigner,
} from "./signer.js";

export {
  checkpointSigningBytes,
  createEd25519SignerFromPem,
  createEphemeralEd25519Signer,
  createOpenBaoTransitSigner,
  isTransitKeyName,
  verifyEd25519Signature,
  type CheckpointSigner,
} from "./signer.js";

export const GENESIS = "0".repeat(64);

export type AuditAction =
  | "enroll"
  | "withdraw"
  | "erase"
  | "search"
  | "review"
  | "purpose_upsert"
  | "bias_evaluation"
  | "subject_access"
  | "consent_lapsed"
  | "consent_renewed"
  | "audit_export"
  | "assistant_call"
  | "settings_change";

export interface AuditEntry {
  seq: number;
  recordedAt: string;
  actorId: string;
  action: AuditAction;
  attestation: AuditAttestation;
  payloadHash: string;
  prevHash: string;
  hash: string;
}

export interface MerkleCheckpoint {
  throughSeq: number;
  leafCount: number;
  merkleRoot: string;
  computedAt: string;
  signature: string;
}

export interface AuditAppendContext {
  /** The head of the chain. Only its seq and hash are needed, so a store may load just those columns. */
  last: Pick<AuditEntry, "seq" | "hash"> | null;
  nextSeq: number;
  /**
   * The Merkle frontier stored with the head's checkpoint, so the next root costs a few hashes instead of a read of
   * the whole log. Used only when it covers exactly the entries before `nextSeq`; otherwise `hashes` is needed.
   */
  frontier?: MerkleFrontier | null;
  /** Every entry hash, oldest first. Optional when `frontier` covers the log. */
  hashes?: string[];
}

/** The state of a MerkleAccumulator: the leaf count and one perfect-subtree root per set bit of it. */
export interface MerkleFrontier {
  size: number;
  nodes: Array<string | null>;
}

/** What a store's append receives back from the log: the entry, its signed checkpoint and the frontier after it. */
export interface AuditAppendResult {
  entry: AuditEntry;
  checkpoint: MerkleCheckpoint;
  frontier: MerkleFrontier;
}

/** One page of the log, newest first. `beforeSeq` continues from the previous page's last entry. */
export interface AuditPageQuery {
  limit: number;
  beforeSeq?: number;
  action?: string;
}

export interface AuditPage {
  entries: AuditEntry[];
  /** Pass as `beforeSeq` for the next, older page. Null when this page reached the start of the log. */
  nextBefore: number | null;
}

export function pageEntries(all: AuditEntry[], query: AuditPageQuery): AuditPage {
  const matching = all
    .filter((entry) => (query.beforeSeq === undefined || entry.seq < query.beforeSeq) && (!query.action || entry.action === query.action))
    .sort((a, b) => b.seq - a.seq);
  const entries = matching.slice(0, query.limit);
  return { entries, nextBefore: matching.length > query.limit ? (entries.at(-1)?.seq ?? null) : null };
}

export interface AuditRepository {
  append(build: (context: AuditAppendContext) => Promise<AuditAppendResult>): Promise<{ entry: AuditEntry; checkpoint: MerkleCheckpoint }>;
  list(): Promise<AuditEntry[]>;
  /** Optional: a store that can page in place. Without it the log pages over list(). */
  page?(query: AuditPageQuery): Promise<AuditPage>;
  /** Optional: entries recorded at or after an ISO time, oldest first. Without it the log filters list(). */
  since?(recordedAt: string): Promise<AuditEntry[]>;
  /**
   * Optional: entries that name `cid` as their subject, plus search and review entries for `searchIds`, oldest first.
   * Without it the log filters list().
   */
  involving?(cid: string, searchIds: string[]): Promise<AuditEntry[]>;
  checkpoints(): Promise<MerkleCheckpoint[]>;
  sealBlank(throughSeq: number, signature: string): Promise<void>;
}

export interface TrillianCheckpoint {
  merkleRoot: string;
  leafCount: number;
  throughSeq: number;
}

export interface TrillianCheckpointPort {
  submit(checkpoint: TrillianCheckpoint): Promise<{ status: "not_configured" }>;
}

export class LocalTrillianCheckpointPort implements TrillianCheckpointPort {
  submit(): Promise<{ status: "not_configured" }> {
    return Promise.resolve({ status: "not_configured" });
  }
}

export function merkleRoot(leaves: string[]): string {
  if (leaves.length === 0) return sha256Hex("eidetic-empty");
  let level = leaves.slice();
  while (level.length > 1) {
    const next: string[] = [];
    for (let index = 0; index < level.length; index += 2) {
      if (index + 1 === level.length) next.push(level[index]);
      else next.push(sha256Hex(level[index] + level[index + 1]));
    }
    level = next;
  }
  return level[0];
}

/**
 * Builds the same root as merkleRoot() one leaf at a time. Pairing each level left to right and carrying an odd last
 * node up is the RFC 6962 shape: the root folds the perfect subtrees (largest first) from the right. Holding one root
 * per subtree size keeps each push and each root() logarithmic, so a whole log verifies in one pass.
 */
export class MerkleAccumulator {
  /** nodes[i] is the root of a perfect subtree of 2^i leaves, or undefined. Bits of the leaf count. */
  private readonly nodes: Array<string | undefined> = [];
  private count = 0;

  get size(): number {
    return this.count;
  }

  push(leaf: string): void {
    let carry = leaf;
    let level = 0;
    while (this.nodes[level] !== undefined) {
      carry = sha256Hex(this.nodes[level] + carry);
      this.nodes[level] = undefined;
      level += 1;
    }
    this.nodes[level] = carry;
    this.count += 1;
  }

  /** The accumulator's state, to store next to a checkpoint and restore with fromFrontier(). */
  frontier(): MerkleFrontier {
    return { size: this.count, nodes: this.nodes.map((node) => node ?? null) };
  }

  /**
   * Rebuild an accumulator from a stored frontier. Returns null when the frontier is malformed (its nodes do not
   * match the bits of its size, or a node is not a SHA-256 hex digest), so a damaged row falls back to the full log.
   */
  static fromFrontier(stored: unknown): MerkleAccumulator | null {
    if (!stored || typeof stored !== "object") return null;
    const { size, nodes } = stored as { size?: unknown; nodes?: unknown };
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || !Array.isArray(nodes) || nodes.length > 64) return null;
    const accumulator = new MerkleAccumulator();
    for (let level = 0; level < Math.max(nodes.length, size.toString(2).length); level += 1) {
      const node = nodes[level] ?? null;
      const bit = Math.floor(size / 2 ** level) % 2 === 1;
      if (bit !== (node !== null)) return null;
      if (node !== null && (typeof node !== "string" || !/^[0-9a-f]{64}$/.test(node))) return null;
      accumulator.nodes[level] = node ?? undefined;
    }
    accumulator.count = size;
    return accumulator;
  }

  root(): string {
    if (this.count === 0) return merkleRoot([]);
    let acc: string | undefined;
    for (const node of this.nodes) {
      if (node === undefined) continue;
      acc = acc === undefined ? node : sha256Hex(node + acc);
    }
    return acc as string;
  }
}

export function entryHash(prevHash: string, core: { seq: number; recordedAt: string; actorId: string; action: string; payloadHash: string }): string {
  return sha256Hex(`${prevHash}\n${canonicalJson(core)}`);
}

export interface VerifyResult {
  ok: boolean;
  errors: string[];
  entries: number;
  checkpoints: number;
  head: string | null;
  merkleRoot: string | null;
}

export function verifyChain(entries: AuditEntry[], checkpoints: MerkleCheckpoint[], publicKeyPem: string): VerifyResult {
  const errors: string[] = [];
  let previous = GENESIS;
  for (const entry of entries) {
    let sealed: AuditAttestation;
    try {
      sealed = sealAttestation(entry.attestation);
    } catch (error) {
      errors.push(`seq ${entry.seq} failed attestation sealing: ${(error as Error).message}`);
      previous = entry.hash;
      continue;
    }
    const payloadHash = sha256Hex(canonicalJson(sealed));
    if (payloadHash !== entry.payloadHash) errors.push(`seq ${entry.seq} payload hash mismatch`);
    if (entry.prevHash !== previous) errors.push(`seq ${entry.seq} previous hash mismatch`);
    const recomputed = entryHash(entry.prevHash, {
      seq: entry.seq,
      recordedAt: entry.recordedAt,
      actorId: entry.actorId,
      action: entry.action,
      payloadHash: entry.payloadHash,
    });
    if (recomputed !== entry.hash) errors.push(`seq ${entry.seq} entry hash mismatch`);
    previous = entry.hash;
  }
  // One pass over the log in seq order: each checkpoint is checked against the accumulator when it reaches that seq.
  // Recomputing every checkpoint's root from scratch is quadratic, and there is one checkpoint per entry.
  const bySeq = [...entries].sort((a, b) => a.seq - b.seq);
  const order = checkpoints.map((checkpoint, index) => ({ checkpoint, index })).sort((a, b) => a.checkpoint.throughSeq - b.checkpoint.throughSeq);
  const roots = new Array<{ leafCount: number; root: string }>(checkpoints.length);
  const accumulator = new MerkleAccumulator();
  let cursor = 0;
  for (const { checkpoint, index } of order) {
    while (cursor < bySeq.length && bySeq[cursor].seq <= checkpoint.throughSeq) accumulator.push(bySeq[cursor++].hash);
    roots[index] = { leafCount: accumulator.size, root: accumulator.root() };
  }
  // Parsed once: there is one checkpoint per entry.
  const publicKey = checkpoints.length > 0 ? ed25519PublicKey(publicKeyPem) : null;
  if (checkpoints.length > 0 && !publicKey) errors.push("the verifier key is not an Ed25519 public key");
  checkpoints.forEach((checkpoint, index) => {
    if (roots[index].leafCount !== checkpoint.leafCount) errors.push(`checkpoint ${checkpoint.throughSeq} leaf count mismatch`);
    if (roots[index].root !== checkpoint.merkleRoot) errors.push(`checkpoint ${checkpoint.throughSeq} merkle root mismatch`);
    const signed = verifyEd25519Signature(checkpointSigningBytes(checkpoint), checkpoint.signature, publicKey);
    if (!signed) errors.push(`checkpoint ${checkpoint.throughSeq} signature mismatch`);
  });
  const tip = order.at(-1)?.checkpoint;
  const headEntry = bySeq.at(-1);
  // Entry hashes carry no key, so anyone who can write the log can rewrite it and recompute the chain. Only a
  // signed checkpoint over the head pins it: a log with entries and no checkpoint proves nothing and fails.
  if (headEntry && !tip) errors.push("no signed checkpoint covers the log head");
  if (headEntry && tip && tip.throughSeq !== headEntry.seq) errors.push("tip checkpoint does not cover the log head");
  // Every append writes an entry and its checkpoint together, so each entry has exactly one checkpoint. A middle
  // checkpoint that was deleted (each remaining one still checks out on its own) or written twice is reported.
  const covered = new Map<number, number>();
  for (const checkpoint of checkpoints) covered.set(checkpoint.throughSeq, (covered.get(checkpoint.throughSeq) ?? 0) + 1);
  for (const entry of bySeq) {
    if (!covered.has(entry.seq)) errors.push(`seq ${entry.seq} has no checkpoint`);
  }
  for (const [throughSeq, count] of covered) {
    if (count > 1) errors.push(`checkpoint ${throughSeq} appears ${count} times`);
  }
  return {
    ok: errors.length === 0,
    errors,
    entries: entries.length,
    checkpoints: checkpoints.length,
    head: headEntry?.hash ?? null,
    merkleRoot: tip?.merkleRoot ?? null,
  };
}

export interface AuditExport {
  version: 1;
  product: "ei·det·ic™";
  algorithm: "ed25519";
  publicKeyPem: string;
  entries: AuditEntry[];
  checkpoints: MerkleCheckpoint[];
}

const EXPORT_FORBIDDEN_KEY = /image|template|embedding|vector|biometric|pixel|photo|probe|face|weight|descriptor|gallery/i;

export function exportAuditLog(entries: AuditEntry[], checkpoints: MerkleCheckpoint[], publicKeyPem: string): AuditExport {
  const payload: AuditExport = {
    version: 1,
    product: "ei·det·ic™",
    algorithm: "ed25519",
    publicKeyPem,
    entries: entries.map((entry) => ({ ...entry, attestation: sealAttestation(entry.attestation) })),
    checkpoints,
  };
  rejectBiometricKeys(payload);
  return payload;
}

export function verifyExportDocument(document: unknown, options?: { publicKeyPem?: string }): VerifyResult {
  const refuse = (error: string): VerifyResult => ({ ok: false, errors: [error], entries: 0, checkpoints: 0, head: null, merkleRoot: null });
  if (!document || typeof document !== "object") return refuse("export is empty");
  // An export is a file from outside: a damaged or edited one fails verification with a reason, it never crashes the verifier.
  const malformed = exportShapeError(document);
  if (malformed) return refuse(`export is malformed: ${malformed}`);
  try {
    rejectBiometricKeys(document);
  } catch (error) {
    return refuse((error as Error).message);
  }
  const body = document as Partial<AuditExport>;
  const pinned = options?.publicKeyPem?.trim();
  // A pin that was asked for but is blank (an empty key file) or not an Ed25519 public key is refused. Dropped
  // silently, the export would be checked against the key it carries while the caller believes the signer is pinned.
  if (options?.publicKeyPem !== undefined) {
    if (!pinned) return refuse("the pinned verifier key is empty");
    if (!ed25519PublicKey(pinned)) return refuse("the pinned verifier key is not an Ed25519 public key");
  }
  const embedded = body.publicKeyPem?.trim();
  if (!embedded && !pinned) {
    return { ok: false, errors: ["export has no Ed25519 public key"], entries: 0, checkpoints: 0, head: null, merkleRoot: null };
  }
  const errors: string[] = [];
  if (pinned && embedded && !sameKey(pinned, embedded)) errors.push("export public key does not match the pinned verifier key");
  const result = verifyChain(body.entries ?? [], body.checkpoints ?? [], pinned || embedded || "");
  return { ...result, ok: result.ok && errors.length === 0, errors: [...errors, ...result.errors] };
}

/**
 * Whether two PEM texts hold the same Ed25519 key. Compared as keys, not text, so the same key saved with Windows
 * line endings or other PEM wrapping still matches. Text that is not a key matches only itself.
 */
function sameKey(left: string, right: string): boolean {
  const a = ed25519PublicKey(left);
  const b = ed25519PublicKey(right);
  if (!a || !b) return left === right;
  return a.export({ type: "spki", format: "der" }).equals(b.export({ type: "spki", format: "der" }));
}

/** Why a parsed export does not have the shape verifyChain() reads, or null when it does. */
function exportShapeError(document: object): string | null {
  if (Array.isArray(document)) return "it is a list, not an export object";
  const body = document as Record<string, unknown>;
  if (body.publicKeyPem !== undefined && typeof body.publicKeyPem !== "string") return "publicKeyPem is not text";
  // Both lists are required: an export stripped of them would otherwise verify as an empty, intact log.
  if (!Array.isArray(body.entries)) return body.entries === undefined ? "it has no entries list" : "entries is not a list";
  if (!Array.isArray(body.checkpoints)) return body.checkpoints === undefined ? "it has no checkpoints list" : "checkpoints is not a list";
  const isText = (value: unknown) => typeof value === "string";
  const isSeq = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  for (const [index, entry] of ((body.entries as unknown[] | undefined) ?? []).entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return `entry ${index + 1} is not an object`;
    const fields = entry as Record<string, unknown>;
    if (!isSeq(fields.seq)) return `entry ${index + 1} has no valid seq`;
    for (const key of ["recordedAt", "actorId", "action", "payloadHash", "prevHash", "hash"]) {
      if (!isText(fields[key])) return `entry seq ${String(fields.seq)} has no ${key}`;
    }
    if (!fields.attestation || typeof fields.attestation !== "object" || Array.isArray(fields.attestation)) {
      return `entry seq ${String(fields.seq)} has no attestation`;
    }
  }
  for (const [index, checkpoint] of ((body.checkpoints as unknown[] | undefined) ?? []).entries()) {
    if (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint)) return `checkpoint ${index + 1} is not an object`;
    const fields = checkpoint as Record<string, unknown>;
    if (!isSeq(fields.throughSeq) || !isSeq(fields.leafCount)) return `checkpoint ${index + 1} has no valid throughSeq or leafCount`;
    for (const key of ["merkleRoot", "computedAt", "signature"]) {
      if (!isText(fields[key])) return `checkpoint ${String(fields.throughSeq)} has no ${key}`;
    }
  }
  return null;
}

function rejectBiometricKeys(value: unknown): void {
  if (Array.isArray(value)) {
    value.forEach(rejectBiometricKeys);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, nested] of Object.entries(value)) {
    if (EXPORT_FORBIDDEN_KEY.test(key)) {
      throw new Error(`Audit export refused "${key}". Biometric payloads are not part of the public log.`);
    }
    rejectBiometricKeys(nested);
  }
}

export class AuditLog {
  private readonly signer: CheckpointSigner;

  constructor(private readonly repository: AuditRepository, signer?: CheckpointSigner) {
    this.signer = signer ?? createEphemeralEd25519Signer();
  }

  async record(input: {
    actorId: string;
    action: AuditAction;
    recordedAt: string;
    attestation: AuditAttestation;
  }): Promise<{ entry: AuditEntry; checkpoint: MerkleCheckpoint }> {
    const attestation = sealAttestation(input.attestation);
    return this.repository.append(async ({ last, nextSeq, hashes, frontier }) => {
      const payloadHash = sha256Hex(canonicalJson(attestation));
      const prevHash = last?.hash ?? GENESIS;
      const core = {
        seq: nextSeq,
        recordedAt: input.recordedAt,
        actorId: input.actorId,
        action: input.action,
        payloadHash,
      };
      const hash = entryHash(prevHash, core);
      const entry: AuditEntry = { ...core, attestation, prevHash, hash };
      const accumulator = accumulatorFor(nextSeq - 1, frontier, hashes);
      accumulator.push(hash);
      const unsigned = {
        throughSeq: nextSeq,
        leafCount: accumulator.size,
        merkleRoot: accumulator.root(),
        computedAt: input.recordedAt,
      };
      const signature = await this.signer.sign(checkpointSigningBytes(unsigned));
      return { entry, checkpoint: { ...unsigned, signature }, frontier: accumulator.frontier() };
    });
  }

  async verify(): Promise<VerifyResult> {
    const { entries, checkpoints } = await this.snapshot();
    return verifyChain(entries, checkpoints, await this.signer.publicKeyPem());
  }

  async export(): Promise<AuditExport> {
    const { entries, checkpoints } = await this.snapshot();
    return exportAuditLog(entries, checkpoints, await this.signer.publicKeyPem());
  }

  /**
   * Entries and the checkpoints over them, as of one moment. They are two reads, and another request can append
   * between them. An entry and its checkpoint commit together, so reading the entries first means the checkpoints
   * read next cover at least those entries; any checkpoint past the last entry read belongs to a later append and
   * is left for the next read. Without this, verify reported a sound log as broken under write traffic, and an
   * export could carry a checkpoint with no entry behind it, which never verifies offline.
   *
   * A checkpoint past the head is only a later append if its entry is there when the entries are read again:
   * entries are never deleted, so a log that still ends before it lost its tail (the newest entries removed with
   * the triggers off), and every checkpoint is kept so verification reports it. Dropping them hid the truncation.
   */
  private async snapshot(): Promise<{ entries: AuditEntry[]; checkpoints: MerkleCheckpoint[] }> {
    const entries = await this.repository.list();
    const head = entries.at(-1)?.seq ?? 0;
    const checkpoints = await this.repository.checkpoints();
    // reduce, not Math.max(...): there is one checkpoint per entry, too many to spread as arguments.
    const ahead = checkpoints.reduce((highest, checkpoint) => Math.max(highest, checkpoint.throughSeq), head);
    if (ahead > head) {
      const reread = await this.repository.list();
      if ((reread.at(-1)?.seq ?? 0) < ahead) return { entries: reread, checkpoints };
    }
    return { entries, checkpoints: checkpoints.filter((checkpoint) => checkpoint.throughSeq <= head) };
  }

  /**
   * Replace HMAC or blank checkpoint signatures with Ed25519. An existing Ed25519 signature is left untouched.
   * Signing vouches for a checkpoint, so the log is verified first: if any entry, root or existing Ed25519 signature
   * does not check out, nothing is signed. Only the legacy signatures themselves are allowed to fail that check.
   */
  async signLegacy(): Promise<number> {
    const { entries, checkpoints } = await this.snapshot();
    const legacy = new Set(checkpoints.filter((checkpoint) => !checkpoint.signature.startsWith("ed25519:")).map((checkpoint) => checkpoint.throughSeq));
    if (legacy.size === 0) return 0;
    const problems = verifyChain(entries, checkpoints, await this.signer.publicKeyPem()).errors.filter((error) => {
      const unsigned = /^checkpoint (\d+) signature mismatch$/.exec(error);
      return !(unsigned && legacy.has(Number(unsigned[1])));
    });
    if (problems.length > 0) {
      throw new Error(`The audit log does not verify, so no legacy checkpoint was signed: ${problems.slice(0, 5).join("; ")}`);
    }
    let signed = 0;
    for (const checkpoint of checkpoints) {
      if (!legacy.has(checkpoint.throughSeq)) continue;
      await this.repository.sealBlank(checkpoint.throughSeq, await this.signer.sign(checkpointSigningBytes(checkpoint)));
      signed += 1;
    }
    return signed;
  }

  list(): Promise<AuditEntry[]> {
    return this.repository.list();
  }

  async page(query: AuditPageQuery): Promise<AuditPage> {
    if (this.repository.page) return this.repository.page(query);
    return pageEntries(await this.repository.list(), query);
  }

  /** Entries recorded at or after `recordedAt` (an ISO time), oldest first. */
  async since(recordedAt: string): Promise<AuditEntry[]> {
    if (this.repository.since) return this.repository.since(recordedAt);
    return (await this.repository.list()).filter((entry) => entry.recordedAt >= recordedAt);
  }

  /** Entries about one person: those naming them, and the search and review entries of searches they were a candidate in. */
  async involving(cid: string, searchIds: string[]): Promise<AuditEntry[]> {
    if (this.repository.involving) return this.repository.involving(cid, searchIds);
    return filterInvolving(await this.repository.list(), cid, searchIds);
  }
}

/** The accumulator over the `leafCount` entries before the next one: from the stored frontier when it fits, else from every hash. */
function accumulatorFor(leafCount: number, frontier: MerkleFrontier | null | undefined, hashes: string[] | undefined): MerkleAccumulator {
  const restored = frontier ? MerkleAccumulator.fromFrontier(frontier) : null;
  if (restored && restored.size === leafCount) return restored;
  if (!hashes || hashes.length !== leafCount) {
    throw new Error(`audit append needs the ${leafCount} earlier entry hashes or a frontier that covers them`);
  }
  const accumulator = new MerkleAccumulator();
  for (const leaf of hashes) accumulator.push(leaf);
  return accumulator;
}

/** The entries involving() returns, picked from a whole log. Stores without an index can use it. */
export function filterInvolving(entries: AuditEntry[], cid: string, searchIds: string[]): AuditEntry[] {
  const searches = new Set(searchIds);
  return entries.filter(
    (entry) =>
      entry.attestation.subjectCid === cid ||
      ((entry.action === "search" || entry.action === "review") && entry.attestation.searchId !== undefined && searches.has(entry.attestation.searchId)),
  );
}
