import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(".") } },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // Tests always run against a throwaway in-memory PostgreSQL, never DATABASE_URL.
    env: { DATABASE_URL: "", PGLITE_DIR: "memory://", SEED_DEMO_DATA: "true" },
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});
