import { it, expect } from "vitest"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { publish, readSelection } from "./files"

it("does not silently treat empty or failed selections as zero input", async () => {
  for (const paths of [[], ["missing.txt"]])
    await expect(readSelection(paths, () => {})).rejects.toThrow()
})
it("rechecks authorization, never overwrites and cleans its own stage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cmb-deliver-"))
  try {
    const input = join(dir, "source.txt"),
      out = join(dir, "out.txt")
    await writeFile(input, "test")
    const [item] = await readSelection([input], () => {})
    let allowed = true
    await expect(
      publish(out, item, () => {
        if (!allowed) throw Error("revoked")
        allowed = false
      })
    ).rejects.toThrow()
    expect(await readdir(dir)).toEqual(["source.txt"])
    await expect(publish(join(dir, "out.sh"), item, () => {})).rejects.toThrow()
    await publish(out, item, () => {})
    await expect(publish(out, { ...item, bytes: Buffer.from("other") }, () => {})).rejects.toThrow()
    expect(await readFile(out, "utf8")).toBe("test")
    expect(await readdir(dir)).toHaveLength(2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
