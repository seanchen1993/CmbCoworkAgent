import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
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
