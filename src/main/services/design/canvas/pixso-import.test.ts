import { mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import AdmZip from "adm-zip"
import type { BrowserWindow } from "electron"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PIXSO_LIMITS } from "../../../../shared/design-canvas-pixso-ipc"
import { CanvasPixsoImporter, readPixsoBundle } from "./pixso-import"

const { pick, decode } = vi.hoisted(() => ({ pick: vi.fn(), decode: vi.fn() }))
vi.mock("electron", () => ({ dialog: { showOpenDialog: pick } }))
vi.mock("./decoder-host", () => ({ decodeCanvasInView: decode }))

const json = JSON.stringify([{ id: "1:1", type: "FRAME", name: "画板", children: [] }])
let directory: string
let importer: CanvasPixsoImporter

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "pixso-import-test-"))
  importer = new CanvasPixsoImporter()
  pick.mockReset()
  decode.mockReset()
})
afterEach(async () => {
  await importer.shutdown()
  await rm(directory, { recursive: true, force: true })
})

async function zip(entries: Record<string, string>) {
  const archive = new AdmZip()
  for (const [name, contents] of Object.entries(entries))
    archive.addFile(name, Buffer.from(contents))
  const file = join(directory, "画板.zip")
  await writeFile(file, archive.toBuffer())
  return file
}

describe("Pixso bundle input", () => {
  it("accepts root/one-folder JSON and skips resources without reading their content", async () => {
    const bundled = await zip({
      "导出/design.json": json,
      "导出/assets/unused.json": "invalid JSON",
      "导出/assets/corrupt.png": "invalid image",
      "导出/assets/script.svg": "<svg><script>throw new Error()</script></svg>",
      "导出/readme.txt": "note"
    })
    expect(await readPixsoBundle(bundled)).toMatchObject({ json, title: "画板" })
    expect(await readPixsoBundle(await zip({ "design.json": json }))).toMatchObject({ json })
    const standalone = join(directory, "直接打开.json")
    await writeFile(standalone, "\uFEFF" + json)
    expect(await readPixsoBundle(standalone)).toEqual({ kind: "pixso", json, title: "直接打开" })
  })

  it("rejects missing or multiple candidates, traversal, corrupt ZIP and bad CRC", async () => {
    await expect(readPixsoBundle(await zip({ "assets/ignored.json": json }))).rejects.toThrow(
      "找不到 Pixso JSON"
    )
    await expect(
      readPixsoBundle(await zip({ "design.json": json, "wrapper/another.json": json }))
    ).rejects.toThrow("多个候选")
    const unsafe = await zip({ "aa/design.json": json })
    const bytes = await readFile(unsafe)
    for (
      let index = bytes.indexOf("aa/design.json");
      index !== -1;
      index = bytes.indexOf("aa/design.json", index + 2)
    )
      bytes.write("..", index)
    await writeFile(unsafe, bytes)
    await expect(readPixsoBundle(unsafe)).rejects.toThrow("无效路径")
    const corrupt = await zip({ "design.json": json })
    const invalidCrc = await readFile(corrupt)
    const centralDirectory = invalidCrc.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    invalidCrc.writeUInt32LE(0, centralDirectory + 16)
    await writeFile(corrupt, invalidCrc)
    await expect(readPixsoBundle(corrupt)).rejects.toThrow("校验失败")
    await writeFile(corrupt, "not a ZIP")
    await expect(readPixsoBundle(corrupt)).rejects.toThrow()
  })

  it("enforces archives, declared expansion, entry counts and JSON caps", async () => {
    const archive = await zip({ "design.json": json })
    await truncate(archive, PIXSO_LIMITS.zip + 1)
    await expect(readPixsoBundle(archive)).rejects.toThrow("32 MiB")
    const oversized = join(directory, "large.json")
    await writeFile(oversized, json)
    await truncate(oversized, PIXSO_LIMITS.json + 1)
    await expect(readPixsoBundle(oversized)).rejects.toThrow("8 MiB")
    await expect(
      readPixsoBundle(await zip({ "design.json": " ".repeat(PIXSO_LIMITS.json + 1) }))
    ).rejects.toThrow("8 MiB")
    const excessive = await zip(
      Object.fromEntries(
        Array.from({ length: PIXSO_LIMITS.entries + 1 }, (_, index) => [`assets/${index}.png`, ""])
      )
    )
    await expect(readPixsoBundle(excessive)).rejects.toThrow("数量过多")
    const declared = await zip({ "assets/unused.png": "unused", "design.json": json })
    const bytes = await readFile(declared)
    const centralDirectory = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    bytes.writeUInt32LE(PIXSO_LIMITS.expanded + 1, centralDirectory + 24)
    await writeFile(declared, bytes)
    await expect(readPixsoBundle(declared)).rejects.toThrow("128 MiB")
  })
})

describe("Pixso job lifecycle", () => {
  const owner = { webContents: { id: 12 } } as BrowserWindow
  const target = { mode: "insert", sessionId: "ds_target", attachmentId: "lease" } as const

  it("cancels a picker-stage job before decoding", async () => {
    const shown = Promise.withResolvers<void>()
    const picker = Promise.withResolvers<{ canceled: boolean; filePaths: string[] }>()
    pick.mockImplementation(() => {
      shown.resolve()
      return picker.promise
    })
    const staging = importer.stage(
      owner,
      "cancel",
      directory,
      { mode: "new" },
      () => {},
      () => {}
    )
    await shown.promise
    importer.cancelOwner(owner.webContents.id)
    picker.resolve({ canceled: false, filePaths: ["/ignored.json"] })
    await expect(staging).resolves.toBeNull()
    expect(decode).not.toHaveBeenCalled()
  })

  it("binds commit to the owner, attachment and command, and retries a revision conflict once confirmed", async () => {
    const path = join(directory, "target.json")
    await writeFile(path, json)
    pick.mockResolvedValue({ canceled: false, filePaths: [path] })
    decode.mockResolvedValue({
      scene: "fixture",
      pages: [{ frames: [{ id: "a" }, { id: "b" }] }],
      diagnostics: []
    })
    const stage = await importer.stage(
      owner,
      "insert",
      directory,
      target,
      () => {},
      () => {}
    )
    expect(stage?.rootCount).toBe(2)
    const command = { ...target, jobId: "insert", commandId: "cmd", baseRevision: 0 }
    const apply = vi.fn()
    apply
      .mockResolvedValueOnce({ status: "conflict", revision: 1 })
      .mockResolvedValue({ status: "inserted", revision: 2 })
    expect(() => importer.commit(55, command, apply)).toThrow("任务已失效")
    expect(() => importer.commit(12, { ...command, attachmentId: "changed" }, apply)).toThrow(
      "目标已变更"
    )
    await expect(importer.commit(12, command, apply)).resolves.toEqual({
      status: "conflict",
      revision: 1
    })
    const retry = { ...command, baseRevision: 1 }
    const results = await Promise.all([
      importer.commit(12, retry, apply),
      importer.commit(12, retry, apply)
    ])
    expect(results).toEqual([
      { status: "inserted", revision: 2 },
      { status: "inserted", revision: 2 }
    ])
    expect(apply).toHaveBeenCalledTimes(2)
    expect(() => importer.commit(12, { ...command, commandId: "duplicate" }, apply)).toThrow(
      "命令已绑定"
    )
  })
})
