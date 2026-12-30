import "./windows-fixture"
import { createHash } from "node:crypto"
import { it, expect } from "vitest"
import {
  link,
  lstat,
  mkdir,
  realpath,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inputFormat, materialFormat, prepareSelection, readSelection } from "./files"
import { deliverOnce, recoverDeliveries } from "./delivery"

it("does not silently treat empty or failed selections as zero input", async () => {
  for (const paths of [[], ["missing.txt"]])
    await expect(prepareSelection(paths, () => {})).rejects.toThrow()
})
it("rechecks authorization, never overwrites and cleans its own stage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cmb-deliver-"))
  try {
    const root = join(dir, "journal")
    await recoverDeliveries(root)
    const publish = (path: string, item: Parameters<typeof deliverOnce>[3], check: () => void) =>
      deliverOnce(root, "test", path, item, check)
    const input = join(dir, "source.txt"),
      out = join(dir, "out.txt")
    await writeFile(input, "test")
    const selected = await prepareSelection([input], () => {})
    const [item] = await readSelection(selected, () => {})
    let allowed = true
    await expect(
      publish(out, item, () => {
        if (!allowed) throw Error("revoked")
        allowed = false
      })
    ).rejects.toThrow()
    expect(await readdir(dir)).toEqual(["journal", "source.txt"])
    await expect(publish(join(dir, "out.sh"), item, () => {})).rejects.toThrow()
    await publish(out, item, () => {})
    await expect(publish(out, { ...item, bytes: Buffer.from("other") }, () => {})).rejects.toThrow()
    await expect(deliverOnce(root, "other", out, item, () => {})).rejects.toMatchObject({
      code: "EEXIST"
    })
    await expect(publish(join(dir, "different.txt"), item, () => {})).rejects.toMatchObject({
      code: "EEXIST"
    })
    expect(await readFile(out, "utf8")).toBe("test")
    expect(await readdir(dir)).toHaveLength(3)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it.each(["before", "after", "unknown"])(
  "recovers private staging %s publication without modifying user files",
  async (mode) => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "cmb-journal-")))
    try {
      const id = createHash("sha256").update("operation").digest("hex")
      const stage = join(dir, ".cmb-file-" + id),
        root = join(dir, "journal")
      await mkdir(stage)
      await mkdir(root)
      const { dev, ino } = await lstat(stage, { bigint: true })
      await writeFile(
        join(root, id + ".pending"),
        JSON.stringify({
          dir: stage,
          dev: String(dev),
          ino: mode === "unknown" ? "-1" : String(ino),
          hash: id
        })
      )
      await writeFile(join(stage, "result"), "operation")
      if (mode === "after") await link(join(stage, "result"), join(dir, "out"))
      await recoverDeliveries(root)
      if (mode === "after") expect(await readFile(join(dir, "out"), "utf8")).toBe("operation")
      if (mode === "unknown")
        expect(await readFile(join(stage, "result"), "utf8")).toBe("operation")
      else await expect(lstat(stage)).rejects.toMatchObject({ code: "ENOENT" })
      expect(await readdir(root)).toHaveLength(mode === "unknown" ? 1 : 0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
)

it("preserves safe suffixes and passes unknown formats as opaque bytes", () => {
  expect(inputFormat("work.XLSM")).toBe("xlsm")
  for (const name of ["README", "sample.abc-def", "file.abcdefghijklmnopqrstuvwxyz"]) {
    expect(inputFormat(name)).toBe("bin")
  }
})

it("refuses a same-length replacement after the batch was preflighted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cmb-input-"))
  try {
    const file = join(dir, "selected.csv")
    const replacement = join(dir, "other.csv")
    await writeFile(file, "one")
    await writeFile(replacement, "two")
    const selected = await prepareSelection([file], () => {})
    await rename(replacement, file)
    await expect(readSelection(selected, () => {})).rejects.toThrow("file_changed")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it("selects input formats from authorized signatures without extracting containers", () => {
  expect(materialFormat("txt", Buffer.from("%PDF-1.7"))).toBe("pdf")
  expect(materialFormat("bin", Buffer.from("GIF89a"))).toBe("gif")
  expect(materialFormat("bin", Buffer.from('{"amount":1}'))).toBe("txt")
  expect(materialFormat("bin", Buffer.from([0, 255]))).toBe("bin")
  for (const format of ["docx", "pptx", "xlsm", "ods", "odt", "epub"])
    expect(materialFormat(format, Buffer.from([80, 75, 3, 4]))).toBe(format)
  expect(materialFormat("txt", Buffer.from([80, 75, 3, 4]))).toBe("zip")
})
