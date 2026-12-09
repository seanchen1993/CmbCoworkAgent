import { createHash } from "node:crypto"
import { beforeEach, expect, it, vi } from "vitest"
import { readBotAttachmentImages, readBotMessageImages } from "./image-import"

const fixture = vi.hoisted(() => ({ decode: vi.fn(), parse: vi.fn(), close: vi.fn() }))
vi.mock("../chat-image-decoder", () => ({ decodePreviewImage: fixture.decode, decodeChatImage: vi.fn() }))
vi.mock("../app-data-root", () => ({ getCmbCoworkAgentDataRoot: () => "/unused" }))
vi.mock("./input-files", () => ({ inputFileSnapshot: () => ({
  path: "/saved/report.docx", directory: "/saved",
  digest: createHash("sha256").update(Buffer.from([1])).digest("hex")
}) }))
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
it("bounds aggregate normalized preview bytes even when source bytes are small", async () => {
  await expect(preview(13)).rejects.toThrow("图片预览合计超过客户端字节上限")
  expect(fixture.decode).toHaveBeenCalledTimes(12)
  expect(fixture.close).toHaveBeenCalledOnce()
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
