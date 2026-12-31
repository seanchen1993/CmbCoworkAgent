import { createHash } from "node:crypto"
import { beforeEach, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BotInputFile } from "../../shared/bots/input-files"

import { measureBotDraftImages, previewBotFigures, readBotAttachmentImages, readBotMessageAttachmentImages, readBotMessageImages } from "./image-import"
import { inputFileSnapshot } from "./input-files"

const fixture = vi.hoisted(() => ({ decode: vi.fn(), parse: vi.fn(), close: vi.fn(), path: "" }))
vi.mock("../chat-image-decoder", () => ({ decodePreviewImage: fixture.decode, decodeChatImage: async (...args: unknown[]) => ({ normalizedBytes: (await fixture.decode(...args)).data.byteLength }) }))
vi.mock("../app-data-root", () => ({ getCmbCoworkAgentDataRoot: () => "/unused" }))
vi.mock("./input-files", () => ({ inputFileSnapshot: vi.fn(() => ({
  path: fixture.path, directory: "/saved",
  digest: createHash("sha256").update(Buffer.from([1])).digest("hex")
})) }))
vi.mock("../services/stable-file-handle", () => ({
  openStableFileHandle: async () => ({ handle: { close: fixture.close } }),
  readStableFileHandleBounded: async () => Buffer.from([1])
}))
vi.mock("../file-attachment-parser/client", () => ({
  getFileAttachmentParserClient: () => ({ parse: fixture.parse })
}))
beforeEach(() => {
  vi.resetAllMocks()
  fixture.decode.mockImplementation(async () => ({ data: new Uint8Array(2 * 1024 * 1024) }))
})
function preview(count: number) {
  fixture.parse.mockResolvedValue({ documentImages: Array.from({ length: count }, (_, index) => ({
    index, extension: ".png", bytes: new ArrayBuffer(1)
  })) })
  return readBotAttachmentImages({
    id: "input-00000000-0000-0000-0000-000000000001",
    file: { filename: "report.docx", size: 1 }, attachment: { embeddedImageCount: count }
  } as never, "preview-test")
}
it("retains four document previews in order and closes the source descriptor", async () => {
  const images = await preview(4)
  expect(images.map(image => image.filename)).toEqual([1, 2, 3, 4].map(i => `report.docx · 图片 ${i}`))
  expect(images.every(image => image.group === "report.docx（input-00000000-0000-0000-0000-000000000001）")).toBe(true)
  expect(fixture.close).toHaveBeenCalledOnce()
})
it("uses the old admission limit for Bot page reads and draft budget checks", async () => {
  const root = mkdtempSync(join(tmpdir(), "bot-old-figures-"))
  fixture.path = join(root, "original")
  try {
    writeFileSync(fixture.path, Buffer.from([1]))
    const file = { id: "old", blockHash: "receipt", file: { filename: "old.docx", size: 1 },
      attachment: { embeddedImageCount: 3, visualNotice: "部分文档视觉内容未读取：超过图片数量上限" }
    } as BotInputFile
    const remember = vi.fn()
    fixture.decode.mockResolvedValue({ data: Uint8Array.of(1) })
    fixture.parse.mockImplementation(({ legacyImageLimit }, _length, _key, selection) => {
      expect(legacyImageLimit).toBe(3)
      const indices: number[] = selection === true ? [0, 1, 2] : selection.indices
      return { documentImages: indices.map(index => ({ index, extension: ".png", bytes: new ArrayBuffer(1) })) }
    })
    const manifest = await previewBotFigures(() => [file], { kind: "manifest" }, remember)
    expect(manifest).toHaveLength(3)
    const page = await previewBotFigures(() => [file], { kind: "thumbnail", ids: [manifest[2].id] }, remember)
    expect(page[0]).toMatchObject({ available: true, figureIndex: 2 })
    await measureBotDraftImages([file.id], () => file, remember)
    expect(fixture.parse).toHaveBeenCalledTimes(2)
    expect(fixture.decode).toHaveBeenCalledTimes(4)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("preserves the old embedded byte limit even when the receipt includes image source positions", async () => {
  const file = { id: "older", blockHash: "selected", file: { filename: "report.docx", size: 1 },
    attachment: { embeddedImageCount: 1, embeddedImageSources: [2],
      visualNotice: "部分文档视觉内容未读取：内嵌图片合计超过上限" } } as BotInputFile
  fixture.parse.mockResolvedValue({ documentImages: [{ index: 0, extension: ".png", bytes: new ArrayBuffer(1) }] })
  await measureBotDraftImages([file.id], () => file, vi.fn())
  expect(fixture.parse).toHaveBeenCalledWith(expect.objectContaining({ legacyEmbeddedBytes: true }),
    1, expect.any(String), { indices: [0], count: 1, sources: [2] }, undefined)
})

it("reuses the selected workbook's signed parser policy and image positions on all pixel reads", async () => {
  const root = mkdtempSync(join(tmpdir(), "bot-replay-figures-"))
  fixture.path = join(root, "original")
  try {
    writeFileSync(fixture.path, Buffer.from([1]))
    const file = { id: "sheet", blockHash: "selected", file: { filename: "report.xlsx", size: 1 },
      attachment: { filename: "report.xlsx", fairText: true, selectionEntry: "bot-new",
        botDocumentVersion: 1, embeddedImageCount: 1, embeddedImageSources: [2] }
    } as BotInputFile
    const lookup = () => [file]
    const remember = vi.fn()
    fixture.decode.mockResolvedValue({ data: Uint8Array.of(1) })
    const image = { index: 0, sourceIndex: 2, extension: ".png", bytes: new ArrayBuffer(1) }
    fixture.parse.mockResolvedValue({ documentImages: [image] })
    const [item] = await previewBotFigures(lookup, { kind: "manifest" }, remember)
    const thumbnail = () => previewBotFigures(lookup, { kind: "thumbnail", ids: [item.id] }, remember)
    expect((await thumbnail())[0].available).toBe(true)
    await measureBotDraftImages([file.id], () => file, remember)
    expect(await readBotMessageImages([file])).toHaveLength(1)
    expect(fixture.parse).toHaveBeenCalledTimes(3)
    for (const [source, , , page] of fixture.parse.mock.calls) {
      expect(source).toMatchObject({ chatFile: true, fairText: true, localExcerpt: true })
      expect(page).toEqual({ count: 1, indices: [0], sources: [2] })
    }
    fixture.parse.mockResolvedValue({ documentImages: [{ ...image, sourceIndex: 0 }] })
    expect((await thumbnail())[0].available).toBe(false)
    await expect(readBotMessageImages([file])).rejects.toThrow("读取不完整")
    expect(fixture.decode).toHaveBeenCalledTimes(3)
    Object.assign(file.attachment!, { botDocumentVersion: 2 })
    await expect(readBotMessageImages([file])).rejects.toThrow("解析版本")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("measures twenty small older figures once during concurrent uploads and rejects revoked originals", async () => {
  const file = { id: "older", blockHash: "selected", file: { filename: "report.docx", size: 1 },
    attachment: { embeddedImageCount: 20 } } as BotInputFile
  fixture.parse.mockResolvedValue({ documentImages: Array.from({ length: 20 }, (_, index) => ({
    index, extension: ".png", bytes: new ArrayBuffer(1)
  })) })
  fixture.decode.mockResolvedValue({ data: new Uint8Array(70) })
  const remember = vi.fn((file: BotInputFile, sizes: (number | null)[]) => { file.attachment!.previewImageBytes = sizes })
  const measure = () => measureBotDraftImages([file.id], () => file, remember)
  await Promise.all([measure(), measure()])
  expect(fixture.parse).toHaveBeenCalledOnce()
  expect(fixture.decode).toHaveBeenCalledTimes(20)
  expect(remember).toHaveBeenCalledOnce()
  expect(file.attachment!.previewImageBytes).toEqual(Array(20).fill(70))
  delete file.attachment!.previewImageBytes
  let allowed = true
  const lookup = () => { if (!allowed) throw Error("revoked"); return file }
  fixture.decode.mockImplementationOnce(async () => { allowed = false; return { data: new Uint8Array(70) } })
  await expect(measureBotDraftImages([file.id], lookup, remember)).rejects.toThrow("revoked")
  expect(fixture.decode).toHaveBeenCalledTimes(21)
  expect(remember).toHaveBeenCalledTimes(1)
})

it("passes a cancelled upload through to the legacy parser before starting the next session", async () => {
  const file = { id: "legacy", blockHash: "receipt", file: { filename: "old.docx", size: 1 },
    attachment: { embeddedImageCount: 20 } } as BotInputFile
  const started = Promise.withResolvers<void>()
  fixture.parse.mockImplementationOnce(async (_src, _max, _key, _selection, signal: AbortSignal) => {
    started.resolve()
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
  })
  const controller = new AbortController()
  const remember = vi.fn()
  const aborted = expect(measureBotDraftImages([file.id], () => file, remember, controller.signal)).rejects.toThrow("stopped")
  await started.promise
  const other = { ...file, id: "other", attachment: { ...file.attachment!, previewImageBytes: Array(20).fill(70) } }
  const next = measureBotDraftImages([other.id], () => other, remember, new AbortController().signal)
  controller.abort(new Error("stopped"))
  await aborted
  await next
  expect(remember).not.toHaveBeenCalled()
  expect(fixture.decode).not.toHaveBeenCalled()
})

it("bounds aggregate normalized preview bytes even when source bytes are small", async () => {
  await expect(preview(13)).rejects.toThrow("图片预览合计超过客户端字节上限")
  expect(fixture.decode).toHaveBeenCalledTimes(12)
  expect(fixture.close).toHaveBeenCalledOnce()
})


it("lists same-name originals without pixels and revalidates each selected page against the whole message", async () => {
  const root = mkdtempSync(join(tmpdir(), "bot-preview-page-"))
  fixture.path = join(root, "original")
  try {
    writeFileSync(fixture.path, Buffer.from([1]))
    const files = [1, 20].map((count, i) => ({ id: "doc-" + i, blockHash: "selected",
      file: { filename: "report.docx", size: 1 }, attachment: { embeddedImageCount: count }
    })) as BotInputFile[]
    const lookup = () => files
    const remember = vi.fn((file: BotInputFile, sizes: (number | null)[]) => { file.attachment!.previewImageBytes = sizes })
    const read = (query: import("../../shared/attachment-preview").PreviewQuery) => previewBotFigures(lookup, query, remember)
    const manifest = await read({ kind: "manifest" })
    expect(manifest).toHaveLength(21)
    expect(manifest.every(item => item.available && !item.url)).toBe(true)
    expect(new Set(manifest.map(item => item.parentAttachmentId))).toEqual(new Set(files.map(file => file.id)))
    expect(fixture.close).not.toHaveBeenCalled()
    expect(fixture.parse).not.toHaveBeenCalled()
    expect(fixture.decode).not.toHaveBeenCalled()
    const ids = manifest.slice(5, 9).map(item => item.id)
    fixture.parse.mockImplementation(async (_source, _max, _lane, { indices }: { indices: number[] }) => ({
      documentImages: indices.filter(index => index !== 5).map(index => ({ index, extension: ".png", bytes: new ArrayBuffer(1) }))
    }))
    fixture.decode.mockResolvedValue({ data: Uint8Array.of(7) })
    const page = await read({ kind: "thumbnail", ids })
    expect(page.map(item => [item.figureIndex, item.available])).toEqual([[4, true], [5, false], [6, true], [7, true]])
    expect(fixture.parse).toHaveBeenCalledWith(expect.anything(), 1, "bot-preview:doc-1",
      { indices: [4, 5, 6, 7], count: 20, sources: undefined })
    expect(fixture.decode).toHaveBeenCalledTimes(3)
    expect(fixture.close).toHaveBeenCalledOnce()
    const fullBytes = 1_853_454
    fixture.decode.mockResolvedValue({ data: new Uint8Array(fullBytes) })
    const [large] = await read({ kind: "full", ids: [ids[0]] })
    expect(Buffer.from(large.url!.split(",")[1], "base64")).toHaveLength(fullBytes)
    expect(files[1].attachment!.previewImageBytes![4]).toBe(fullBytes)
    expect(fixture.decode).toHaveBeenLastCalledWith("preview.png", expect.any(ArrayBuffer),
      { thumbnail: false, maxBytes: 2 * 1024 * 1024 })
    files[1].attachment!.previewImageBytes = Array(20).fill(2 * 1024 * 1024)
    await expect(read({ kind: "full", ids: [ids[0]] })).rejects.toThrow("合计")
    expect(remember).toHaveBeenCalledOnce()
    for (const query of [
      { kind: "full", ids }, { kind: "thumbnail", ids: [...ids, manifest[0].id] },
      { kind: "thumbnail", ids: [ids[0], ids[0]] }, { kind: "full", ids: ["foreign/0"] }
    ] as const) {
      await expect(read({ ...query, ids: [...query.ids] })).rejects.toThrow()
    }
    const revoked = vi.fn().mockReturnValueOnce(files).mockReturnValue([])
    await expect(previewBotFigures(revoked, { kind: "full", ids: [ids[0]] }, remember)).rejects.toThrow("授权已变更")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("opens only the selected original in a 256-image message and rechecks manifest authority", async () => {
  const root = mkdtempSync(join(tmpdir(), "bot-preview-many-"))
  fixture.path = join(root, "original")
  try {
    writeFileSync(fixture.path, Buffer.from([1]))
    const files = Array.from({ length: 256 }, (_, i) => ({
      id: "img-" + i, blockHash: "selected", attachment: { mimeType: "image/png" },
      file: { filename: "photo-" + i + ".png", size: 1 }
    })) as BotInputFile[]
    const manifest = await previewBotFigures(() => files, { kind: "manifest" }, vi.fn())
    expect(inputFileSnapshot).toHaveBeenCalledTimes(256)
    expect(fixture.close).not.toHaveBeenCalled()
    vi.mocked(inputFileSnapshot).mockClear()
    fixture.decode.mockResolvedValue({ data: Uint8Array.of(7) })
    const [image] = await previewBotFigures(() => files, { kind: "thumbnail", ids: [manifest[193].id] }, vi.fn())
    expect(image.available).toBe(true)
    expect(inputFileSnapshot).toHaveBeenCalledExactlyOnceWith(files[193])
    const revoked = vi.fn().mockReturnValueOnce(files).mockReturnValue([])
    await expect(previewBotFigures(revoked, { kind: "manifest" }, vi.fn())).rejects.toThrow("授权已变更")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("shares a message preview budget across documents instead of resetting it per file", async () => {
  fixture.parse.mockResolvedValue({ documentImages: Array.from({ length: 7 }, (_, index) => ({
    index, extension: ".png", bytes: new ArrayBuffer(1)
  })) })
  const files = ["first", "second"].map(id => ({ id,
    file: { filename: id + ".docx", size: 1 }, attachment: { embeddedImageCount: 7 }
  }))
  await expect(readBotMessageImages(files as never)).rejects.toThrow("图片预览合计超过客户端字节上限")
  expect(fixture.decode).toHaveBeenCalledTimes(12)
  expect(fixture.close).toHaveBeenCalledTimes(2)
})

it("allows a large single legacy selection when the other twenty small images fit the message", async () => {
  const files = [1, 20].map((count, i) => ({ id: "doc-" + i, blockHash: "selected",
    file: { filename: "report.docx", size: 1 }, attachment: { embeddedImageCount: count }
  })) as BotInputFile[]
  fixture.parse.mockImplementation(async (_source, _limit, key: string) => ({
    documentImages: Array.from({ length: key.endsWith("doc-0") ? 1 : 20 }, (_, index) => ({
      index, extension: ".png", bytes: new ArrayBuffer(1)
    }))
  }))
  fixture.decode.mockResolvedValueOnce({ data: new Uint8Array(1_360_948) })
    .mockResolvedValue({ data: new Uint8Array(70) })
  const remember = vi.fn((file: BotInputFile, sizes: (number | null)[]) => { file.attachment!.previewImageBytes = sizes })
  expect(await readBotMessageAttachmentImages(() => files, "doc-0", remember)).toHaveLength(1)
  expect(inputFileSnapshot).toHaveBeenCalledExactlyOnceWith(files[0])
  expect(fixture.decode).toHaveBeenCalledOnce()
  expect(fixture.parse).toHaveBeenCalledOnce()
  expect(files[0].attachment!.previewImageBytes).toEqual([1_360_948])
  expect(await readBotMessageAttachmentImages(() => files, "doc-1", remember)).toHaveLength(20)
  expect(files[1].attachment!.previewImageBytes).toEqual(Array(20).fill(70))
  files[1].attachment!.previewImageBytes = Array(20).fill(2 * 1024 * 1024)
  await expect(readBotMessageAttachmentImages(() => files, "doc-0", remember)).rejects.toThrow("合计")
  const withdrawn = vi.fn().mockReturnValueOnce(files).mockReturnValue([])
  await expect(readBotMessageAttachmentImages(withdrawn, "doc-0", remember)).rejects.toThrow("授权已变更")
  expect(remember).toHaveBeenCalledTimes(2)
})

it("accepts the exact aggregate preview byte boundary across documents", async () => {
  fixture.parse.mockResolvedValue({ documentImages: Array.from({ length: 6 }, (_, index) => ({
    index, extension: ".png", bytes: new ArrayBuffer(1)
  })) })
  const files = ["first", "second"].map(id => ({ id,
    file: { filename: id + ".docx", size: 1 }, attachment: { embeddedImageCount: 6 }
  }))
  expect(await readBotMessageImages(files as never)).toHaveLength(12)
  expect(fixture.decode).toHaveBeenCalledTimes(12)
})
