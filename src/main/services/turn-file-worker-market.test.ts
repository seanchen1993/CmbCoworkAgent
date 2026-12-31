import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { expect, it, vi } from "vitest"
import { MARKET_CONTENT_MARKER } from "./market-content"
import { snapshotCaptureFailure } from "./turn-file-store"

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return { ...actual, access: vi.fn(actual.access) }
})

it.each(["absent", "present", "stalled", "over-budget"])(
  "checks ancestor protection before handing snapshots to the worker (%s)", async (state) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "turn-file-market-")))
    const pending = Promise.withResolvers<void>()
    try {
      const relative = path.join("one", "two", "three", "four", "five", "six", "note.txt")
      const file = path.join(root, relative)
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, "saved text\n")
      const marker = path.join(root, "one", MARKET_CONTENT_MARKER)
      if (state === "present") await writeFile(marker, "{}")
      const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
      vi.mocked(access).mockImplementation(async (candidate, mode) => {
        if (candidate === marker && state === "stalled") return pending.promise
        await new Promise(resolve => setTimeout(resolve, state === "over-budget" ? 325 : 85))
        return actual.access(candidate, mode)
      })
      const failure = snapshotCaptureFailure(root, relative, root)
      if (state === "absent" || state === "present") await expect(failure).resolves.toBe(state === "absent" ? undefined : "protected")
      else await expect(failure).rejects.toThrow()
      expect(access).toHaveBeenCalled()
    } finally {
      pending.resolve()
      vi.mocked(access).mockReset()
      await rm(root, { recursive: true, force: true })
    }
  }
)
