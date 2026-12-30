import { randomBytes } from "node:crypto"
import sharp from "sharp"
import { MAX_ATTACHMENT_DOCUMENT_BYTES } from "../../shared/file-attachment"
import { visualDocx, visualPptx } from "../../../tests/support/document-attachment-fixtures.mjs"
import { mkdtemp, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises"
import { dirname, join, posix, win32 } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, describe, expect, it } from "vitest"
import AdmZip from "adm-zip"
import * as XLSX from "xlsx"
import {
  WORKSPACE_FILE_PREVIEW_CANCELLED,
  WORKSPACE_FILE_PREVIEW_MAX_TEXT_BYTES,
  WORKSPACE_FILE_PREVIEW_MAX_TEXT_LINES
} from "../../shared/workspace-file-preview"
import {
  canPreviewRecordedWorkspacePath,
  resolveResourcePreviewPaths,
  selectResourcePreviewFileSource
} from "../../renderer/src/lib/resource-preview-paths"
import { readPreviewTextPage, resolveWorkspacePreviewCandidate } from "./reader"

const tempDirectories: string[] = []

async function tempFile(name: string, content: string | Buffer): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "cmb-file-preview-"))
  tempDirectories.push(directory)
  const filePath = join(directory, name)
  await writeFile(filePath, content)
  return filePath
}

function cancellation(value = 0): Int32Array {
  const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  Atomics.store(state, 0, value)
  return state
}

function externalSource(filePath: string) {
  return { externalFullPath: filePath, trustedRootPath: dirname(filePath) }
}

function workspaceSource(filePath: string, workspacePathKind: "relative" | "absolute" | "auto") {
  return { threadId: "thread-preview", filePath, workspacePathKind }
}

afterEach(async () => {
  await Promise.all(
    tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true }))
  )
})

describe("workspace file preview reader", () => {
  it("requires explicit Office opt-in while preserving the original raw text path", async () => {
    const book = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["金额", 74.13]]), "合成")
    const sourceBytes = XLSX.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer
    const filePath = await tempFile("report.xlsx", sourceBytes)
    const raw = await readPreviewTextPage(externalSource(filePath), undefined, 0, cancellation())
    expect(raw.result.office).toBeUndefined()
    expect(raw.result.content).toBe(sourceBytes.toString("utf8"))
    const office = await readPreviewTextPage(
      externalSource(filePath),
      undefined,
      0,
      cancellation(),
      true
    )
    expect(office.result.office).toMatchObject({
      kind: "spreadsheet",
      sheets: [{ name: "合成", rows: [["金额", "74.13"]] }]
    })
    expect(office.result.content).toBe("")
    expect(office.result.nextOffset).toBeNull()
  })

  it("previews PPTX through the same authorized reader and rejects renamed ZIPs as binary Office files", async () => {
    const png = await sharp({ create: { width: 2, height: 3, channels: 3, background: "red" } })
      .png()
      .toBuffer()
    const data = visualPptx(png, 1)
    const filePath = await tempFile("deck.PPTX", data)
    const { result } = await readPreviewTextPage(
      workspaceSource("deck.PPTX", "relative"),
      dirname(filePath),
      0,
      cancellation(),
      true
    )
    expect(result.office).toMatchObject({
      kind: "pptx",
      html: expect.stringMatching(/D3_SLIDE_1.*data-office-image="0"/)
    })
    expect(result.office?.images).toHaveLength(1)
    const legacy = await tempFile("old.ppt", data)
    await expect(
      readPreviewTextPage(externalSource(legacy), undefined, 0, cancellation(), true)
    ).rejects.toThrow(/Office 文档无法解析/)
  })

  it("keeps Office reads behind the original workspace boundary and offset validation", async () => {
    const filePath = await tempFile("outside.xlsx", Buffer.from("not read"))
    await expect(
      readPreviewTextPage(
        workspaceSource(filePath, "absolute"),
        join(dirname(filePath), "other"),
        0,
        cancellation(),
        true
      )
    ).rejects.toThrow(/outside workspace/)
    await expect(
      readPreviewTextPage(externalSource(filePath), undefined, 1, cancellation(), true)
    ).rejects.toThrow(/文件起始/)
    const textPath = await tempFile("ordinary.txt", "unchanged")
    await expect(
      readPreviewTextPage(externalSource(textPath), undefined, 0, cancellation(), true)
    ).rejects.toThrow(/Office 预览仅支持/)
  })

  it("rejects a workspace preview when conversion silently drops a preceding image", async () => {
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "blue" } })
      .png().toBuffer()
    const zip = new AdmZip(visualDocx([png, png]))
    const part = "word/document.xml"
    zip.updateFile(part, Buffer.from(zip.readAsText(part)
      .replace("<w:r>", "<w:customXml><w:r>").replace("</w:r>", "</w:r></w:customXml>")))
    const path = await tempFile("gap.docx", zip.toBuffer())
    await expect(readPreviewTextPage(
      workspaceSource("gap.docx", "relative"), dirname(path), 0, cancellation(), true
    )).rejects.toThrow("图片位置无法核实")
  })

  it("refuses an empty Word picture container before numbering workspace figures", async () => {
    const zip = new AdmZip(visualDocx([Buffer.of(1), Buffer.of(2)]))
    const part = "word/document.xml"
    zip.updateFile(part, Buffer.from(zip.readAsText(part).replace(/<a:graphicData>.*?<\/a:graphicData>/,
      '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"/>')))
    const path = await tempFile("broken.docx", zip.toBuffer())
    await expect(readPreviewTextPage(
      workspaceSource("broken.docx", "relative"), dirname(path), 0, cancellation(), true
    )).rejects.toThrow("无法解析 Word")
  })

  it("previews a 9,368,059-byte workspace DOCX with re-encoded images in paragraphs and tables", async () => {
    const png = await sharp({ create: { width: 1600, height: 80, channels: 3, background: "red" } })
      .png()
      .toBuffer()
    const zip = new AdmZip(visualDocx([png, png]))
    const target = 9_368_059
    zip.addFile("word/media/padding.bin", randomBytes(target - 16384))
    zip.addZipComment("x".repeat(target - zip.toBuffer().length))
    const data = zip.toBuffer()
    expect(data.length).toBe(target)
    const filePath = await tempFile("报告.docx", data)
    const { result } = await readPreviewTextPage(
      workspaceSource("报告.docx", "relative"),
      dirname(filePath),
      0,
      cancellation(),
      true
    )
    expect(result.size).toBe(target)
    const doc = result.office
    if (doc?.kind !== "docx") throw new Error("expected docx")
    expect(doc.html).toMatch(
      /Row 1<span data-office-image="0".*<table>.*Row 2<span data-office-image="1"/
    )
    expect(doc.html).not.toMatch(/src=|data:|file:|https?:/)
    expect(doc.images).toHaveLength(2)
    for (const image of doc.images ?? []) {
      expect(await sharp(Buffer.from(image)).metadata()).toMatchObject({
        format: "webp",
        width: 1024
      })
    }
  }, 20_000)

  it("enforces the raw and declared ZIP budgets before Office parsing", async () => {
    const tooBig = await tempFile("large.xlsx", "")
    await truncate(tooBig, MAX_ATTACHMENT_DOCUMENT_BYTES + 1)
    await expect(
      readPreviewTextPage(externalSource(tooBig), undefined, 0, cancellation(), true)
    ).rejects.toMatchObject({
      failure: "initial-too-large",
      message: expect.stringContaining("50 MiB")
    })
    const zip = new AdmZip()
    zip.addFile("word/document.xml", Buffer.from("x"))
    const data = zip.toBuffer()
    const centralHeader = data.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    data.writeUInt32LE(32 * 1024 * 1024 + 1, centralHeader + 24)
    const expanded = await tempFile("large-entry.docx", data)
    await expect(
      readPreviewTextPage(externalSource(expanded), undefined, 0, cancellation(), true)
    ).rejects.toThrow(/32 MiB/)

    // A forged small declaration must not let the Office parser inflate unchecked bytes.
    data.writeUInt32LE(0, centralHeader + 24)
    const forged = await tempFile("forged.docx", data)
    await expect(
      readPreviewTextPage(externalSource(forged), undefined, 0, cancellation(), true)
    ).rejects.toThrow(/实际解压长度|压缩方式或条目长度/)
  })

  it("pages a large log by both byte and line budgets without reading it whole", async () => {
    const filePath = await tempFile("large.log", "line\n".repeat(20_000))
    const first = await readPreviewTextPage(externalSource(filePath), undefined, 0, cancellation())

    expect(first.result.contentBytes).toBeLessThanOrEqual(WORKSPACE_FILE_PREVIEW_MAX_TEXT_BYTES)
    expect(first.result.lineCount).toBe(WORKSPACE_FILE_PREVIEW_MAX_TEXT_LINES)
    expect(first.result.hasMore).toBe(true)
    expect(first.result.nextOffset).toBeGreaterThan(0)
    expect(first.result.content).toBe("line\n".repeat(WORKSPACE_FILE_PREVIEW_MAX_TEXT_LINES))
  })

  it("keeps a four-byte UTF-8 codepoint intact across page boundaries", async () => {
    const prefix = "a".repeat(WORKSPACE_FILE_PREVIEW_MAX_TEXT_BYTES - 2)
    const filePath = await tempFile("unicode.txt", `${prefix}😀tail`)
    const first = await readPreviewTextPage(externalSource(filePath), undefined, 0, cancellation())
    expect(first.result.content).toBe(prefix)
    expect(first.result.nextOffset).toBe(Buffer.byteLength(prefix))

    const second = await readPreviewTextPage(
      externalSource(filePath),
      undefined,
      first.result.nextOffset as number,
      cancellation()
    )
    expect(second.result.content).toBe("😀tail")
    expect(second.result.hasMore).toBe(false)
  })

  it("advances a malformed continuation-byte page and keeps its IPC payload bounded", async () => {
    const filePath = await tempFile(
      "malformed.txt",
      Buffer.alloc(WORKSPACE_FILE_PREVIEW_MAX_TEXT_BYTES + 32, 0x80)
    )
    const first = await readPreviewTextPage(externalSource(filePath), undefined, 0, cancellation())
    expect(first.result.nextOffset).toBe(WORKSPACE_FILE_PREVIEW_MAX_TEXT_BYTES)
    expect(first.result.contentBytes).toBeLessThanOrEqual(WORKSPACE_FILE_PREVIEW_MAX_TEXT_BYTES)
  })

  it("returns a terminal empty page instead of a non-advancing continuation", async () => {
    const filePath = await tempFile("empty.txt", "")
    const page = await readPreviewTextPage(externalSource(filePath), undefined, 0, cancellation())
    expect(page.result).toMatchObject({
      content: "",
      contentBytes: 0,
      hasMore: false,
      nextOffset: null,
      truncated: false
    })
  })

  it("honors cancellation before touching disk", async () => {
    const filePath = await tempFile("cancelled.txt", "content")
    await expect(
      readPreviewTextPage(externalSource(filePath), undefined, 0, cancellation(1))
    ).rejects.toMatchObject({ name: WORKSPACE_FILE_PREVIEW_CANCELLED })
  })

  it("reads an absolute renderer candidate only after main proves it is in the workspace", async () => {
    const filePath = await tempFile("inside.txt", "inside")
    const page = await readPreviewTextPage(
      workspaceSource(filePath, "absolute"),
      dirname(filePath),
      0,
      cancellation()
    )

    expect(page.result.content).toBe("inside")
    expect(page.resolvedPath).toBe(await realpath(filePath))
  })

  it.skipIf(process.platform === "win32")("opens literal recorded file names through the absolute preview source", async () => {
    for (const name of ["folder\\report.txt", " report.txt", "report.txt "]) {
      const filePath = await tempFile(name, name)
      const root = dirname(filePath)
      if (name !== name.trimEnd()) await writeFile(join(root, name.trimEnd()), "another file")
      expect(canPreviewRecordedWorkspacePath(filePath, process.platform)).toBe(true)
      const resolved = resolveResourcePreviewPaths(filePath, root, process.platform, "absolute")
      const source = selectResourcePreviewFileSource(resolved, false)
      expect(source).toEqual({ filePath, workspacePathKind: "absolute" })
      const page = await readPreviewTextPage(workspaceSource(source.filePath, "absolute"), root, 0, cancellation())
      expect(page.result.content).toBe(name)
      expect(page.result.canonicalWorkspacePath).toBe(name)
    }

  })

  it("reads a historical absolute directory alias only when it resolves inside the same workspace", async () => {
    const filePath = await tempFile("report.txt", "original artifact")
    const alias = join(dirname(await tempFile("placeholder.txt", "")), "old-workspace")
    await symlink(dirname(filePath), alias, process.platform === "win32" ? "junction" : "dir")
    const page = await readPreviewTextPage(
      workspaceSource(join(alias, "report.txt"), "absolute"),
      dirname(filePath),
      0,
      cancellation()
    )
    expect(page.result.content).toBe("original artifact")
    expect(page.result.canonicalWorkspacePath).toBe("report.txt")
    expect(page.result.canonicalWorkspaceRoot).toBe(await realpath(dirname(filePath)))
    expect(page.resolvedPath).toBe(await realpath(filePath))
    const external = await readPreviewTextPage(externalSource(filePath), undefined, 0, cancellation())
    expect(external.result).not.toHaveProperty("canonicalWorkspacePath")
    expect(external.result).not.toHaveProperty("canonicalWorkspaceRoot")
    const outside = await tempFile("private.txt", "unrelated data")
    let escape = "escape.txt"
    try {
      await symlink(outside, join(dirname(filePath), escape))
    } catch (error) {
      // Windows without the file symlink privilege still supports junctions.
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error
      await symlink(dirname(outside), join(dirname(filePath), "escape"), "junction")
      escape = join("escape", "private.txt")
    }
    await expect(
      readPreviewTextPage(
        workspaceSource(join(alias, escape), "absolute"),
        dirname(filePath),
        0,
        cancellation()
      )
    ).rejects.toThrow("Access denied")
  })

  it("rejects an absolute renderer candidate outside the authoritative workspace", async () => {
    const filePath = await tempFile("outside.txt", "outside")
    await expect(
      readPreviewTextPage(
        workspaceSource(filePath, "absolute"),
        join(dirname(filePath), "different-workspace"),
        0,
        cancellation()
      )
    ).rejects.toThrow("Access denied: path outside workspace")
  })

  it("rejects a relative path mislabeled as an absolute workspace candidate", async () => {
    const filePath = await tempFile("relative.txt", "relative")
    await expect(
      readPreviewTextPage(
        workspaceSource("relative.txt", "absolute"),
        dirname(filePath),
        0,
        cancellation()
      )
    ).rejects.toThrow("Access denied: absolute workspace preview path required")
  })

  it("keeps the legacy slash-prefixed workspace-relative contract", async () => {
    const filePath = await tempFile("legacy.txt", "legacy")
    const page = await readPreviewTextPage(
      workspaceSource("/legacy.txt", "relative"),
      dirname(filePath),
      0,
      cancellation()
    )

    expect(page.result.content).toBe("legacy")
  })

  it("reads a workspace file whose basename begins with two dots", async () => {
    const filePath = await tempFile("..notes.txt", "notes")
    const page = await readPreviewTextPage(
      workspaceSource("..notes.txt", "relative"),
      dirname(filePath),
      0,
      cancellation()
    )

    expect(page.result.content).toBe("notes")
    expect(page.resolvedPath).toBe(await realpath(filePath))
  })

  it("resolves the POSIX file-tree /src convention relative to the authoritative root", () => {
    expect(
      resolveWorkspacePreviewCandidate("/src/file.ts", "/workspace", "relative", posix)
    ).toEqual({
      root: "/workspace",
      candidate: "/workspace/src/file.ts"
    })
  })

  it("preserves a genuine in-workspace POSIX absolute path in auto mode", () => {
    expect(
      resolveWorkspacePreviewCandidate("/workspace/src/file.ts", "/workspace", "auto", posix)
    ).toEqual({
      root: "/workspace",
      candidate: "/workspace/src/file.ts"
    })
  })

  it("rejects auto paths whose workspace-relative fallback traverses the root", () => {
    expect(() =>
      resolveWorkspacePreviewCandidate("/../../etc/passwd", "/workspace", "auto", posix)
    ).toThrow("Access denied: path outside workspace")
  })

  it("rejects parent traversal and other drives in Windows workspace paths", () => {
    const root = "C:\\workspace"
    expect(
      resolveWorkspacePreviewCandidate("..notes.txt", root, "relative", win32)
    ).toEqual({ root, candidate: "C:\\workspace\\..notes.txt" })
    for (const outside of ["..", "..\\notes.txt", "D:\\notes.txt"]) {
      expect(() =>
        resolveWorkspacePreviewCandidate(outside, root, "relative", win32)
      ).toThrow("Access denied: path outside workspace")
    }
  })

  it("does not reinterpret an absolute POSIX tool path as workspace-relative", () => {
    expect(() =>
      resolveWorkspacePreviewCandidate("/tmp/report.md", "/workspace", "absolute", posix)
    ).toThrow("Access denied: path outside workspace")
  })

  it("fails safely when workspace metadata is still unavailable", async () => {
    await expect(
      readPreviewTextPage(workspaceSource("/src/file.ts", "auto"), undefined, 0, cancellation())
    ).rejects.toThrow("No workspace folder linked")
  })

  it("reads a slash-prefixed auto path through the authoritative workspace root", async () => {
    const filePath = await tempFile("auto.txt", "auto")
    const page = await readPreviewTextPage(
      workspaceSource("/auto.txt", "auto"),
      dirname(filePath),
      0,
      cancellation()
    )

    expect(page.result.content).toBe("auto")
    expect(page.resolvedPath).toBe(await realpath(filePath))
  })
})
