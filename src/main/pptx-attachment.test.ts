import { createHash } from "node:crypto"
import AdmZip from "adm-zip"
import { parseSourceProjection, ProjectionBudget } from "./attachment-reader/index-source"
import sharp from "sharp"
import { describe, expect, it } from "vitest"
import { visualPptx } from "../../tests/support/document-attachment-fixtures.mjs"
import { parseFileBytes } from "./file-parser"
import type { DocumentPreviewPage } from "./document-attachment-images"

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
)
const slide = "ppt/slides/slide1.xml"
const links = "ppt/slides/_rels/slide1.xml.rels"
const main = "ppt/presentation.xml"
const mainLinks = "ppt/_rels/presentation.xml.rels"
const deck = (count = 1) => new AdmZip(visualPptx(png, count))
const bytes = (zip: AdmZip) => Uint8Array.from(zip.toBuffer()).buffer

function edit(zip: AdmZip, path: string, change: (text: string) => string) {
  const text = zip.getEntry(path).getData().toString("utf8")
  zip.updateFile(path, Buffer.from(change(text)))
}

const parse = (zip: AdmZip, preview: true | DocumentPreviewPage = true, limit = 96000) =>
  parseFileBytes("slides.PPTX", bytes(zip), limit, preview, false, undefined, { chatFile: true })

async function indexedSlides(zip: AdmZip, name = "slides.pptx") {
  const original = new Uint8Array(bytes(zip))
  const locations: string[] = []
  const result = await parseSourceProjection(
    name,
    original,
    createHash("sha256").update(original).digest("hex"),
    {
      check: () => undefined,
      risk: kind => expect(kind).toBe("pptx"),
      desktopCoverage: () => undefined,
      budget: new ProjectionBudget(),
      deferred: {
        chargeEntry: () => undefined,
        describeFigure: item => { locations.push(item.location) }
      }
    }
  )
  return { ...result, locations }
}

describe("PPTX chat attachments", () => {
  it("binds text and pictures to physical slide order across hidden and blank slides", async () => {
    const zip = deck(6)
    edit(zip, main, xml => xml.replace("s1", "swap").replace("s5", "s1").replace("swap", "s5"))
    for (const n of [2, 6]) {
      edit(zip, "ppt/slides/slide" + n + ".xml", xml => xml.replace("<p:sld ", '<p:sld show="0" '))
    }
    edit(zip, "ppt/slides/slide3.xml", xml => xml.replace(
      "<p:spTree>", '<p:spTree><p:nvGrpSpPr><p:cNvPr hidden="1"/></p:nvGrpSpPr>'
    ))
    edit(zip, "ppt/slides/slide4.xml", xml => xml.replace(/<p:spTree>.*<\/p:spTree>/, "<p:spTree/>"))
    const result = await indexedSlides(zip, "slides.PPSX")
    expect(result.pageCount).toBe(6)
    expect(result.pageStarts).toEqual([1, 2, 2, 2, 2, 3])
    expect(result.locations).toEqual(["第 1 张幻灯片", "第 5 张幻灯片"])
    expect(result.passages.map(item => item.text)).toEqual(["D3_SLIDE_5", "D3_SLIDE_1"])
    expect(result.passages[1].location).toContain("第 5 张幻灯片")
    expect(result.completeTail).toBe(false)
    expect(JSON.stringify(result)).not.toMatch(/D3_SLIDE_[236]|D3_HIDDEN/)
  })

  it("separates a page with no text from a page with no image", async () => {
    const zip = deck(2)
    edit(zip, slide, xml => xml.replace("D3_SLIDE_1", ""))
    edit(zip, "ppt/slides/slide2.xml", xml => xml.replace(/<p:pic>.*<\/p:pic>/, ""))
    const result = await indexedSlides(zip)
    expect(result.pageStarts).toEqual([1, 1])
    expect(result.locations).toEqual(["第 1 张幻灯片"])
    expect(result.passages).toMatchObject([{ text: "D3_SLIDE_2" }])
  })

  it("records the declared total separately from indexed slides at the page cap", async () => {
    const result = await indexedSlides(deck(501))
    expect(result.pageCount).toBe(501)
    expect(result.pageStarts).toHaveLength(500)
    expect(result.passages.at(-1)?.text).toBe("D3_SLIDE_500")
    expect(result.completeTail).toBe(false)
  }, 15000)

  it("places images after the delivery cutoff without exposing internal tokens or splitting Unicode", async () => {
    for (const length of [98000, 1048574, 1048576 + 2048 - 18]) {
      const zip = deck()
      edit(zip, slide, xml => xml.replace("D3_SLIDE_1", "x".repeat(length) + "😀".repeat(2)))
      let snapshot: import("./file-attachment-parser/protocol").DraftPreviewText | undefined
      const model = await parseFileBytes("slides.pptx", bytes(zip), 96000, true, false, undefined,
        { chatFile: true, fairText: true }, value => { snapshot = value })
      expect(model.content).toHaveLength(96000)
      expect(model.figureAnchors).toEqual([])
      expect(snapshot).toBeDefined()
      expect(snapshot!.content).not.toMatch(/cmb-figure-|[\ud800-\udfff]$/u)
      if (length === 98000) {
        expect(snapshot!.content).toContain("😀😀")
        expect(snapshot!.content).toContain("【图 1】")
        expect(snapshot!.figureAnchors?.[0].start).toBe(snapshot!.content.indexOf("【图 1】"))
      } else {
        expect(snapshot!.truncated).toBe(true)
        expect(snapshot!.content.length).toBeLessThanOrEqual(1048576)
      }
    }
  })

  it.each(["jpeg", "webp"] as const)(
    "keeps an explicitly embedded %s without transcoding it",
    async (format) => {
      const zip = deck()
      const data = await sharp({ create: { width: 3, height: 4, channels: 3, background: "blue" } })
        .toFormat(format)
        .toBuffer()
      zip.addFile("ppt/media/photo." + format, data)
      edit(zip, links, (text) => text.replace("../media/image1.png", "/ppt/media/photo." + format))
      const result = await parse(zip)
      expect(Buffer.from(result.documentImages![0].bytes)).toEqual(data)
    }
  )

  it("excludes hidden picture groups and externally linked blips even with an embedded fallback", async () => {
    const zip = deck(2)
    edit(zip, slide, (text) =>
      text
        .replace("<p:pic>", '<p:grpSp><p:nvGrpSpPr><p:cNvPr hidden="true"/></p:nvGrpSpPr><p:pic>')
        .replace("</p:pic>", "</p:pic></p:grpSp>")
    )
    edit(zip, "ppt/slides/slide2.xml", (text) =>
      text.replace('r:embed="img"', 'r:embed="img" r:link="url"')
    )
    const result = await parse(zip)
    expect(result.embeddedImageCount).toBeUndefined()
    expect(result.visualNotice).toContain("链接不支持")
  })

  it("does not publish a disguised binary or script as a PNG", async () => {
    const zip = deck()
    zip.updateFile("ppt/media/image1.png", Buffer.from("BINARY_SENTINEL"))
    const result = await parse(zip)
    expect(result.embeddedImageCount).toBeUndefined()
    expect(result.content).not.toContain("BINARY_SENTINEL")
    expect(result.visualNotice).toContain("无法读取")
  })

  it("uses the presentation order, preserves repeated images and ignores notes and hidden slides", async () => {
    const zip = deck(3)
    edit(zip, main, (text) => text.replace("s1", "swap").replace("s3", "s1").replace("swap", "s3"))
    edit(zip, "ppt/slides/slide2.xml", (text) => text.replace("<p:sld ", '<p:sld show="0" '))
    zip.addFile("ppt/media/unused.png", png)
    const result = await parse(zip)
    expect(result.content).toMatch(
      /第 1 张幻灯片】\nD3_SLIDE_3\n【图 1】\n【第 3 张幻灯片】\nD3_SLIDE_1\n【图 2】/
    )
    expect(result.content).not.toMatch(/D3_HIDDEN|D3_SLIDE_2/)
    expect(result.textSource?.firstAuthorOffset).toBe(result.content.indexOf("D3_SLIDE_3"))
    expect(result.documentImages?.map((img) => img.sourceIndex)).toEqual([0, 1])
    expect(result.visualNotice).toContain("裁剪")
    expect(await parse(zip, true, 6)).toMatchObject({
      textSource: { firstAuthorOffset: null },
      truncated: true
    })
    await expect(parseFileBytes("slides.pptx", bytes(zip))).rejects.toThrow("不支持")
  })

  it("keeps group and table text but skips hidden shapes, chart data and unrelated namespaces", async () => {
    const zip = deck()
    edit(zip, slide, (text) =>
      text
        .replace("<p:sp>", "<p:grpSp><p:sp>")
        .replace("</p:sp>", "</p:sp></p:grpSp>")
        .replace("D3_SLIDE_1", "案例【图 1】</a:t></a:r></a:p><a:p><a:r><a:t>第二行")
        .replace(
          "</p:spTree>",
          '<p:sp><p:nvSpPr><p:cNvPr hidden="1"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>SECRET</a:t></a:r></a:p></p:txBody></p:sp>' +
            "<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc>" +
            "<a:txBody><a:p><a:r><a:t>单元格</a:t></a:r></a:p></a:txBody>" +
            '</a:tc></a:tr></a:tbl><c:chart xmlns:c="urn:chart"><a:t>SECRET</a:t></c:chart>' +
            '</a:graphicData></a:graphic></p:graphicFrame><p:sp xmlns:p="urn:other"><a:t>SECRET</a:t></p:sp></p:spTree>'
        )
    )
    const result = await parse(zip)
    expect(result.content).toContain("案例【图 1】\n第二行")
    expect(result.content).toContain("单元格")
    expect(result.content).not.toContain("SECRET")
    expect(result.figureAnchors).toHaveLength(1)
    expect(result.figureAnchors?.[0].start).toBe(result.content.lastIndexOf("【图 1】"))
    expect(result.visualNotice).toContain("图表")
  })

  it("never treats generated captions as text or grants a replacement for an omitted figure", async () => {
    const zip = deck(3)
    for (const n of [1, 2, 3]) {
      edit(zip, "ppt/slides/slide" + n + ".xml", (text) => text.replace("D3_SLIDE_" + n, ""))
    }
    edit(zip, links, (text) => text.replace("image1.png", "gone.png"))
    const result = await parse(zip)
    expect(result.textSource?.firstAuthorOffset).toBeNull()
    expect(result.documentImages?.map((img) => img.sourceIndex)).toEqual([1, 2])
    const page = await parse(zip, { count: 2, sources: [1, 2], indices: [1] })
    expect(page.documentImages).toHaveLength(1)
    expect(page.documentImages?.[0]).toMatchObject({ index: 1, sourceIndex: 2 })
    expect(Buffer.from(page.documentImages![0].bytes)).toEqual(png)
    await expect(parse(zip, { count: 2, sources: [0, 2], indices: [0] })).rejects.toThrow("清单")
  })

  it.each([
    ['Target="../media/image1.png"', 'TargetMode="External" Target="../media/image1.png"'],
    ["../media/image1.png", "https://example.invalid/file.png"],
    ["../media/image1.png", "../../ppt/media/image1.png"],
    ["../media/image1.png", "../media/../media/image1.png"],
    ["../media/image1.png", "../media/image1.svg"],
    ["/relationships/image", "/relationships/oleObject"]
  ])("ignores media outside the internal relationship policy (%s -> %s)", async (from, to) => {
    const zip = deck()
    edit(zip, links, (text) => text.replace(from, to))
    const result = await parse(zip)
    expect(result.content).toContain("D3_SLIDE_1")
    expect(result.embeddedImageCount).toBeUndefined()
    expect(result.visualNotice).toContain("不支持")
  })

  it.each([
    [main, "p:presentation", "p:notPresentation"],
    [main, "presentationml/2006/main", "presentationml/other"],
    [mainLinks, "slides/slide1.xml", "../private.xml"],
    [mainLinks, "/relationships/slide", "/relationships/notesSlide"],
    [links, "Id=", 'TargetMode="Internal" Id="img"/><Relationship Id='],
    [slide, "<p:sld ", "<!DOCTYPE data><p:sld "],
    [slide, "</p:sld>", "</p:Other>"],
    ["[Content_Types].xml", "presentation.main+xml", "other.main+xml"]
  ])("does not return partial document data for a malformed part %s %s", async (path, from, to) => {
    const zip = deck()
    edit(zip, path, (text) => text.replace(from, to))
    expect(await parse(zip)).toMatchObject({ fileInfoOnly: true, content: "", filePath: "" })
  })

  it("reports the page and visual limits independently", async () => {
    const result = await parse(deck(501))
    expect(result.content).toContain("D3_SLIDE_500")
    expect(result.content).not.toContain("D3_SLIDE_501")
    expect(result.documentImages).toHaveLength(256)
    expect(result.truncated).toBe(true)
    expect(result.visualNotice).toMatch(/500.*256/)
  }, 15000)

  it("enforces XML size, complexity and nesting limits", async () => {
    const zip = deck()
    zip.updateFile(slide, Buffer.alloc(4 * 1024 * 1024 + 1, 32))
    await expect(parse(zip)).rejects.toThrow("4 MiB")
    zip.updateFile(slide, Buffer.from("<a/>".repeat(60001)))
    await expect(parse(zip)).rejects.toThrow("节点")
    const deep = deck()
    edit(deep, slide, (text) =>
      text
        .replace("<p:sp>", "<p:grpSp>".repeat(65) + "<p:sp>")
        .replace("</p:sp>", "</p:sp>" + "</p:grpSp>".repeat(65))
    )
    await expect(parse(deep)).rejects.toThrow("嵌套")
  })

  it("charges duplicate inflations but skips all unselected images in a preview", async () => {
    const zip = deck(32)
    zip.updateFile("ppt/media/image1.png", Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024)]))
    await expect(parse(zip)).rejects.toThrow("64 MiB")
    const page = await parse(zip, { count: 1, sources: [31], indices: [0] })
    expect(page.documentImages?.map((img) => img.sourceIndex)).toEqual([31])
  })

  it("rejects a forged uncompressed length before accepting media", async () => {
    const source = Buffer.from(bytes(deck()))
    const name = source.lastIndexOf(Buffer.from("ppt/media/image1.png"))
    expect(source.readUInt32LE(name - 46)).toBe(0x02014b50)
    source.writeUInt32LE(1, name - 46 + 24)
    await expect(
      parseFileBytes("file.pptx", Uint8Array.from(source).buffer, 100, true, false, undefined, {
        chatFile: true
      })
    ).rejects.toThrow("解压长度")
  })
})
