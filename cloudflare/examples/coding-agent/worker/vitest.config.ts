import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const stub = fileURLToPath(new URL("./test/empty-stub.ts", import.meta.url));

export default defineConfig({
  resolve: {
    dedupe: ["effect"],
    alias: [
      { find: /^@effect\/platform-node(\/.*)?$/, replacement: stub },
      { find: /^@effect\/platform-bun(\/.*)?$/, replacement: stub },
      { find: /^@distilled\.cloud\/.+$/, replacement: stub },
      { find: /^@alchemy\.run\/cloudflare-runtime(\/.*)?$/, replacement: stub },
      { find: /^@alchemy\.run\/docker(\/.*)?$/, replacement: stub },
      { find: /^alchemy\/Local(\/.*)?$/, replacement: stub },
      { find: /^.*LocalRuntime(\.ts|\.js)?$/, replacement: stub },
      { find: /^workerd$/, replacement: stub },
      { find: "node:child_process", replacement: stub },
    ],
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          OPENAI_API_KEY: "test-key",
          OPENAI_BASE_URL: "https://mock-llm.local/v1",
          GITHUB_TOKEN: "test-token",
        },
      },
      remoteBindings: false,
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
