import { describe, expect, it } from "vitest"
import { DocumentImages } from "./document-attachment-images"
import { MAX_ATTACHMENT_EMBEDDED_BYTES, MAX_ATTACHMENT_IMAGE_BYTES } from "../shared/file-attachment"

describe("document image admission budget", () => {
  it("accepts images within the request budget and labels them in order", () => {
    const images = new DocumentImages()
    expect(images.add("image/png", () => Buffer.alloc(100))).toBe("【图 1】")
    expect(images.add("image/jpeg", () => Buffer.alloc(100))).toBe("【图 2】")
    expect(images.images).toHaveLength(2)
    expect(images.notice).toBeUndefined()
  })

  it("skips unselected HTML and spreadsheet image loads before decoding or inflating", () => {
    const images = new DocumentImages(new Map([[16, 12], [17, 13]]))
    const opened: number[] = []
    for (let i = 0; i < 20; i++)
      images.add("image/png", () => { opened.push(i); return Buffer.from([i]) })
    expect(opened).toEqual([16, 17])
    expect(images.images.map(item => item.index)).toEqual([12, 13])
  })

  it("reserves source positions before a Word omission and propagates ZIP integrity failures", async () => {
    const images = new DocumentImages()
    await images.addAsync("image/png", async () => "尺寸超限", true)
    await images.addAsync("image/png", async () => Buffer.from([5]), true)
    expect(images.images[0]).toMatchObject({ index: 0, sourceIndex: 1 })
    const corrupt = async () => { throw new Error("CRC mismatch") }
    await expect(images.addAsync("image/png", corrupt, true)).rejects.toThrow("CRC mismatch")
    expect(images.images).toHaveLength(1)
  })

  it("rejects an empty embedded image with a distinct reason", () => {
    const images = new DocumentImages()
    images.add("image/png", () => Buffer.alloc(0))
    expect(images.notice).toContain("内嵌图片为空")
  })

  it("accepts an image exactly at the single-file limit", () => {
    const images = new DocumentImages()
    expect(images.add("image/png", () => Buffer.alloc(MAX_ATTACHMENT_IMAGE_BYTES))).toBe("【图 1】")
    expect(images.images).toHaveLength(1)
    expect(images.notice).toBeUndefined()
  })

  it("enforces independent single-image and cumulative embedded limits", () => {
    const images = new DocumentImages()
    images.add("image/png", () => Buffer.alloc(MAX_ATTACHMENT_IMAGE_BYTES))
    expect(images.images).toHaveLength(1)
    expect(images.notice).toBeUndefined()
    images.add("image/jpeg", () => Buffer.alloc(MAX_ATTACHMENT_IMAGE_BYTES + 1))
    expect(images.images).toHaveLength(1)
    expect(images.notice).toContain("单张内嵌图片超过 20 MiB")
    images.add("image/jpeg", () => Buffer.alloc(MAX_ATTACHMENT_EMBEDDED_BYTES - MAX_ATTACHMENT_IMAGE_BYTES))
    expect(images.images.map(image => image.sourceIndex)).toEqual([0, 2])
    images.add("image/png", () => Buffer.alloc(1))
    expect(images.images).toHaveLength(2)
    expect(images.notice).toContain("内嵌图片合计超过 24 MiB")
  })
})
