// © Infinitum Corporation®. All rights reserved.
// The desks' vendored i18n runtime (apps/admin and apps/reviewer carry the same file): values are inserted as written,
// and only a catalog's own strings count as translations.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createI18n, format, plural } from "../../admin/src/i18n/i18n.js";

describe("desk i18n runtime", () => {
  it("is the same file on both desks", () => {
    const read = (desk: string) => readFileSync(fileURLToPath(new URL(`../../${desk}/src/i18n/i18n.js`, import.meta.url)), "utf8");
    expect(read("reviewer")).toBe(read("admin"));
  });

  it("puts a plural value with $ patterns in as written", () => {
    expect(plural("{0, plural, one {# item} other {# items}}", { 0: "$$5" }, "en")).toBe("$$5 items");
    expect(plural("{0, plural, other {# left}}", { 0: "$&" }, "en")).toBe("$& left");
  });

  it("does not treat Object.prototype members as translations or values", () => {
    const i18n = createI18n({ catalogs: { en: { Save: "Save" }, ru: { Save: "Сохранить" } }, locale: "ru", supported: ["en", "ru"] });
    expect(i18n.t("Save")).toBe("Сохранить");
    for (const word of ["constructor", "toString", "valueOf", "hasOwnProperty"]) {
      expect(i18n.t(word)).toBe(word);
      expect(i18n.lookup(word)).toBeNull();
      expect(i18n.has(word)).toBe(false);
    }
    expect(format("{constructor} {name}", { name: "Mira" })).toBe("{constructor} Mira");
    expect(plural("{constructor, plural, other {# x}}", {}, "en")).toBe("{constructor, plural, other {# x}}");
  });
});
