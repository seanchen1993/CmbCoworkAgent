import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { unsupportedStorageAttribute, WindowsStorageInspection } from "./windows-stream-inspection"

it("blocks encrypted files and directories regardless of their other NTFS attributes", () => {
  expect(unsupportedStorageAttribute(0x4020)).toBe("EFS 加密") // encrypted archive file
  expect(unsupportedStorageAttribute(0x4010)).toBe("EFS 加密") // encrypted directory
  expect(unsupportedStorageAttribute(0x4400)).toBe("EFS 加密")
  expect(unsupportedStorageAttribute(0x410)).toBe("Windows 重解析点")
  expect(unsupportedStorageAttribute(0x20)).toBeUndefined()
})

it.runIf(process.platform === "win32")(
  "keeps earlier batches protected through the final batch and releases all handles together",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "cmb-held-files-")))
    const inspector = new WindowsStorageInspection()
    const files = Array.from({ length: 130 }, (_, index) => ({ name: String(index) + ".txt" }))
    try {
      await Promise.all(files.map((file) => writeFile(join(root, file.name), "content")))
      await inspector.holdFiles(root, files)
      for (const index of [0, 127, 128, 129]) {
        await expect(writeFile(join(root, files[index].name), "changed")).rejects.toMatchObject({
          code: "EBUSY"
        })
      }
      await inspector.closeAndWait()
      await Promise.all(files.map((file) => writeFile(join(root, file.name), "released")))
    } finally {
      await inspector.closeAndWait()
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000
)

it.runIf(process.platform === "win32")(
  "rejects old writers and protects exactly the claimed source inodes until unlink",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "cmb-release-handles-")))
    const inspector = new WindowsStorageInspection()
    try {
      const files = await Promise.all(["first", "second"].map(async (name) => {
        const path = join(root, name)
        await writeFile(path, name)
        const st = await lstat(path, { bigint: true })
        return { path, id: [st.dev, st.ino].join(":") }
      }))
      const writer = await open(files[1].path, "a")
      const unexpected = async () => { throw Error("unexpected cleanup") }
      try {
        await expect(inspector.withReleaseFiles(files, unexpected)).rejects.toThrow("保留")
        await writeFile(files[0].path, "released after partial failure")
      } finally {
        await writer.close()
      }
      await expect(inspector.withReleaseFiles([
        { path: files[0].path, id: files[1].id }
      ], unexpected)).rejects.toThrow("保留")
      await inspector.withReleaseFiles(files, async () => {
        const staged = join(root, "private")
        await rename(files[0].path, staged)
        for (const path of [staged, files[1].path])
          await expect(open(path, "r+")).rejects.toMatchObject({ code: "EBUSY" })
        await unlink(staged)
      })
      await writeFile(files[1].path, "released")
    } finally {
      await inspector.closeAndWait()
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000
)

it.runIf(process.platform === "win32")(
  "inspects parallel files, directories and Unicode long paths for actual NTFS streams",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "cmb-streams-")))
    const inspector = new WindowsStorageInspection()
    try {
      const dir = join(root, ...Array<string>(5).fill("长路径" + "x".repeat(45)))
      const marked = join(dir, "下载.docx")
      const plain = join(dir, "普通.docx")
      await mkdir(dir, { recursive: true })
      await Promise.all([writeFile(marked, "a"), writeFile(plain, "b")])
      await inspector.assertTree(root)
      await writeFile(marked + ":Zone.Identifier", "[ZoneTransfer]\r\nZoneId=3")
      await expect(
        Promise.all([plain, marked, root].map((p) => inspector.mustPreserve(p)))
      ).resolves.toEqual([false, true, false])
      await expect(inspector.assertTree(root)).rejects.toThrow(marked)
      await rm(marked)
      await writeFile(dir + ":project-metadata", "keep")
      await expect(inspector.assertTree(root)).rejects.toThrow(dir)
    } finally {
      inspector.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000
)
