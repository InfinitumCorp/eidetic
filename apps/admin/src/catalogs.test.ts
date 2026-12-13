/**
 * The desks load only the generated i18n/catalogs.js, never i18n/locales/*.json. A string added to the locale files
 * without regenerating the catalog is still shown in English, so both desks' catalogs must match their locale files.
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Catalog = Record<string, string>;

const DESKS = ["admin", "reviewer"];

function readCatalogs(desk: string): Record<string, Catalog> {
  const source = readFileSync(new URL(`../../${desk}/src/i18n/catalogs.js`, import.meta.url), "utf8");
  const start = source.indexOf("export default ") + "export default ".length;
  return JSON.parse(source.slice(start, source.lastIndexOf(";"))) as Record<string, Catalog>;
}

function readLocales(desk: string): Record<string, Catalog> {
  const directory = new URL(`../../${desk}/src/i18n/locales/`, import.meta.url);
  const files = readdirSync(directory).filter((name) => /^[a-z]{2}\.json$/.test(name));
  return Object.fromEntries(
    files.map((name) => [name.slice(0, 2), JSON.parse(readFileSync(new URL(name, directory), "utf8")) as Catalog]),
  );
}

describe.each(DESKS)("%s desk catalogs", (desk) => {
  const catalogs = readCatalogs(desk);
  const locales = readLocales(desk);

  it("ship every language that has a locale file", () => {
    expect(Object.keys(catalogs).sort()).toEqual(Object.keys(locales).sort());
    expect(Object.keys(catalogs)).toContain("en");
  });

  it.each(Object.keys(locales).sort())("match the %s locale file", (code) => {
    expect(catalogs[code]).toEqual(locales[code]);
  });

  // A language may keep strings English no longer has (harmless); it must not lack one.
  it("translate every English string in every language", () => {
    for (const [code, locale] of Object.entries(locales)) {
      expect(Object.keys(locales.en!).filter((key) => !(key in locale)), code).toEqual([]);
    }
  });
});
