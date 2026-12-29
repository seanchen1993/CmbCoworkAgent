import { resolve } from "node:path"
import { defineConfig } from "vitest/config"
import { createDesignVectorPreviewVitestStubPlugin } from "./design-vector-preview-runtime-plugin"

export default defineConfig({
  plugins: [createDesignVectorPreviewVitestStubPlugin()],
  resolve: {
    alias: {
      "@": resolve(__dirname, "../src/renderer/src"),
      "@renderer": resolve(__dirname, "../src/renderer/src")
    }
  },
  test: {
    environment: "node",
    include: ["scripts/design-today-performance.test.ts"],
    maxWorkers: 1,
    minWorkers: 1,
    testTimeout: 300_000
  }
})
