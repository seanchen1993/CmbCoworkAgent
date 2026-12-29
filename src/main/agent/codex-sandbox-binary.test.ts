import { mkdtemp, readFile, writeFile, readdir, rm, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { gzipSync } from "node:zlib"
import { afterEach, describe, expect, it } from "vitest"
import { ensureCodexExe, resolveCodexExe } from "./codex-sandbox-binary"

const folders: string[] = []
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "cmb-mods-binary-"))
  folders.push(directory)
  return { directory, executable: join(directory, "codex.exe") }
}
afterEach(async () => {
  for (const directory of folders.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith("cmb-mods-binary-")
    )
      throw Error("Unexpected cleanup path")
    await rm(directory, { recursive: true, force: true })
  }
})
describe("sandbox binary preparation", () => {
  it("uses the packaged executable without an archive or any extraction", async () => {
    const f = await fixture()
    await writeFile(f.executable, "packaged")
    await ensureCodexExe(f.executable)
    expect(await readFile(f.executable, "utf8")).toBe("packaged")
    expect(await readdir(f.directory)).toEqual(["codex.exe"])
  })
  it("keeps the installed path when missing and only allows PATH fallback in development", async () => {
    const f = await fixture()
    expect(resolveCodexExe(f.executable, true, false)).toBe(f.executable)
    expect(resolveCodexExe(f.executable, false, false)).toBeUndefined()
    expect(resolveCodexExe(f.executable, false, true)).toBe(f.executable)
  })
  it("supports older gzip-only installs after an ASAR update", async () => {
    const f = await fixture()
    await writeFile(f.executable + ".gz", gzipSync("legacy"))
    await ensureCodexExe(f.executable)
    expect(await readFile(f.executable, "utf8")).toBe("legacy")
  })
  it("deduplicates concurrent cold starts and installs complete bytes", async () => {
    const f = await fixture()
    await writeFile(`${f.executable}.gz`, gzipSync("fixture-binary"))
    await Promise.all(Array.from({ length: 8 }, () => ensureCodexExe(f.executable)))
    expect(await readFile(f.executable, "utf8")).toBe("fixture-binary")
    expect((await readdir(f.directory)).sort()).toEqual(["codex.exe", "codex.exe.gz"])
  })
  it("keeps the previous binary if decompression fails and cleans its temporary file", async () => {
    const f = await fixture()
    await writeFile(f.executable, "working-binary")
    await utimes(f.executable, new Date(0), new Date(0))
    await writeFile(`${f.executable}.gz`, "invalid-gzip")
    await expect(ensureCodexExe(f.executable)).rejects.toThrow()
    expect(await readFile(f.executable, "utf8")).toBe("working-binary")
    expect((await readdir(f.directory)).sort()).toEqual(["codex.exe", "codex.exe.gz"])
  })
})
