import { resolve } from "path"
import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import { readFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "fs"
import { defineConfig } from "electron-vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { mirrorRequiredDirectorySync } from "./src/main/build/directory-mirror"
import { generatePlaywrightMcpCatalog } from "./src/main/build/playwright-mcp-catalog"
import { collectMarkdownHighlightGrammars } from "./src/renderer/src/lib/markdown-highlight"
import { virtuosoResizeAnchor } from "./scripts/vite-virtuoso-resize-anchor"
import { createDesignVectorPreviewVitePlugin } from "./scripts/design-vector-preview-runtime-plugin"
// import {app} from "electron"

const pkg = JSON.parse(readFileSync("./package.json", "utf-8"))
const requireDependency = createRequire(import.meta.url)

// Plugin to copy resources to output
function copyResources(): { name: string; closeBundle: () => void } {
  return {
    name: "copy-resources",
    closeBundle(): void {
      const srcIcon = resolve("resources/icon.png")
      const destDir = resolve("out/resources")
      const destIcon = resolve("out/resources/icon.png")

      if (existsSync(srcIcon)) {
        if (!existsSync(destDir)) {
          mkdirSync(destDir, { recursive: true })
        }
        copyFileSync(srcIcon, destIcon)
      }

      // Copy skills directory
      const srcSkills = resolve("skills")
      const destSkills = resolve("out/skills")
      mirrorRequiredDirectorySync(srcSkills, destSkills)

      // Preserve the original notices for adapted Bot code in packaged builds.
      const botNotices = resolve("out/resources/notices")
      mkdirSync(botNotices, { recursive: true })
      for (const [source, name] of [
        ["src/renderer/src/components/bots/animation/LICENSE.hermes", "hermes-bots-animation.txt"],
        ["src/renderer/src/components/bots/animation/vendor/README.md", "grok-avatar-source.md"],
        ["src/renderer/src/components/bots/EDITOR-SOURCES.md", "grok-group-editor-source.md"]
      ])
        copyFileSync(resolve(source), resolve(botNotices, name))

      // Playwright vendored 录制器生成文件在主进程 bundle 中仍通过
      // require("./generated/*.js") 加载，因此这里把源码副本同步到
      // out/main/generated，保证开发和构建产物都能命中相对路径。
      const srcPlaywrightGenerated = resolve(
        "src/main/browser/record/common/playwright-codegen/generated"
      )
      const destPlaywrightGenerated = resolve("out/main/generated")
      if (existsSync(srcPlaywrightGenerated)) {
        copyDirRecursive(srcPlaywrightGenerated, destPlaywrightGenerated)
      }
    }
  }
}

function copyDirRecursive(src: string, dest: string): void {
  if (!existsSync(dest)) {
    mkdirSync(dest, { recursive: true })
  }
  for (const entry of readdirSync(src)) {
    const srcPath = resolve(src, entry)
    const destPath = resolve(dest, entry)
    if (statSync(srcPath).isDirectory()) {
      copyDirRecursive(srcPath, destPath)
    } else {
      copyFileSync(srcPath, destPath)
    }
  }
}

function optionalMmjModule() {
  const virtualId = "\0virtual:mmj-empty"
  const mmjPath = resolve("src/renderer/js/mmj.js")

  return {
    name: "optional-mmj-module",
    resolveId(source: string, importer?: string) {
      const normalizedSource = source.replace(/\\/g, "/")
      const normalizedImporter = (importer || "").replace(/\\/g, "/")
      const isMmjFromUtils = normalizedSource === "./mmj.js" && normalizedImporter.endsWith("/src/renderer/js/mmjUtils.ts")
      const isDirectMmjPath = normalizedSource.endsWith("/src/renderer/js/mmj.js")
      if ((isMmjFromUtils || isDirectMmjPath) && !existsSync(mmjPath)) {
        return virtualId
      }
      return null
    },
    load(id: string) {
      if (id === virtualId) {
        return "export {}"
      }
      return null
    }
  }
}

// Some page scripts and workers run serialized functions in a second JavaScript realm.
// Preserve their identifiers and expressions when reducing production bundle size.
const compactOutput = { minifyWhitespace: true, minifyIdentifiers: false, minifySyntax: false }

function fileRuntimeDefines(command: string) {
  const devDir: string | undefined = command === "serve"
    ? requireDependency("./scripts/dev-file-runtime.cjs").startDevRuntime()
    : undefined
  const stage = resolve(devDir ?? "resources/file-runtime", "stage")
  const manifest = resolve(stage, "manifest.json")
  const available = !!devDir || existsSync(manifest)
  const key = devDir
    ? readFileSync(resolve(devDir, "runtime-public.pem"), "utf8")
    : available ? requireDependency("./scripts/file-runtime.cjs").publicKey() : ""
  const raw = available ? readFileSync(manifest) : undefined
  const meta = raw && JSON.parse(raw.toString("utf8"))
  const pin = meta?.target === "win32-x64"
    ? requireDependency("./scripts/file-sandbox.cjs").verify(meta)
    : undefined
  return {
    __CMB_FILE_SANDBOX_SHA256__: JSON.stringify(pin ?? ""),
    __CMB_DEV_RUNTIME_ROOT__: JSON.stringify(devDir ? stage : ""),
    __CMB_RUNTIME_PUBLIC_KEY__: JSON.stringify(key),
    __CMB_RUNTIME_SHA256__: JSON.stringify(
      raw ? createHash("sha256").update(raw).digest("hex") : ""
    )
  }
}

export default defineConfig(({ command }) => ({
  main: {
    define: fileRuntimeDefines(command),
    esbuild: command === "build" ? compactOutput : undefined,
    // Bundle all dependencies into the main process
    build: {
      minify: command === "build" ? "esbuild" : false,
      externalizeDeps: {
        exclude: [
          "decode-named-character-reference", "micromark-util-decode-numeric-character-reference",
          "micromark", "micromark-extension-gfm",
          "remark-gfm", "remark-parse", "remark-rehype", "unified", "unbash"
        ]
      },
      lib: {
        entry: {
          index: "src/main/index.ts",
          "bot-browser-toolbar-preload": "src/main/bots/browser-toolbar-preload.ts",
          "git-push-terminal-preload": "src/main/services/git-push-terminal-preload.ts",
          "git-push-terminal-host": "src/main/services/git-push-terminal-host.ts",
          "browser-native-host": "src/main/browser/chrome/browser-native-host-entry.ts",
          "pty-host": "src/main/pty-host.ts",
          "code-exec-helper": "src/main/code-exec/helper-entry.ts",
          "design-canvas-plugin-worker": "src/main/services/design/canvas/plugin-worker-entry.ts",
          "requirement-design-worker": "src/main/services/design/requirement-worker.ts",
          ...(process.env.CMB_BOTS_E2E === "1" ? { "bots-browser-e2e": "tests/support/bots-browser-e2e-entry.ts" } : {}),
          ...(process.env.CMB_BOT_APP_E2E === "1" ? { "bots-app-e2e": "tests/support/bots-app-e2e-entry.ts" } : {})
        },
        formats: ["cjs"]
      },
      rollupOptions: {
        external: ["electron", "node-pty"],
        plugins: [
          { name: "bundled-playwright-mcp-catalog", buildStart: generatePlaywrightMcpCatalog },
          copyResources()
        ]
      }
    }
  },
  preload: {
    esbuild: command === "build" ? compactOutput : undefined,
    build: {
      minify: command === "build" ? "esbuild" : false,
      lib: {
        entry: {
          index: "src/preload/index.ts",
          "design-canvas": "src/preload/design-canvas.ts",
          "design-canvas-import": "src/preload/design-canvas-import.ts",
          "design-canvas-codegen": "src/preload/design-canvas-codegen.ts",
          "design-canvas-preview": "src/preload/design-canvas-preview.ts",
          "design-canvas-plugin-ui": "src/preload/design-canvas-plugin-ui.ts"
        },
        formats: ["cjs"]
      }
    }
  },
  renderer: {
    esbuild: command === "build" ? compactOutput : undefined,
    build: { minify: command === "build" ? "esbuild" : false },
    cacheDir: resolve("node_modules/.vite/renderer"),
    // Run the same Virtuoso transform in dev instead of pre-bundling past it.
    optimizeDeps: { exclude: ["react-virtuoso"] },
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
      __CHAT_HIGHLIGHT_GRAMMARS__: JSON.stringify(collectMarkdownHighlightGrammars())
      // __APP_VERSION__: app.getVersion(),
    },
    resolve: {
      alias: {
        // Both dev and built Web Workers need the decoder without DOM dependencies.
        "decode-named-character-reference": requireDependency.resolve("decode-named-character-reference"),
        "@": resolve("src/renderer/src"),
        "@renderer": resolve("src/renderer/src")
      }
    },
    plugins: [
      { name: "dev-zhaohu", apply: "serve", async configureServer(server) {
        if (process.env.NODE_ENV_ELECTRON_VITE === "development" && process.env.npm_lifecycle_event !== "dev:real-im" && process.env.CMB_DEV_ZHAOHU !== "real")
          await (await import("./scripts/dev-zhaohu")).configureDevZhaohu(server)
      } },
      optionalMmjModule(), createDesignVectorPreviewVitePlugin(), virtuosoResizeAnchor(), react(), tailwindcss()
    ],
    server: {
      host: "127.0.0.1",
      fs: {
        // Worktrees may share node_modules through a symlink; allow its static assets too.
        allow: [resolve("."), realpathSync(resolve("node_modules"))]
      },
      watch: {
        ignored: [
          "**/dist/**",
          "**/out/**",
          "**/build/**",
          "**/tmp/**",
          "**/temp/**",
          "**/resources/bin/**",
          "**/src/renderer/.vite/**"
        ]
      },
      proxy: {
      }
    }
  }
}))
