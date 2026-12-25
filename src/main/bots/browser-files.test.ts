import { link, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Download } from "playwright"
import { expect, it, vi } from "vitest"
import { saveBrowserDownload } from "./browser-files"

// Exercise the Windows cross-volume fallback even if the test machine has one disk.
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>()
  return { ...fs, link: vi.fn(fs.link) }
})

it.each([false, true])("publishes a cross-volume download only while authorized (revoke=%s)", async revoke => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "bot-cross-volume-")))
  const controller = new AbortController()
  const destination = join(root, "downloads", "result.txt")
  const download = { saveAs: async (file: string) => writeFile(file, "snapshot") } as Download
  const native = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  vi.mocked(link)
    .mockRejectedValueOnce(Object.assign(new Error("different volume"), { code: "EXDEV" }))
    .mockImplementationOnce(async (file, target) => {
      await native.link(file, target)
      if (revoke) controller.abort()
    })
  try {
    const saving = saveBrowserDownload(download, "result.txt", async () => root, controller.signal)
    if (revoke) {
      await expect(saving).rejects.toMatchObject({ name: "AbortError" })
      expect(await readdir(join(root, "downloads"))).toEqual([])
    } else {
      await saving
      expect(await readFile(destination, "utf8")).toBe("snapshot")
      expect(await readdir(join(root, "downloads"))).toEqual(["result.txt"])
    }
    expect(link).toHaveBeenCalledTimes(2)
  } finally {
    vi.mocked(link).mockReset()
    await rm(root, { recursive: true, force: true })
  }
})
