import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const source = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  root: source("."),
  plugins: [
    cloudflareTest({
      wrangler: { configPath: source("./wrangler.jsonc") },
      remoteBindings: false,
    }),
  ],
  test: {
    name: "dracula-workers",
    include: ["test/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
