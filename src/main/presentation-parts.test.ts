import { createHash } from "node:crypto"
import AdmZip from "adm-zip"
import { describe, expect, it, vi } from "vitest"
import { visualPptx } from "../../tests/support/document-attachment-fixtures.mjs"
import { parseSourceProjection, ProjectionBudget } from "./attachment-reader/index-source"
import { parseFileBytes } from "./file-parser"
import { parseOfficeFilePreview } from "./workspace-file-preview/office-preview"

const root = "http://schemas.openxmlformats.org"
const relationships = root + "/officeDocument/2006/relationships"
const chart = root + "/drawingml/2006/chart"
const diagram = root + "/drawingml/2006/diagram"
const dsp = "http://schemas.microsoft.com/office/drawing/2008/diagram"
const slide = "ppt/slides/slide1.xml"
const links = "ppt/slides/_rels/slide1.xml.rels"
const chartPath = "ppt/charts/chart1.xml"
const namespaces = 'xmlns:a="' + root + '/drawingml/2006/main" xmlns:dsp="' + dsp + '"'
const documentName = "report.pptx"

function edit(zip: AdmZip, name: string, from: string, to: string) {
  const xml = zip.readAsText(name)
  expect(xml).toContain(from)
  zip.updateFile(name, Buffer.from(xml.replace(from, to)))
}

function sample() {
  const zip = new AdmZip(
    visualPptx(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64"
      )
    )
  )
  edit(
    zip,
    slide,
    "</p:spTree>",
    `
    <p:graphicFrame><a:graphic><a:graphicData uri="${chart}">
      <c:chart xmlns:c="${chart}" r:id="c"/>
    </a:graphicData></a:graphic></p:graphicFrame>
    <p:graphicFrame><a:graphic><a:graphicData uri="${diagram}">
      <dgm:relIds xmlns:dgm="${diagram}" r:dm="data"/>
    </a:graphicData></a:graphic></p:graphicFrame></p:spTree>`
  )
  edit(
    zip,
    links,
    "</Relationships>",
    `
    <Relationship Id="c" Type="${relationships}/chart" Target="../charts/chart1.xml"/>
    <Relationship Id="data" Type="${relationships}/diagramData" Target="/ppt/diagrams/data1.xml"/>
    <Relationship Id="rendered" Type="http://schemas.microsoft.com/office/2007/relationships/diagramDrawing" Target="../diagrams/drawing1.xml"/>
    </Relationships>`
  )
  zip.addFile(
    chartPath,
    Buffer.from(`
    <c:chartSpace xmlns:c="${chart}" ${namespaces}><c:chart>
      <c:title><c:tx><c:rich><a:p><a:r><a:t>收入&lt;净&gt;</a:t></a:r></a:p></c:rich></c:tx></c:title>
      <c:plotArea><c:barChart><c:ser>
        <c:tx><c:v>季度销售</c:v></c:tx>
        <c:cat><c:strRef><c:f>SECRET_FORMULA</c:f><c:strCache>
          <c:ptCount val="2"/><c:pt idx="0"><c:v>华南</c:v></c:pt>
          <c:pt idx="1"><c:v>华北</c:v></c:pt>
        </c:strCache></c:strRef></c:cat>
        <c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>92361</c:v></c:pt></c:numCache></c:numRef></c:val>
      </c:ser><c:dLbls><c:dLbl><c:tx><c:v>已确认</c:v></c:tx></c:dLbl>
        <c:dLbl><c:delete val="1"/><c:tx><c:v>SECRET_DELETED</c:v></c:tx></c:dLbl>
      </c:dLbls><c:axId val="1"/></c:barChart>
      <c:catAx><c:axId val="1"/><c:delete val="0"/><c:tickLblPos val="nextTo"/></c:catAx>
      <c:valAx><c:title><c:tx><c:rich><a:p><a:r><a:t>万元</a:t></a:r></a:p></c:rich></c:tx></c:title></c:valAx>
      </c:plotArea><c:legend/><c:extLst><c:ser><c:tx><c:v>SECRET_FILTERED</c:v></c:tx></c:ser></c:extLst>
    </c:chart></c:chartSpace>`)
  )
  zip.addFile(
    "ppt/diagrams/data1.xml",
    Buffer.from(`
    <dgm:dataModel xmlns:dgm="${diagram}" ${namespaces}>
      <dgm:ptLst><dgm:pt><dgm:t><a:p><a:r><a:t>SECRET_DATA</a:t></a:r></a:p></dgm:t></dgm:pt></dgm:ptLst>
      <dgm:extLst><a:ext><dsp:dataModelExt relId="rendered"/></a:ext></dgm:extLst>
    </dgm:dataModel>`)
  )
  zip.addFile(
    "ppt/diagrams/drawing1.xml",
    Buffer.from(`
    <dsp:drawing ${namespaces}><dsp:spTree>
      <dsp:sp><dsp:txBody><a:p><a:r><a:t>立项</a:t></a:r><a:r><a:t>审批</a:t></a:r></a:p></dsp:txBody></dsp:sp>
      <dsp:sp><dsp:nvSpPr><dsp:cNvPr hidden="1"/></dsp:nvSpPr>
        <dsp:txBody><a:p><a:r><a:t>SECRET_HIDDEN</a:t></a:r></a:p></dsp:txBody></dsp:sp>
    </dsp:spTree></dsp:drawing>`)
  )
  return zip
}

const parse = (zip: AdmZip) =>
  parseFileBytes(
    documentName,
    Uint8Array.from(zip.toBuffer()).buffer,
    96000,
    true,
    false,
    undefined,
    { chatFile: true }
  )

describe("PPTX chart and SmartArt labels", () => {
  it.each([
    ["ppsx", "application/vnd.openxmlformats-officedocument.presentationml.slideshow.main+xml"],
    ["pptm", "application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml"],
    ["ppsm", "application/vnd.ms-powerpoint.slideshow.macroEnabled.main+xml"]
  ])("reads only static slide content for %s packages", async (ext, main) => {
    const zip = sample()
    edit(
      zip,
      "[Content_Types].xml",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
      main
    )
    edit(
      zip,
      "ppt/_rels/presentation.xml.rels",
      "</Relationships>",
      '<Relationship Id="vba" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="vbaProject.bin"/></Relationships>'
    )
    zip.addFile("ppt/vbaProject.bin", Buffer.from("SECRET_VBA"))
    const result = await parseFileBytes(
      "demo." + ext,
      Uint8Array.from(zip.toBuffer()).buffer,
      96000,
      true,
      false,
      undefined,
      { chatFile: true }
    )
    expect(result.content).toContain("华北")
    expect(result.content).not.toContain("SECRET")
  })

  it("preserves labels in the direct message, on-demand index and escaped file preview", async () => {
    const zip = sample()
    const bytes = Uint8Array.from(zip.toBuffer())
    const projection = await parseSourceProjection(
      documentName,
      bytes,
      createHash("sha256").update(bytes).digest("hex"),
      {
        budget: new ProjectionBudget(),
        check: vi.fn(),
        risk: vi.fn(),
        desktopCoverage: vi.fn(),
        deferred: { chargeEntry: vi.fn(), describeFigure: vi.fn() }
      }
    )
    expect(projection.passages[0].location).toContain("第 1 张幻灯片")
    const direct = await parse(zip)
    expect(direct.documentImages).toHaveLength(1)
    const preview = await parseOfficeFilePreview(Buffer.from(bytes), documentName, vi.fn())
    if (preview.kind !== "pptx") throw new Error("expected pptx")
    expect(preview.html).toContain("收入&lt;净&gt;")
    for (const content of [
      direct.content,
      projection.passages.map((p) => p.text).join(""),
      preview.html
    ]) {
      expect(content).toMatch(/D3_SLIDE_1.*收入.*万元.*季度销售.*华南.*华北.*已确认.*立项审批/s)
      expect(content).not.toMatch(/SECRET|92361/)
    }
  })

  it("keeps enabled multi-level categories and omits suppressed upper labels", async () => {
    const zip = sample()
    edit(
      zip,
      chartPath,
      "<c:cat><c:strRef>",
      `<c:cat><c:multiLvlStrRef><c:multiLvlStrCache>
      <c:lvl><c:pt idx="0"><c:v>杭州</c:v></c:pt></c:lvl>
      <c:lvl><c:pt idx="0"><c:v>浙江</c:v></c:pt></c:lvl>
      </c:multiLvlStrCache></c:multiLvlStrRef></c:cat><c:ext><c:strRef>`
    )
    edit(zip, chartPath, "</c:strRef></c:cat>", "</c:strRef></c:ext>")
    expect((await parse(zip)).content).toContain("杭州\n浙江")
    edit(zip, chartPath, "</c:catAx>", '<c:noMultiLvlLbl val="1"/></c:catAx>')
    const result = await parse(zip)
    expect(result.content).toContain("杭州")
    expect(result.content).not.toMatch(/浙江|华北/)
  })

  it("skips hidden axes, legend and the containing SmartArt frame", async () => {
    const zip = sample()
    edit(zip, chartPath, "nextTo", "none")
    edit(zip, chartPath, "<c:legend/>", "")
    edit(
      zip,
      slide,
      `<a:graphic><a:graphicData uri="${diagram}">`,
      `<p:nvGraphicFramePr><p:cNvPr hidden="1"/></p:nvGraphicFramePr><a:graphic><a:graphicData uri="${diagram}">`
    )
    const { content } = await parse(zip)
    expect(content).toContain("收入<净>")
    expect(content).not.toMatch(/季度销售|华南|华北|立项|SECRET/)
  })

  it.each([
    [links, 'Id="c"', 'Id="c" TargetMode="External"'],
    [links, "../charts/chart1.xml", "../charts/../charts/chart1.xml"],
    [links, "/relationships/chart", "/relationships/other"],
    [slide, 'xmlns:c="' + chart + '"', 'xmlns:c="urn:other"']
  ])(
    "rejects untrusted chart links and does not fall back to editable SmartArt data (%s %s)",
    async (part, from, to) => {
      const zip = sample()
      edit(zip, part, from, to)
      edit(zip, links, 'Id="rendered"', 'Id="rendered" TargetMode="External"')
      const { content } = await parse(zip)
      expect(content).toContain("D3_SLIDE_1")
      expect(content).not.toMatch(/收入|立项|SECRET/)
    }
  )

  it("applies existing part validation and resource ceilings to chart XML", async () => {
    const zip = sample()
    zip.updateFile(chartPath, Buffer.from("<!DOCTYPE chart><chart/>"))
    expect(await parse(zip)).toMatchObject({ fileInfoOnly: true })
    zip.updateFile(chartPath, Buffer.alloc(4 * 1024 * 1024 + 1))
    await expect(parse(zip)).rejects.toThrow("4 MiB")
  })
})
