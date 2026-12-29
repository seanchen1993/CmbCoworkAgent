import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { CanvasPluginSurfaceChrome } from "./CanvasPluginSurfaceChrome"

const source = readFileSync(resolve(process.cwd(), "src/renderer/src/components/design/DesignCanvasHost.tsx"), "utf8")

describe("DesignCanvasHost plugin surface", () => {
  it("uses a registered surface host and a bounded right-hand slot", () => {
    expect(source).toContain("registerSurfaceHost?.(true, hostId)")
    expect(source).toContain("disposeForCanvas?.(hostId)")
    expect(source).toContain("contentRow")
    expect(source).toContain("pluginSlot")
    expect(source).toContain("setSurfaceBounds?.")
    expect(source).toContain("CanvasPluginSurfaceChrome")
    expect(source).toContain("isDesignCanvasOccluded(contentRow.current?.getBoundingClientRect()")
  })

  it("does not unhide the native surface while the host unmounts", () => {
    expect(source).not.toContain("return () => window.api.designCanvasPlugins?.setModalVisibility?.(false)")
    expect(source).toContain("setSurfaceVisibility?.(false, hostId)")
    expect(source).toContain("registerSurfaceHost?.(false, hostId)")
  })

  it("renders trusted title and close chrome", () => {
    const markup = renderToStaticMarkup(<CanvasPluginSurfaceChrome pluginId="pixso.demo" name="Pixso 代码生成(HTML)" />)
    expect(markup).toContain("Pixso 代码生成(HTML)")
    expect(markup).toContain('aria-label="关闭 Pixso 代码生成(HTML)"')
    expect(markup).toContain("×")
  })
})
