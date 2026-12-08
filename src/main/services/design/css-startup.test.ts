import { expect, it, vi } from "vitest"

const loaded = vi.hoisted(() => vi.fn())
vi.mock("css-tree/dist/csstree.esm", async importOriginal => {
  loaded()
  return importOriginal<typeof import("css-tree")>()
})

it("defers CSS syntax until a patch or capture actually needs it", async () => {
  await Promise.all([
    import("./document-source"),
    import("./capture-assets"),
    import("./patch-context"),
    import("./patch-executor")
  ])
  expect(loaded).not.toHaveBeenCalled()
  const { indexCss } = await import("./document-index")
  expect(indexCss(".headline { color: red }", "test")[0].tokens).toContain(".headline")
  expect(loaded).toHaveBeenCalledOnce()
})
