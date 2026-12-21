// © Infinitum Corporation®. All rights reserved.
//
// Does the sealed template store agree with the database? Two ways it can drift:
// - a live pointer whose file is gone or does not open (a bad restore, the wrong volume or sealing key), so that
//   person can never match;
// - a file the database does not call live (a purge that failed, a crash mid-write): biometric data still on disk
//   that nothing else will ever remove.

import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

/** An enrollment writes its file before it commits the pointer, so a file this new may simply not be committed yet. */
export const UNCOMMITTED_GRACE_MS = 60 * 60 * 1000;

const KEY_NAME = /^[A-Za-z0-9_-]+$/;
/** What FilesystemBiometricStore.put leaves behind when the process dies between the write and the rename. */
const PARTIAL_NAME = /^[A-Za-z0-9_-]+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

export interface PointerSource {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

export interface CheckedStore {
  get(key: string): Promise<Uint8Array>;
}

export interface TemplateCheckOptions {
  db: PointerSource;
  /** Opens a template (the sealed store), to prove each live one can still be read. */
  store: CheckedStore;
  /** BIOMETRIC_STORE_PATH. */
  root: string;
  /** Remove files the database does not call live. */
  deleteLeftovers?: boolean;
  now?: () => number;
}

export interface TemplateCheckReport {
  ok: boolean;
  live: number;
  readable: number;
  /** Live in the database, no file. */
  missing: number;
  /** Live in the database, file present but it does not open. */
  unreadable: number;
  /** Purged in the database, file still on disk. */
  purgedStillStored: number;
  /** A file no database row mentions, older than the grace period. */
  unknownFiles: number;
  /** A half-written file from an interrupted write, older than the grace period. */
  partialWrites: number;
  /** Too new to judge: probably an enrollment in progress. */
  tooRecent: number;
  /** Not something this store writes. Never deleted. */
  unrecognised: number;
  deleted: number;
  /** Why unknown files were kept although deletion was asked for. */
  keptUnknown?: string;
}

interface PointerRow {
  store_key: string;
  purged_at: unknown;
}

export async function checkTemplateStore(options: TemplateCheckOptions): Promise<TemplateCheckReport> {
  const now = (options.now ?? Date.now)();
  const directory = path.join(path.resolve(options.root), "templates");
  // Files first, then the database: an enrollment that commits in between is then known, not unknown.
  const files = await listFiles(directory);
  const rows = (await options.db.query("SELECT store_key, purged_at FROM template_pointers")).rows as PointerRow[];
  const live = new Set(rows.filter((row) => row.purged_at === null).map((row) => row.store_key));
  const purged = new Set(rows.filter((row) => row.purged_at !== null).map((row) => row.store_key));
  const stillLive = async (key: string) =>
    (await options.db.query("SELECT 1 FROM template_pointers WHERE store_key = $1 AND purged_at IS NULL", [key])).rows.length > 0;

  const report: TemplateCheckReport = {
    ok: true,
    live: live.size,
    readable: 0,
    missing: 0,
    unreadable: 0,
    purgedStillStored: 0,
    unknownFiles: 0,
    partialWrites: 0,
    tooRecent: 0,
    unrecognised: 0,
    deleted: 0,
  };

  for (const key of live) {
    try {
      await options.store.get(key);
      report.readable += 1;
    } catch {
      // A withdrawal or the sweep may have purged it since the list was read; that is not a fault.
      if (!(await stillLive(key))) {
        report.live -= 1;
        continue;
      }
      if (await exists(path.join(path.resolve(options.root), key))) report.unreadable += 1;
      else report.missing += 1;
    }
  }

  const leftovers: string[] = [];
  const unknown: string[] = [];
  let filesTheDatabaseKnows = 0;
  for (const file of files) {
    const key = `templates/${file.name}`;
    if (file.isFile && KEY_NAME.test(file.name)) {
      if (live.has(key)) {
        filesTheDatabaseKnows += 1;
      } else if (purged.has(key)) {
        // Purged is permanent (a new capture gets a new key), so no grace period applies.
        filesTheDatabaseKnows += 1;
        report.purgedStillStored += 1;
        leftovers.push(file.name);
      } else if (now - file.modifiedMs < UNCOMMITTED_GRACE_MS) {
        report.tooRecent += 1;
      } else {
        report.unknownFiles += 1;
        unknown.push(file.name);
      }
    } else if (file.isFile && PARTIAL_NAME.test(file.name)) {
      if (now - file.modifiedMs < UNCOMMITTED_GRACE_MS) report.tooRecent += 1;
      else {
        report.partialWrites += 1;
        leftovers.push(file.name);
      }
    } else {
      report.unrecognised += 1;
    }
  }

  if (options.deleteLeftovers) {
    // Unknown files are only deleted when this database and this folder clearly belong together. Pointed at the
    // wrong (or an empty) database, every real template would look unknown.
    if (unknown.length > 0 && (report.missing > 0 || filesTheDatabaseKnows === 0)) {
      report.keptUnknown =
        "This database and template folder do not agree (live templates are missing, or the database knows none of the files). Check DATABASE_URL and BIOMETRIC_STORE_PATH.";
    } else {
      for (const name of unknown) leftovers.push(name);
    }
    for (const name of leftovers) {
      await rm(path.join(directory, name), { force: true });
      report.deleted += 1;
    }
  }

  const found = report.purgedStillStored + report.unknownFiles + report.partialWrites;
  report.ok = report.missing === 0 && report.unreadable === 0 && found === report.deleted;
  return report;
}

/** A thrown value is a missing-file error only when it is an object carrying code ENOENT. */
function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

async function listFiles(directory: string): Promise<Array<{ name: string; isFile: boolean; modifiedMs: number }>> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    // Nothing has ever been enrolled here. Any live pointer is then reported as missing.
    if (isNotFound(error)) return [];
    throw error;
  }
  const files = [];
  for (const name of names) {
    try {
      const info = await stat(path.join(directory, name));
      files.push({ name, isFile: info.isFile(), modifiedMs: info.mtimeMs });
    } catch (error) {
      // Removed or renamed since the listing.
      if (!isNotFound(error)) throw error;
    }
  }
  return files;
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}
