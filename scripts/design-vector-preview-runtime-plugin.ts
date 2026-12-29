import { buildSync } from "esbuild"
import { resolve } from "node:path"
import type { Plugin as EsbuildPlugin } from "esbuild"
import type { Plugin as VitePlugin } from "vite"

export const DESIGN_VECTOR_PREVIEW_RUNTIME_ID = "virtual:design-canvas-vector-preview-runtime"

const DESIGN_VECTOR_PREVIEW_RUNTIME_RESOLVED_ID = `\0${DESIGN_VECTOR_PREVIEW_RUNTIME_ID}`
const DESIGN_VECTOR_PREVIEW_RUNTIME_TEST_RESOLVED_ID = "\0design-canvas-vector-preview-runtime-test"
const DESIGN_VECTOR_PREVIEW_RUNTIME_ESBUILD_NAMESPACE = "design-vector-preview-runtime"
const DESIGN_VECTOR_PREVIEW_RUNTIME_ESBUILD_PATH = "design-canvas-vector-preview-runtime"

function buildDesignVectorPreviewRuntimeIife(): string {
  const result = buildSync({
    entryPoints: [resolve("src/renderer/src/lib/vector-preview-runtime.ts")],
    bundle: true,
    format: "iife",
    globalName: "DesignCanvasVectorPreviewRuntime",
    target: "es2020",
    write: false,
    minifySyntax: false,
    minifyWhitespace: false
  })
  return result.outputFiles[0]?.text ?? ""
}

function runtimeSourceModule(): string {
  return `export default ${JSON.stringify(buildDesignVectorPreviewRuntimeIife())}`
}

export function createDesignVectorPreviewVitePlugin(): VitePlugin {
  return {
    name: "design-canvas-vector-preview-runtime",
    resolveId(id: string) {
      return id === DESIGN_VECTOR_PREVIEW_RUNTIME_ID
        ? DESIGN_VECTOR_PREVIEW_RUNTIME_RESOLVED_ID
        : null
    },
    load(id: string) {
      return id === DESIGN_VECTOR_PREVIEW_RUNTIME_RESOLVED_ID ? runtimeSourceModule() : null
    }
  }
}

export function createDesignVectorPreviewVitestStubPlugin(): VitePlugin {
  return {
    name: "design-canvas-vector-preview-runtime-test",
    resolveId(id: string) {
      return id === DESIGN_VECTOR_PREVIEW_RUNTIME_ID
        ? DESIGN_VECTOR_PREVIEW_RUNTIME_TEST_RESOLVED_ID
        : undefined
    },
    load(id: string) {
      return id === DESIGN_VECTOR_PREVIEW_RUNTIME_TEST_RESOLVED_ID ? 'export default ""' : undefined
    }
  }
}

export function createDesignVectorPreviewEsbuildPlugin(): EsbuildPlugin {
  return {
    name: "design-canvas-vector-preview-runtime-esbuild",
    setup(build) {
      build.onResolve(
        { filter: /^virtual:design-canvas-vector-preview-runtime$/ },
        () => ({
          path: DESIGN_VECTOR_PREVIEW_RUNTIME_ESBUILD_PATH,
          namespace: DESIGN_VECTOR_PREVIEW_RUNTIME_ESBUILD_NAMESPACE
        })
      )
      build.onLoad(
        { filter: /^design-canvas-vector-preview-runtime$/, namespace: DESIGN_VECTOR_PREVIEW_RUNTIME_ESBUILD_NAMESPACE },
        () => ({
          contents: runtimeSourceModule(),
          loader: "js"
        })
      )
    }
  }
}
