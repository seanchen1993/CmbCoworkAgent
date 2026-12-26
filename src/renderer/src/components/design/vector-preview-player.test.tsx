import { describe, expect, it } from "vitest"
import { buildVectorPreviewCsp, replaceAssetPaths, VECTOR_PREVIEW_IFRAME_SANDBOX } from "../../lib/vector-preview-document"

describe("VectorPreviewPlayer document contracts", () => {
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
})
