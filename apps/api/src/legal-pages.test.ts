import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Store listings (Play account deletion form, App Store privacy URL) point at these public pages,
// so they must exist on both desks, need no script, and be routed by nginx at their exact paths.
const root = resolve(__dirname, "../../..");
const desks = ["admin", "reviewer"] as const;
const pages = [
  { route: "/account/delete", file: "account/delete/index.html" },
  { route: "/privacy", file: "privacy/index.html" },
] as const;

describe.each(desks)("public legal pages on the %s desk", (desk) => {
  const base = resolve(root, "apps", desk);
  const nginx = readFileSync(resolve(base, "nginx.conf"), "utf8");

  it("ships the shared stylesheet", () => {
    expect(existsSync(resolve(base, "public/legal.css"))).toBe(true);
  });

  it.each(pages)("serves $route from $file without script or inline style", ({ route, file }) => {
    const path = resolve(base, "public", file);
    expect(existsSync(path)).toBe(true);
    const html = readFileSync(path, "utf8");
    expect(html).toMatch(/<h1>/);
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/\sstyle=/i);
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(nginx).toContain(`location = ${route} { try_files /${file} =404; }`);
  });

  it("deletion page names Cumulus ID and what the audit log keeps", () => {
    const html = readFileSync(resolve(base, "public/account/delete/index.html"), "utf8");
    expect(html).toContain("id.cumuluscloud.app");
    expect(html).toMatch(/audit log/i);
    expect(html).toMatch(/withdraw/i);
  });
});
