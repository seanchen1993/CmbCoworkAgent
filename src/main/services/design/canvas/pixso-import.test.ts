import { mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import AdmZip from "adm-zip"
import type { BrowserWindow } from "electron"
import sharp from "sharp"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { checkCanvasImagePixels } from "../../../../shared/design-canvas-image"
import { PIXSO_LIMITS, type CanvasPixsoImportFile } from "../../../../shared/design-canvas-pixso-ipc"
import { CanvasPixsoImporter, readPixsoBundle } from "./pixso-import"

const { pick, decode } = vi.hoisted(() => ({ pick: vi.fn(), decode: vi.fn() }))
vi.mock("electron", () => ({ dialog: { showOpenDialog: pick } }))
vi.mock("./decoder-host", () => ({ decodeCanvasInView: decode }))

const json = JSON.stringify([{ id: "1:1", type: "FRAME", name: "画板", children: [] }])
const pngA = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC",
  "base64"
)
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

async function zip(entries: Record<string, string | Buffer>) {
  const archive = new AdmZip()
  for (const [name, contents] of Object.entries(entries))
    archive.addFile(name, Buffer.isBuffer(contents) ? contents : Buffer.from(contents))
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
    await expect(readPixsoBundle(archive)).rejects.toThrow("100 MiB")
    const oversized = join(directory, "large.json")
    await writeFile(oversized, json)
    await truncate(oversized, PIXSO_LIMITS.json + 1)
    await expect(readPixsoBundle(oversized)).rejects.toThrow("100 MiB")
    const oversizedEntryZip = await zip({ "design.json": json })
    const entryBytes = await readFile(oversizedEntryZip)
    const entryCentralDirectory = entryBytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    entryBytes.writeUInt32LE(PIXSO_LIMITS.json + 1, entryCentralDirectory + 24)
    await writeFile(oversizedEntryZip, entryBytes)
    await expect(readPixsoBundle(oversizedEntryZip)).rejects.toThrow("100 MiB")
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
    await expect(readPixsoBundle(declared)).rejects.toThrow("256 MiB")
  })
  it("extracts images/ next to the matched Pixso JSON and rejects invalid/duplicate/oversized images", async () => {
    const pngB = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
      "base64"
    )
    const hash = "69b5845008d42c4e738bf8c86a42567401c2c8ae"
    const wrapped = await readPixsoBundle(
      await zip({
        "导出/design.json": json,
        [`导出/images/${hash.toUpperCase()}.PNG`]: pngA,
        [`导出/images/._${hash}.png`]: "appledouble",
        "__MACOSX/images/._corrupt.png": "appledouble",
        "导出/images/notes.txt": "ignored text",
        "images/unrelated.png": "not an image",
        "other/images/oversized.png": Buffer.alloc(PIXSO_LIMITS.imageBytes + 1)
      })
    )
    expect(wrapped.images?.[hash]).toEqual(Uint8Array.from(pngA))
    expect(wrapped.images?.unrelated).toBeUndefined()
    expect(wrapped.images?.notes).toBeUndefined()

    const rootAndRaw = await readPixsoBundle(
      await zip({
        "._design.json": "appledouble",
        "design.json": json,
        [`images/${hash}`]: pngB
      })
    )
    expect(rootAndRaw.images?.[hash]).toEqual(Uint8Array.from(pngB))

    await expect(
      readPixsoBundle(
        await zip({
          "design.json": json,
          "images/dup.png": pngA,
          "images/DUP.jpg": pngB
        })
      )
    ).rejects.toThrow("重复的图片资源")

    await expect(
      readPixsoBundle(
        await zip({
          "design.json": json,
          "images/bad.png": "not an image"
        })
      )
    ).rejects.toThrow("图片格式无法校验")

    const oversizedImage = Buffer.alloc(PIXSO_LIMITS.imageBytes + 1)
    await expect(
      readPixsoBundle(
        await zip({
          "design.json": json,
          "images/big.png": oversizedImage
        })
      )
    ).rejects.toThrow("4 MiB")

    const tooManyImages: Record<string, string | Buffer> = { "design.json": json }
    for (let index = 0; index <= PIXSO_LIMITS.imageCount; index++) {
      tooManyImages[`images/img_${index}.png`] = pngA
    }
    await expect(readPixsoBundle(await zip(tooManyImages))).rejects.toThrow("数量超过限制")
  })

  it.each(["png", "jpeg", "webp", "gif"] as const)(
    "validates a complete %s image",
    async (format) => {
      const data = await sharp({
        create: { width: 4, height: 3, channels: 3, background: "green" }
      })
        .toFormat(format)
        .toBuffer()
      const bundle = await readPixsoBundle(
        await zip({ "design.json": json, [`images/hash.${format}`]: data })
      )
      expect(bundle.images?.hash).toEqual(Uint8Array.from(data))
    }
  )

  it("rejects a referenced PNG with a readable header and truncated image data", async () => {
    const truncated = pngA.subarray(0, 44)
    expect(() => checkCanvasImagePixels(truncated, PIXSO_LIMITS.imagePixels)).not.toThrow()
    const design = JSON.stringify([
      { id: "image", type: "RECTANGLE", fills: [{ type: "IMAGE", imageHash: "hash" }] }
    ])
    const archive = await zip({ "design.json": design, "images/hash.png": truncated })
    await expect(readPixsoBundle(archive)).rejects.toThrow("图片数据已损坏")
  })
})

describe("Pixso job lifecycle", () => {
  const owner = { webContents: { id: 12 } } as BrowserWindow
  const target = { mode: "insert", sessionId: "ds_target", attachmentId: "lease" } as const

  async function selectJsonAndWaitForDecode() {
    const path = join(directory, "target.json")
    await writeFile(path, json)
    pick.mockResolvedValue({ canceled: false, filePaths: [path] })
    const started = Promise.withResolvers<void>()
    decode.mockImplementationOnce(
      (_input, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
          started.resolve()
        })
    )
    return started
  }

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

  it("reports a decode timeout with its cause and releases the job for retry", async () => {
    const started = await selectJsonAndWaitForDecode()
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal)
    try {
      const staging = importer.stage(owner, "retry", directory, { mode: "new" }, vi.fn(), vi.fn())
      await started.promise
      expect(timeout).toHaveBeenCalledWith(60_000)
      const cause = new DOMException("", "TimeoutError")
      const rejected = expect(staging).rejects.toMatchObject({
        message: "读取或解码 Pixso 设计文件超时",
        cause
      })
      deadline.abort(cause)
      await rejected
    } finally {
      timeout.mockRestore()
    }

    decode.mockResolvedValueOnce({ scene: "fixture", pages: [], diagnostics: [] })
    await expect(
      importer.stage(owner, "retry", directory, { mode: "new" }, vi.fn(), vi.fn())
    ).resolves.toMatchObject({ jobId: "retry", fileName: "target.json" })
  })

  it("returns null when explicitly cancelled during decoding", async () => {
    const started = await selectJsonAndWaitForDecode()
    const staging = importer.stage(owner, "cancel", directory, { mode: "new" }, vi.fn(), vi.fn())
    await started.promise
    importer.cancel(owner.webContents.id, "cancel")
    await expect(staging).resolves.toBeNull()
  })

  it("stages dropped ZIP bytes through the decoder and rejects renderer-supplied paths", async () => {
    const archive = await zip({ "design.json": json })
    const stage = (file: CanvasPixsoImportFile) =>
      importer.stage(owner, "drop", directory, { mode: "new" }, vi.fn(), vi.fn(), file)
    await expect(stage(archive as unknown as CanvasPixsoImportFile)).rejects.toThrow("无效的 Pixso 文件")
    expect(decode).not.toHaveBeenCalled()

    const bytes = Uint8Array.from(await readFile(archive)).buffer
    decode.mockResolvedValue({ scene: "fixture", diagnostics: [], pages: [] })
    await expect(stage({ name: "拖入.ZIP", bytes })).resolves.toMatchObject({ fileName: "拖入.ZIP", defaultTitle: "拖入" })
    expect(pick).not.toHaveBeenCalled()
    expect(decode).toHaveBeenCalledWith(expect.objectContaining({ json }), expect.any(AbortSignal), undefined)
  })

  it("binds commit to the owner, attachment and command, and retries a revision conflict once confirmed", async () => {
    const path = join(directory, "target.json")
    await writeFile(path, json)
    pick.mockResolvedValue({ canceled: false, filePaths: [path] })
    decode.mockResolvedValue({
      scene: "fixture",
      pages: [
        { id: "a", name: "首页", frames: [{ id: "a:frame" }] },
        { id: "b", name: "明细", frames: [{ id: "b:frame" }] }
      ],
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
    expect(stage).toEqual({ jobId: "insert", fileName: "target.json", defaultTitle: "target",
      pages: [{ id: "a", name: "首页" }, { id: "b", name: "明细" }] })
    const command = { ...target, jobId: "insert", commandId: "cmd", baseRevision: 0, sourcePageId: "b" }
    const apply = vi.fn()
    apply
      .mockResolvedValueOnce({ status: "conflict", revision: 1 })
      .mockResolvedValue({ status: "inserted", revision: 2 })
    expect(() => importer.commit(55, command, apply)).toThrow("任务已失效")
    expect(() => importer.commit(12, { ...command, attachmentId: "changed" }, apply)).toThrow(
      "目标已变更"
    )
    expect(() => importer.commit(12, { ...command, sourcePageId: undefined }, apply)).toThrow("请选择有效的 Pixso 来源页面")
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
    expect(apply).toHaveBeenLastCalledWith(expect.objectContaining({ sourcePageId: "b" }), expect.any(AbortSignal))
    expect(() => importer.commit(12, { ...command, sourcePageId: "a" }, apply)).toThrow("命令已绑定")
  })

  it("uses the archive name and shares the same normalized custom-title commit", async () => {
    const archive = await zip({ "document.json": json })
    pick.mockResolvedValue({ canceled: false, filePaths: [archive] })
    decode.mockResolvedValue({ scene: "fixture", diagnostics: [], pages: [{ id: "p", name: "页面", frames: [] }] })
    await expect(importer.stage(owner, "new", directory, { mode: "new" }, vi.fn(), vi.fn()))
      .resolves.toMatchObject({ fileName: "画板.zip", defaultTitle: "画板" })
    const command = { mode: "new" as const, jobId: "new", commandId: "create" }
    const result = { status: "created", session: { id: "ds_new" } }
    const apply = vi.fn().mockResolvedValue(result)
    expect(() => importer.commit(12, { ...command, title: " " }, apply)).toThrow("设计稿名称")
    await expect(Promise.all([
      importer.commit(12, { ...command, title: " e\u0301 " }, apply),
      importer.commit(12, { ...command, title: "é" }, apply)
    ])).resolves.toEqual([result, result])
    expect(apply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: "é" }), expect.any(AbortSignal))
    expect(() => importer.commit(12, command, apply)).toThrow("命令已绑定")
  })
})
