import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./tests/wrangler.test.jsonc" },
      miniflare: { bindings: { KVPORT_ADMIN_TOKEN: "t".repeat(40) } },
    }),
  ],
  test: { include: ["tests/**/*.test.ts"] },
});
