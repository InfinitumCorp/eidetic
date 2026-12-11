// © Infinitum Corporation®. All rights reserved.
// Real files in a temporary store, a scripted database.

import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FilesystemBiometricStore, SealedBiometricStore } from "@eidetic/matcher";
import { afterEach, describe, expect, it } from "vitest";
import { checkTemplateStore, type PointerSource } from "./templates-check.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "eidetic-templates-check-"));
  roots.push(root);
  mkdirSync(join(root, "templates"));
  const store = new SealedBiometricStore(new FilesystemBiometricStore(root), { key: randomBytes(32) });
  const rows: Array<{ store_key: string; purged_at: Date | null }> = [];
  const db: PointerSource = {
    async query(_sql, params) {
      if (!params) return { rows: rows.map((row) => ({ ...row })) };
      return { rows: rows.filter((row) => row.store_key === params[0] && row.purged_at === null) };
    },
  };
  const age = (name: string, hours: number) => {
    const then = new Date(Date.now() - hours * 3_600_000);
    utimesSync(join(root, "templates", name), then, then);
  };
  /** Writes a sealed template file two hours old, with a database row unless `row` is "none". */
  const template = async (name: string, row: "live" | "purged" | "none") => {
    await store.put(`templates/${name}`, Buffer.from("synthetic"));
    age(name, 2);
    if (row !== "none") rows.push({ store_key: `templates/${name}`, purged_at: row === "purged" ? new Date() : null });
  };
  const files = () => readdirSync(join(root, "templates")).sort();
  return { root, store, rows, db, age, template, files };
}

describe("checkTemplateStore", () => {
  it("passes when every file is a live, readable template", async () => {
    const { root, store, db, template } = setup();
    await template("a", "live");
    await template("b", "live");
    expect(await checkTemplateStore({ db, store, root })).toMatchObject({ ok: true, live: 2, readable: 2, deleted: 0 });
  });

  it("reports each kind of drift and changes nothing without the delete flag", async () => {
    const { root, store, rows, db, age, template, files } = setup();
    await template("good", "live");
    await template("purgedButKept", "purged");
    await template("orphan", "none");
    await template("enrolling", "none");
    age("enrolling", 0);
    const partial = `good.${randomUUID()}.tmp`;
    writeFileSync(join(root, "templates", partial), "half");
    age(partial, 2);
    writeFileSync(join(root, "templates", "README.txt"), "not ours");
    rows.push({ store_key: "templates/gone", purged_at: null });
    writeFileSync(join(root, "templates", "damaged"), "not a sealed file");
    age("damaged", 2);
    rows.push({ store_key: "templates/damaged", purged_at: null });
    const before = files();

    expect(await checkTemplateStore({ db, store, root })).toEqual({
      ok: false,
      live: 3,
      readable: 1,
      missing: 1,
      unreadable: 1,
      purgedStillStored: 1,
      unknownFiles: 1,
      partialWrites: 1,
      tooRecent: 1,
      unrecognised: 1,
      deleted: 0,
    });
    expect(files()).toEqual(before);
  });

  it("deletes purged, unknown and half-written files, and nothing else", async () => {
    const { root, store, db, age, template, files } = setup();
    await template("good", "live");
    await template("purgedButKept", "purged");
    await template("orphan", "none");
    await template("enrolling", "none");
    age("enrolling", 0);
    const partial = `good.${randomUUID()}.tmp`;
    writeFileSync(join(root, "templates", partial), "half");
    age(partial, 2);
    writeFileSync(join(root, "templates", "README.txt"), "not ours");

    expect(await checkTemplateStore({ db, store, root, deleteLeftovers: true })).toMatchObject({ ok: true, deleted: 3 });
    expect(files()).toEqual(["README.txt", "enrolling", "good"]);
  });

  it("keeps unknown files when the database knows none of them (wrong or empty database)", async () => {
    const { root, store, db, template, files } = setup();
    await template("a", "none");
    await template("b", "none");
    const report = await checkTemplateStore({ db, store, root, deleteLeftovers: true });
    expect(report).toMatchObject({ ok: false, unknownFiles: 2, deleted: 0 });
    expect(report.keptUnknown).toContain("DATABASE_URL");
    expect(files()).toEqual(["a", "b"]);
  });

  it("keeps unknown files while a live template is missing, but still removes purged ones", async () => {
    const { root, store, rows, db, template, files } = setup();
    await template("old", "purged");
    await template("orphan", "none");
    rows.push({ store_key: "templates/elsewhere", purged_at: null });
    const report = await checkTemplateStore({ db, store, root, deleteLeftovers: true });
    expect(report).toMatchObject({ ok: false, missing: 1, deleted: 1 });
    expect(report.keptUnknown).toBeDefined();
    expect(files()).toEqual(["orphan"]);
  });

  it("does not call a template missing when it was purged while the check ran", async () => {
    const { root, db, rows } = setup();
    rows.push({ store_key: "templates/withdrawn", purged_at: null });
    const store = {
      async get(): Promise<Uint8Array> {
        rows[0]!.purged_at = new Date();
        throw new Error("template missing");
      },
    };
    expect(await checkTemplateStore({ db, store, root })).toMatchObject({ ok: true, live: 0, missing: 0 });
  });

  it("reports live templates as missing when the folder does not exist", async () => {
    const { root, store, rows, db } = setup();
    rows.push({ store_key: "templates/a", purged_at: null });
    expect(await checkTemplateStore({ db, store, root: join(root, "wrong") })).toMatchObject({ ok: false, missing: 1 });
  });
});
