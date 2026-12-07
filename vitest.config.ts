import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // workers-oauth-provider imports WorkerEntrypoint from the runtime module; tests run in node.
    alias: { "cloudflare:workers": join(dirname(fileURLToPath(import.meta.url)), "test/stubs/cloudflare-workers.ts") },
  },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Inlined so the alias above applies to its import.
    server: { deps: { inline: ["@cloudflare/workers-oauth-provider"] } },
  },
});
