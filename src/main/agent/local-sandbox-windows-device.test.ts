import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { LocalSandbox } from "./local-sandbox"

const roots: string[] = []
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "cmb-device-writes-"))
  roots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe.runIf(process.platform === "win32")("Windows file-tool device targets", () => {
  it("rejects requested and hook-rewritten writes and edits before approval or mutation", async () => {
    const root = await fixture()
    const mutations = vi.fn()
    const approvals = vi.fn(async () => true)
    const sandbox = new LocalSandbox({ rootDir: root, onFileMutation: mutations })
    sandbox.setOrchestrator({ approveFileOp: approvals } as never)
    const hooks = vi.spyOn(
      sandbox as unknown as {
        runPreToolUseHook: () => Promise<unknown>
      },
      "runPreToolUseHook"
    )
    const original = join(root, "original.txt")
    await writeFile(original, "original")

    const reserved = join(root, "new-parent", "Nul.log", "child")
    expect((await sandbox.write(join(root, "nul"), "contents")).error).toMatch(
      /reserved device name/i
    )
    expect((await sandbox.write(reserved, "contents")).error).toMatch(/reserved device name/i)
    expect((await sandbox.edit(reserved, "a", "b")).error).toMatch(/reserved device name/i)
    expect(hooks).not.toHaveBeenCalled()
    hooks.mockResolvedValue({ updatedInput: { filePath: reserved } })
    expect((await sandbox.write(join(root, "new-file"), "a")).error).toMatch(
      /reserved device name/i
    )
    expect((await sandbox.edit(original, "original", "b")).error).toMatch(/reserved device name/i)
    expect(hooks).toHaveBeenCalledTimes(2)
    expect(approvals).not.toHaveBeenCalled()
    expect(mutations).not.toHaveBeenCalled()
    expect(await readFile(original, "utf8")).toBe("original")
    expect(await readdir(root)).toEqual(["original.txt"])
  })

  it.each([false, true])(
    "returns per-entry errors for mixed uploads (isolated: %s)",
    async (isolated) => {
      const root = await fixture()
      const mutations = vi.fn()
      const sandbox = new LocalSandbox({
        rootDir: root,
        onFileMutation: mutations,
        worktreeIsolation: isolated
          ? {
              workspaceRoot: root,
              worktreeRoot: root,
              commonDir: join(root, ".git"),
              branch: "test"
            }
          : undefined
      })
      const paths = ["null", "bad/NUL", "COM10.txt", "NUL.dir/new", "annul"].map((p) =>
        join(root, p)
      )
      const results = await sandbox.uploadFiles(
        paths.map((p, index) => [p, Buffer.from(String(index))])
      )
      expect(results.map((r) => r.path)).toEqual(paths)
      expect(results.map((r) => r.error)).toEqual([
        null,
        "invalid_path",
        null,
        "invalid_path",
        null
      ])
      expect((await readdir(root)).sort()).toEqual(["COM10.txt", "annul", "null"])
      for (const i of [0, 2, 4]) {
        expect(await readFile(paths[i], "utf8")).toBe(String(i))
        expect(mutations).toHaveBeenCalledWith(paths[i], "upload")
      }
      expect(mutations).toHaveBeenCalledTimes(3)
    }
  )

  it("keeps reserved names out of automatic spills and direct internal artifact writes", async () => {
    const root = await fixture()
    const managed = join(root, "managed")
    const sandbox = new LocalSandbox({
      rootDir: root,
      largeToolResultsDir: managed,
      internalArtifactRoots: [managed]
    })
    const target = join(managed, "side-effect", "Nul", "child")
    expect((await sandbox.write("/large_tool_results/NUL", "payload")).error).toBeTruthy()
    expect((await sandbox.writeInternalArtifact(target, "payload")).error).toBeTruthy()
    expect((await sandbox.appendInternalArtifact(target, "payload")).error).toBeTruthy()
    expect(await readdir(root)).toEqual([])
    expect((await sandbox.write("/large_tool_results/call-id", "ok")).error).toBeUndefined()
    expect(await readFile(join(managed, "call-id"), "utf8")).toBe("ok")
  })
})

it.skipIf(process.platform === "win32")("allows an ordinary POSIX file named nul", async () => {
  const root = await fixture()
  const sandbox = new LocalSandbox({ rootDir: root })
  expect((await sandbox.write(join(root, "nul"), "ok")).error).toBeUndefined()
  expect(await readFile(join(root, "nul"), "utf8")).toBe("ok")
})
