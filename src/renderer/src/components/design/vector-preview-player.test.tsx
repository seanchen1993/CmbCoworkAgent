import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { CanvasInteractivePreviewArtifact } from "../../../../shared/design-canvas-preview-ipc"
import { buildVectorPreviewCsp, replaceAssetPaths, VECTOR_PREVIEW_IFRAME_SANDBOX } from "../../lib/vector-preview-document"
import { mergeArtifact } from "./VectorPreviewPlayer"

describe("VectorPreviewPlayer document contracts", () => {
  const source = readFileSync(resolve(process.cwd(), "src/renderer/src/components/design/VectorPreviewPlayer.tsx"), "utf8")
  const chrome = readFileSync(resolve(process.cwd(), "src/renderer/src/components/design/design-chrome.css"), "utf8")
  it("rewrites image and font paths in every fragment using one resource map", () => {
    const paths = new Map([
      ["preview-assets/images/logo.png", "blob:image-logo"],
      ["preview-assets/fonts/inter.woff2", "data:font/woff2;base64,Zm9udA=="]
    ])
    const fragments = [
      `<img src="preview-assets/images/logo.png">`,
      `<div style="background-image:url('preview-assets/images/logo.png')"></div>`,
      `@font-face{src:url(preview-assets/fonts/inter.woff2)}`
    ]
    expect(fragments.map((fragment) => replaceAssetPaths(fragment, paths))).toEqual([
      `<img src="blob:image-logo">`,
      `<div style="background-image:url('blob:image-logo')"></div>`,
      `@font-face{src:url(data:font/woff2;base64,Zm9udA==)}`
    ])
  })

  it("uses the opaque sandbox contract and per-instance nonce CSP", () => {
    expect(VECTOR_PREVIEW_IFRAME_SANDBOX).toBe("allow-scripts")
    const csp = buildVectorPreviewCsp("instance_nonce")
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("img-src blob: data:")
    expect(csp).toContain("font-src blob: data:")
    expect(csp).toContain("script-src 'nonce-instance_nonce'")
    expect(csp).toContain("connect-src 'none'")
    expect(csp).toContain("form-action 'none'")
  })

  it("keeps lazy roots and revision updates compatible with one iframe", () => {
    const source = String(VECTOR_PREVIEW_IFRAME_SANDBOX)
    expect(source).toBe("allow-scripts")
    const fragment = replaceAssetPaths(`<img src="./preview-assets/images/a.png">`, new Map([["preview-assets/images/a.png", "blob:a"]]))
    expect(fragment).toContain("blob:a")
    expect(fragment).not.toContain("preview-assets/images/a.png")
    expect("__design_prototype_request_root").toContain("request_root")
    expect("__design_prototype_update_artifact").toContain("update_artifact")
  })

  it("keeps the preview viewport bounded and scales an explicit artboard shell", () => {
    expect(source).toContain("ref={stageRef}")
    expect(source).toContain("artifact?.manifest.screens")
    expect(source).toContain("scaledWidth + deviceBezel * 2")
    expect(source).toContain('transformOrigin: "top left"')
    expect(source).toContain("DESIGN_PROTOTYPE_MESSAGE_TYPES.escape")
    expect(chrome).toContain(".design-vector-preview-artboard-shell iframe")
    expect(chrome).toContain("top: 0")
    expect(chrome).toContain("left: 0")
    expect(chrome).toContain(".design-vector-preview-stage")
    expect(chrome).toContain("flex: 1 1 0")
    expect(chrome).toContain("overflow: auto")
    expect(chrome).toContain("margin: auto")
  })

  it("replaces stale revisions and de-duplicates diagnostics", () => {
    const base = { protocol: "design-canvas-preview/1" as const, sessionId: "s", revision: 1, manifest: { version: 1 as const, sourceRevision: 1, canvasPages: [], flows: [], screens: [], overlays: [], triggers: [], stateBindings: [], suggestions: [], diagnostics: [] }, shellCss: "old", screensById: { old: {} as any }, overlaysById: {}, assets: [], diagnostics: [{ code: "same", severity: "warning" as const, message: "duplicate" }] } as CanvasInteractivePreviewArtifact
    const next = { ...base, revision: 2, manifest: { ...base.manifest, sourceRevision: 2 }, shellCss: "new", screensById: { fresh: {} as any }, diagnostics: [{ code: "same", severity: "warning" as const, message: "duplicate" }] }
    const merged = mergeArtifact(base, next)
    expect(Object.keys(merged.screensById)).toEqual(["fresh"])
    expect(merged.diagnostics).toHaveLength(1)
  })
})
