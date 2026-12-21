import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
  const { localizeCaptureAssets } = await import("./capture-assets")
  const directory = await mkdtemp(join(tmpdir(), "css-startup-"))
  try {
    const capture = (html: string) =>
      localizeCaptureAssets({
        directory,
        html,
        pageUrl: "https://site.test/",
        signal: new AbortController().signal,
        fetch: vi.fn()
      })
    await capture("<p>plain text</p>")
    expect(loaded).not.toHaveBeenCalled()
    await capture('<p style="color:red">styled</p>')
    expect(loaded).toHaveBeenCalledOnce()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
  const { indexCss } = await import("./document-index")
  expect(indexCss(".headline { color: red }", "test")[0].tokens).toContain(".headline")
  expect(loaded).toHaveBeenCalledOnce()
})
