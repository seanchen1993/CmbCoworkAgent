import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { saveWorkbenchResult, workbenchFile } from "./workbench-files"

let root: string, workspace: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "workbench-file-"))
  workspace = join(root, "current")
  await mkdir(workspace)
  await writeFile(join(workspace, "input.txt"), "original")
  await writeFile(join(root, "private.txt"), "outside")
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it("resolves uploads only against the caller's workspace", async () => {
  const input = join(workspace, "input.txt")
  expect(await workbenchFile(workspace, input)).toBe(await realpath(input))
  expect(await workbenchFile(workspace, "input.txt")).toBe(await realpath(input))
  await expect(workbenchFile(workspace, "../private.txt")).rejects.toThrow("工作目录")
  await expect(workbenchFile(undefined, input)).rejects.toThrow("工作目录")
})

it("checks resolved directories for both inputs and outputs", async () => {
  const link = join(workspace, "outside")
  await symlink(root, link, process.platform === "win32" ? "junction" : "dir")
  await expect(workbenchFile(workspace, "outside/private.txt")).rejects.toThrow("工作目录")
  await expect(workbenchFile(workspace, "outside/copy.txt", true)).rejects.toThrow("工作目录")
})

it("does not overwrite a user file or write a result after revocation", async () => {
  const ok = () => undefined
  await expect(saveWorkbenchResult(workspace, "input.txt", "bad", ok)).rejects.toMatchObject({
    code: "EEXIST"
  })
  expect(await readFile(join(workspace, "input.txt"), "utf8")).toBe("original")
  await expect(
    saveWorkbenchResult(workspace, "out.txt", "bad", () => {
      throw new Error("revoked")
    })
  ).rejects.toThrow("revoked")
  await saveWorkbenchResult(workspace, "out.txt", "approved", ok)
  expect(await readFile(join(workspace, "out.txt"), "utf8")).toBe("approved")
})
