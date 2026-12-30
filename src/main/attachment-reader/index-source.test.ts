import { createHash, randomBytes, randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"
import AdmZip from "adm-zip"
import sharp from "sharp"
import * as XLSX from "xlsx"
import {
  mixedWordDrawings,
  visualDocx,
  visualPdf,
  visualPptx
} from "../../../tests/support/document-attachment-fixtures.mjs"
import { AttachmentVault } from "./vault"
import { AttachmentReadRound, READ_TEXT, VIEW_IMAGE, type GrantedDocument } from "./round"
import { indexProtectedSource } from "./index-source"

const host = { signal: new AbortController().signal, authorized: () => true }
const owner = {
  workspace: "w",
  threadIncarnation: "t",
  draft: "draft",
  recipient: "a",
  endpoint: "ep"
}
function source(name: string, original: Uint8Array, operation = "sample") {
  return {
    name,
    original,
    operation,
    consent: true as const,
    sha256: createHash("sha256").update(original).digest("hex")
  }
}
const png = (background: string) =>
  sharp({ create: { width: 8, height: 8, channels: 3, background } })
    .png()
    .toBuffer()

describe("protected source parser", () => {
  it.each(["small", "single", "total"] as const)(
    "refuses Word drawing gaps that protected-1 cannot bind (%s)",
    async (mode) => {
      const bytes = mixedWordDrawings(await png("red"), await png("blue"), mode)
      await expect(indexProtectedSource(source("mixed.docx", bytes), host)).rejects.toThrow(
        "原件或解析范围无法核实"
      )
    }
  )

  it("joins only physical slices and resumes repeated hits inside a record", async () => {
    const vault = new AttachmentVault(new DatabaseSync(":memory:"), {
      key: randomBytes(32),
      account: "private",
      isolated: () => true,
      authorized: () => true
    })
    try {
      const text = ["123", "456", "", "789", "a".repeat(439) + "BOUNDARY", "xy".repeat(22)].join(
        "\r\n"
      )
      const { snapshot } = await indexProtectedSource(source("test.txt", Buffer.from(text)), host)
      const ref = vault.publish(owner, snapshot)
      const doc = vault.grant(owner, ref, {
        passages: snapshot.passages.map((p) => p.number),
        figures: []
      })
      const round = new AttachmentReadRound([doc], {
        assertCurrent: () => {},
        signal: new AbortController().signal,
        text: true,
        image: false,
        visionToolResults: false,
        remainingTokens: 64000
      })
      const search = (query: string, cursor?: string) =>
        round.invoke(randomUUID(), READ_TEXT, {
          ref: round.directory()[0].ref,
          op: "search",
          query,
          cursor
        })
      expect((await search("345")).positions).toEqual([])
      expect((await search("678")).positions).toEqual([])
      expect((await search("BOUNDARY")).positions).toEqual([4, 5])
      const offsets: number[] = []
      let cursor: string | undefined
      do {
        const page = JSON.parse((await search("xy", cursor)).content)
        for (const hit of page.records) offsets.push(hit.endInPiece)
        cursor = page.cursor
      } while (cursor)
      expect(offsets).toEqual(Array.from({ length: 22 }, (_, i) => 2 * i + 2))
      round.close()
    } finally {
      vault.close()
    }
  })
  it("reads only the second same-name Word tail and explicitly authorized figure 12 from a real snapshot", async () => {
    const vault = new AttachmentVault(new DatabaseSync(":memory:"), {
      account: "test",
      key: randomBytes(32),
      isolated: () => true,
      authorized: () => true
    })
    const controller = new AbortController()
    try {
      const other = await png("black"),
        selected = await png("red")
      const documents: GrantedDocument[] = []
      for (const marker of ["first", "second"]) {
        const figures = Array(18).fill(other)
        if (marker === "second") figures[11] = selected
        const zip = new AdmZip(visualDocx(figures))
        const path = "word/document.xml"
        zip.updateFile(
          path,
          Buffer.from(
            zip
              .readAsText(path)
              .replace(
                "</w:body>",
                "<w:p><w:r><w:t>" +
                  "x".repeat(1050000) +
                  "</w:t></w:r></w:p>" +
                  "<w:p><w:r><w:t>" +
                  marker +
                  "末尾</w:t></w:r></w:p></w:body>"
              )
          )
        )
        const { snapshot, missing } = await indexProtectedSource(
          source("report.docx", zip.toBuffer(), marker),
          host
        )
        expect(missing).toEqual([])
        expect(snapshot.figures).toHaveLength(18)
        expect(snapshot.passages.at(-1)?.location).toBe("第 20 段")
        const ref = vault.publish(owner, snapshot)
        documents.push(
          vault.grant(owner, ref, {
            passages: [snapshot.passages.length],
            figures: marker === "second" ? [12] : []
          })
        )
      }
      const round = new AttachmentReadRound(documents, {
        text: true,
        image: true,
        visionToolResults: true,
        limits: { estimatedTokensPerImage: 128 },
        remainingTokens: 8192,
        signal: controller.signal,
        assertCurrent: () => controller.signal.throwIfAborted()
      })
      const [{ ref: first }, { ref }] = round.directory()
      expect(first).not.toBe(ref)
      const answer = await round.invoke("tail", READ_TEXT, { ref, op: "tail" })
      expect(answer.content).toContain("second末尾")
      expect(answer.content).not.toContain("first")
      expect(answer.image).toBeUndefined()
      await expect(round.invoke("wrong", VIEW_IMAGE, { ref, figureId: 11 })).rejects.toThrow()
      const figure = await round.invoke("right", VIEW_IMAGE, { ref, figureId: 12 })
      const red = await sharp(selected).webp({ quality: 92 }).toBuffer()
      expect(figure.image?.image_url.url).toBe("data:image/webp;base64," + red.toString("base64"))
    } finally {
      controller.abort()
      vault.close()
    }
  }, 20000)

  it("keeps the middle and Unicode boundaries, physical CSV lines, static HTML and visible workbook rows", async () => {
    const line = "a".repeat(439) + "🚀" + "b".repeat(1100000)
    const { snapshot } = await indexProtectedSource(
      source("README", Buffer.from(line + "\r\nEND")),
      host
    )
    expect(
      snapshot.passages
        .slice(0, -1)
        .map((part) => part.text)
        .join("")
    ).toBe(line)
    expect(snapshot.passages.at(-1)).toMatchObject({ location: "第 2 行", text: "END" })
    expect(snapshot.completeTail).toBe(true)
    const csv = await indexProtectedSource(
      source("a.csv", Buffer.from('a,1\nb,"left\r\nright"\nd,3')),
      host
    )
    expect(csv.snapshot.passages[1]).toMatchObject({
      location: "第 2–3 行",
      text: 'b,"left\r\nright"'
    })
    const html = await indexProtectedSource(
      source("a.html", Buffer.from("<p>hello</p><script>secret</script>")),
      host
    )
    expect(html.snapshot.passages.map((p) => p.text)).toEqual(["hello"])
    const book = XLSX.utils.book_new()
    const sheet = XLSX.utils.aoa_to_sheet([["a"], ["b\nc"], ["d"]])
    XLSX.utils.book_append_sheet(book, sheet, "Report")
    const excel = () =>
      indexProtectedSource(
        source("a.xlsx", XLSX.write(book, { bookType: "xlsx", type: "buffer" })),
        host
      )
    expect((await excel()).snapshot.passages[1]).toMatchObject({
      location: "Report A2:A2",
      text: '"b\nc"'
    })
    const rectangle = await indexProtectedSource(
      source("a.xlsx", XLSX.write(book, { bookType: "xlsx", type: "buffer" })),
      { ...host, sheetRange: { sheet: 1, range: "A2" } }
    )
    expect(rectangle.snapshot.figures).toEqual([])
    expect(rectangle.snapshot.passages).toHaveLength(1)
    expect(rectangle.snapshot.passages[0].text).toContain("A2")
    expect(rectangle.snapshot.passages[0].text).not.toContain("A3")
    expect(rectangle.snapshot.completeTail).toBe(false)
    await expect(
      indexProtectedSource(source("a.txt", Buffer.from("a")), {
        ...host,
        sheetRange: { sheet: 1, range: "A1" }
      })
    ).rejects.toThrow()
    sheet["!rows"] = [{ hidden: true }]
    await expect(excel()).rejects.toThrow()
  })

  it("requires admission for invisible PDF layers and uncropped slides, and normalizes standalone pictures", async () => {
    const pdf = source("a.pdf", visualPdf(2))
    await expect(indexProtectedSource(pdf, host)).rejects.toThrow("文字层")
    const text = await indexProtectedSource(pdf, { ...host, allowPdfTextLayer: true })
    expect(text.snapshot.passages.at(-1)?.text).toBe("D3_PAGE_2")
    const pixel = await png("green")
    const slides = source("a.pptx", visualPptx(pixel, 2))
    await expect(indexProtectedSource(slides, host)).rejects.toThrow("未裁剪")
    const deck = await indexProtectedSource(slides, { ...host, allowUncroppedSlides: true })
    expect(deck.snapshot.passages.map((p) => p.text)).toEqual(["D3_SLIDE_1", "D3_SLIDE_2"])
    const image = await indexProtectedSource(source("photo.png", pixel), host)
    expect(image.snapshot.figures).toHaveLength(1)
    expect(image.snapshot.passages).toHaveLength(0)
    expect((await sharp(image.snapshot.figures[0].webp).metadata()).format).toBe("webp")
  })

  it("rejects mismatches, unsafe and unavailable records, cancellation, lost authority and oversize indices", async () => {
    const item = source("a.txt", Buffer.from("tail"))
    for (const bad of [
      { ...item, sha256: "a".repeat(64) },
      { ...item, name: "../a.txt" },
      { ...item, name: "x.doc" },
      { ...item, name: "x.png" },
      { ...item, name: "x.pdf" },
      source("bad.csv", Buffer.from('x,"unfinished')),
      source("bad.txt", Buffer.from([97, 10, 255])),
      source("too-many.txt", Buffer.from("x\n".repeat(100001)))
    ]) {
      await expect(indexProtectedSource(bad, host)).rejects.toThrow()
    }
    await expect(
      indexProtectedSource(item, { ...host, signal: AbortSignal.abort() })
    ).rejects.toThrow()
    let count = 0
    await expect(
      indexProtectedSource(item, { ...host, authorized: () => ++count < 3 })
    ).rejects.toThrow()
  })
})
