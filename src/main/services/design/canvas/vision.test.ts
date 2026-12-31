import { HumanMessage } from "@langchain/core/messages"
import sharp from "sharp"
import { expect, it } from "vitest"
import { createCanvasReferenceReader, createCanvasVisionContext } from "./vision"

it("reads original pixels and extracts a normalized high-fidelity crop", async () => {
  const raw = await sharp({ create: { width: 80, height: 40, channels: 4, background: "#aabbcc" } })
    .webp()
    .toBuffer()
  const reference = createCanvasReferenceReader({
    base64: raw.toString("base64"),
    mimeType: "image/webp"
  })
  const full = await reference()
  expect(full).toEqual({
    width: 80,
    height: 40,
    url: "data:image/webp;base64," + raw.toString("base64")
  })
  const crop = await reference({ x: 0.25, y: 0.5, width: 0.5, height: 0.5 })
  expect(crop).toMatchObject({ width: 40, height: 20 })
  const decoded = await sharp(Buffer.from(crop.url.split(",")[1], "base64")).metadata()
  expect(decoded).toMatchObject({ width: 40, height: 20 })
  await expect(reference({ x: 0.95, y: 0, width: 0.1, height: 1 })).rejects.toMatchObject({
    code: "tool_arguments"
  })
  const vision = createCanvasVisionContext(full.url, reference)
  const messages = [new HumanMessage("复制截图")]
  expect(vision.imageTokens(messages)).toBe(4096)
  expect(vision.project(messages)).toHaveLength(2)
  expect(JSON.stringify(messages)).not.toContain("base64")
})
