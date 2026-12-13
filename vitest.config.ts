import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["packages/**/*.test.ts", "apps/api/**/*.test.ts", "apps/admin/src/**/*.test.ts"],
    // Cold runs (first transform of the workspace packages) can stall a 20 s test under load; 60 s keeps CI from flaking.
    testTimeout: 60000,
    server: {
      deps: {
        inline: [/@eidetic\//],
      },
    },
  },
});
