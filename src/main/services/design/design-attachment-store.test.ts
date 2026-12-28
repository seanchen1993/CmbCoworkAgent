import { afterEach, describe, expect, it, vi } from "vitest"
import { readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { stageDesignAttachment, readDesignAttachmentImage, readDesignAttachmentSource, releaseDesignAttachment, transferDraftAttachments } from "./design-attachment-store"

vi.mock("../../chat-image-decoder", () => ({
  decodeInlineChatImage: vi.fn(async () => ({ width: 1, height: 1, data: new Uint8Array([1]) }))
}))

const root = join("/tmp", `cmb-design-attachment-test-${process.pid}`)
process.env.CMB_COWORK_AGENT_HOME = root

afterEach(async () => { await rm(root, { recursive: true, force: true }) })

describe("design attachment store", () => {
  it("stores bytes by scoped attachment id without returning a renderer path", async () => {
    const scope = { kind: "design-draft" as const, id: "draft-test" }
    const bytes = new TextEncoder().encode("hello").buffer
    const file = await stageDesignAttachment(scope, "需求.md", bytes, {
      filename: "需求.md", filePath: "", mimeType: "text/markdown", content: "hello", size: bytes.byteLength, truncated: false
    })
    expect(file.attachmentId).toBeTruthy()
    expect(file.filePath).toBe("")
    expect(await readDesignAttachmentSource(scope, file.attachmentId!)).toEqual(Buffer.from(bytes))
  })

  it("accepts a validated caller attachment id and rejects unsafe ids", async () => {
    const scope = { kind: "design-draft" as const, id: "draft-test" }
    const bytes = new TextEncoder().encode("hello").buffer
    const file = await stageDesignAttachment(scope, "需求.md", bytes, {
      filename: "需求.md", filePath: "", mimeType: "text/markdown", content: "hello", size: bytes.byteLength, truncated: false
    }, [], "job-attachment")
    expect(file.attachmentId).toBe("job-attachment")
    await expect(readDesignAttachmentSource(scope, "job-attachment")).resolves.toEqual(Buffer.from(bytes))
    await expect(stageDesignAttachment(scope, "需求.md", bytes, {
      filename: "需求.md", filePath: "", mimeType: "text/markdown", content: "hello", size: bytes.byteLength, truncated: false
    }, [], "../unsafe")).rejects.toThrow("设计附件归属无效")
  })

  it("transfers draft bytes into the session scope", async () => {
    const draft = { kind: "design-draft" as const, id: "draft-test" }
    const session = { kind: "design" as const, id: "ds_test" }
    const bytes = new TextEncoder().encode("hello").buffer
    const file = await stageDesignAttachment(draft, "需求.md", bytes, {
      filename: "需求.md", filePath: "", mimeType: "text/markdown", content: "hello", size: bytes.byteLength, truncated: false
    })
    await transferDraftAttachments(draft.id, session.id)
    expect(await readDesignAttachmentSource(session, file.attachmentId!)).toEqual(Buffer.from(bytes))
  })

  it("cleans every embedded image and remains idempotent when a draft is already gone", async () => {
    const draft = { kind: "design-draft" as const, id: "draft-test" }
    const png = Uint8Array.from(Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    )).buffer
    const file = await stageDesignAttachment(draft, "需求.docx", new TextEncoder().encode("text").buffer, {
      filename: "需求.docx", filePath: "", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      content: "text", size: 4, truncated: false
    }, [{ index: 0, sourceIndex: 0, extension: ".png", bytes: png }])
    const imageId = file.embeddedImages?.[0]?.id
    expect(imageId).toBeTruthy()
    expect((await readDesignAttachmentImage(draft, imageId!)).mimeType).toBe("image/png")
    await releaseDesignAttachment(draft, file.attachmentId!)
    await expect(readDesignAttachmentImage(draft, imageId!)).rejects.toThrow("无权访问")
    await expect(readdir(join(root, "design-attachments", "design-draft", draft.id))).resolves.not.toContain(
      `${file.attachmentId}-0.png`
    )
    await transferDraftAttachments("missing-draft", "session-test")
  })

  it("reloads image metadata from the manifest and reports real byte totals", async () => {
    const scope = { kind: "design-draft" as const, id: "reload-test" }
    const bytes = new TextEncoder().encode("manifest-image").buffer
    const file = await stageDesignAttachment(scope, "preview.png", bytes, {
      filename: "preview.png", filePath: "", mimeType: "image/png", content: "", size: bytes.byteLength, truncated: false
    })
    vi.resetModules()
    const fresh = await import("./design-attachment-store")
    await expect(fresh.readDesignAttachmentImage(scope, file.attachmentId!)).resolves.toMatchObject({
      mimeType: "image/png", bytes: Buffer.from(bytes)
    })
    expect(fresh.designAttachmentImageBytes(scope, [file.attachmentId!])).toEqual({
      count: 1, bytes: bytes.byteLength
    })
  })

  it("serializes concurrent manifest writers within one attachment scope", async () => {
    const scope = { kind: "design" as const, id: "concurrent-test" }
    const bytes = Uint8Array.from([1, 2, 3]).buffer
    const parsed = (filename: string) => ({
      filename, filePath: "", mimeType: "application/pdf", content: "正文", size: bytes.byteLength, truncated: false
    })
    const files = await Promise.all([
      stageDesignAttachment(scope, "a.docx", bytes, parsed("a.docx"), [
        { index: 0, sourceIndex: 0, extension: ".png", bytes }
      ]),
      stageDesignAttachment(scope, "b.docx", bytes, parsed("b.docx"), [
        { index: 0, sourceIndex: 0, extension: ".png", bytes }
      ])
    ])
    const ids = files.flatMap((file) => file.embeddedImages?.map((image) => image.id) ?? [])
    expect(ids).toHaveLength(2)
    for (const id of ids)
      await expect(readDesignAttachmentImage(scope, id)).resolves.toMatchObject({ mimeType: "image/png" })
  })
})
