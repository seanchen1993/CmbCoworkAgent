import { mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { copyManifest, scanStorageTree } from "./filesystem"
import * as stagedFile from "./staged-file-rename"

describe("migration file progress", () => {
  let root: string
  let source: string
  let target: string

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "cmb-migration-progress-")))
    source = join(root, "source")
    target = join(root, "payload")
    await Promise.all([mkdir(source), mkdir(target)])
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  it("distinguishes discovery from hashing and delivers the final count within a throttle interval", async () => {
    vi.spyOn(performance, "now").mockReturnValue(10)
    const names = Array.from({ length: 12 }, (_, index) => String(index))
    await Promise.all(names.map((name) => writeFile(join(source, name), name)))
    const progress = vi.fn()
    const tree = await scanStorageTree(source, undefined, (name) => name !== "1", progress)
    expect(tree.files).toHaveLength(11)
    expect(progress.mock.calls).toEqual([[0], [0, 11], [11, 11]])
  })

  it("shows zero counts for an empty tree", async () => {
    const scan = vi.fn()
    const copy = vi.fn()
    const tree = await scanStorageTree(source, undefined, undefined, scan)
    await copyManifest(source, target, tree, undefined, copy)
    expect(scan.mock.calls).toEqual([[0], [0, 0]])
    expect(copy.mock.calls).toEqual([[0, 0, 0, 0]])
  })

  it("counts verified reused files separately from newly written files", async () => {
    const names = ["existing", "stale", "fresh"]
    await Promise.all(names.map((name) => writeFile(join(source, name), name)))
    await writeFile(join(target, "existing"), "existing")
    await writeFile(join(target, "stale"), "previous bytes")
    const tree = await scanStorageTree(source)
    const progress = vi.fn()
    await copyManifest(source, target, tree, undefined, progress)
    expect(progress.mock.calls[0]).toEqual([0, 0, 3, 0])
    expect(progress).toHaveBeenLastCalledWith(2, 1, 3, 0)
    expect(await readFile(join(target, "stale"), "utf8")).toBe("stale")
    await copyManifest(source, target, tree, undefined, progress)
    expect(progress).toHaveBeenLastCalledWith(0, 3, 3, 0)
  })

  it("does not count an interrupted copy as completed", async () => {
    await writeFile(join(source, "missing"), "bytes")
    const tree = await scanStorageTree(source)
    await unlink(join(source, "missing"))
    const progress = vi.fn()
    await expect(copyManifest(source, target, tree, undefined, progress)).rejects.toMatchObject({
      code: "ENOENT"
    })
    expect(progress.mock.calls).toEqual([[0, 0, 1, 0]])
  })

  it("keeps a waiting file visible when another worker finishes", async () => {
    await Promise.all(["held", "other"].map((name) => writeFile(join(source, name), name)))
    const tree = await scanStorageTree(source)
    let time = 0
    vi.spyOn(performance, "now").mockImplementation(() => (time += 200))
    let onLock!: () => void
    let onCopy!: () => void
    const lockObserved = new Promise<void>((resolve) => {
      onLock = resolve
    })
    const peerCopied = new Promise<void>((resolve) => {
      onCopy = resolve
    })
    vi.spyOn(stagedFile, "renameStagedFile").mockImplementation(
      async (temp, payload, name, _signal, setWaiting) => {
        if (name === "held") {
          setWaiting?.(true)
          onLock()
          await peerCopied
          await rename(temp, join(payload, name))
          setWaiting?.(false)
        } else {
          await lockObserved
          await rename(temp, join(payload, name))
          setImmediate(onCopy)
        }
      }
    )
    const progress = vi.fn()
    await copyManifest(source, target, tree, undefined, progress)
    expect(progress.mock.calls).toEqual([
      [0, 0, 2, 0],
      [0, 0, 2, 1],
      [1, 0, 2, 1],
      [1, 0, 2, 0],
      [2, 0, 2, 0]
    ])
  })
})
