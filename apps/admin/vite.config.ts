import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// Cumulus ID issuer for /cumulus-bar.js (the account bar). VITE_CID_ISSUER points it at a mirror (e.g. one that loads in Russia).
// A mistyped value (no https://, a query, a quote or space) would be written into index.html as is and break sign-in
// for everyone on that build, so the build stops instead. A path prefix (a mirror under a path) is kept; http:// is
// accepted only for a local issuer.
export function cidIssuerBase(value: string | undefined): string {
  const raw = (value?.trim() || "https://id.cumuluscloud.app").replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`VITE_CID_ISSUER is not a URL: ${raw}`);
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  const plain = url.href.replace(/\/+$/, "") === raw && !url.username && !url.password && !url.search && !url.hash;
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || !plain) {
    throw new Error(`VITE_CID_ISSUER must be an https:// address such as https://id.cumuluscloud.app, not ${raw}`);
  }
  return raw;
}

const cidIssuer = (): Plugin => {
  const issuer = cidIssuerBase(process.env.VITE_CID_ISSUER);
  return {
    name: "cid-issuer",
    transformIndexHtml: (html) => html.replace("%CID_ISSUER%", issuer),
  };
};

export default defineConfig({
  plugins: [react(), cidIssuer()],
  resolve: {
    alias: {
      "@eidetic/ui": path.resolve(__dirname, "../../packages/ui/src/index.ts"),
      "@eidetic/analytics": path.resolve(__dirname, "../../packages/analytics/src/index.ts"),
    },
    dedupe: ["react", "react-dom"],
  },
  server: {
    host: "0.0.0.0",
    port: 43112,
    strictPort: true,
    proxy: { "/v1": "http://127.0.0.1:43110" },
  },
  preview: {
    host: "0.0.0.0",
    port: 43112,
    strictPort: true,
    proxy: { "/v1": "http://127.0.0.1:43110" },
  },
});
