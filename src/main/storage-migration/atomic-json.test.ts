import { mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { writeJsonAtomic } from "./filesystem"

it("removes a fully written temporary JSON file when syncing it fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "storage-atomic-"))
  const path = join(dir, "receipt.json")
  try {
    await writeFile(path, "original")
    const original = await open(path, "r")
    const prototype = Object.getPrototypeOf(original) as typeof original
    await original.close()
    const failure = Object.assign(new Error("disk full during sync"), { code: "ENOSPC" })
    const sync = vi.spyOn(prototype, "sync").mockRejectedValueOnce(failure)
    try {
      await expect(writeJsonAtomic(path, { body: "x".repeat(64000) })).rejects.toBe(failure)
    } finally {
      sync.mockRestore()
    }
    expect(await readdir(dir)).toEqual(["receipt.json"])
    expect(await readFile(path, "utf8")).toBe("original")
    await writeJsonAtomic(path, { ok: true })
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ ok: true })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
