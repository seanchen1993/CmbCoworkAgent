import sharp from "sharp"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"
import { OfficeFilePreview } from "../components/tabs/OfficeFilePreview"
import {
  OFFICE_PREVIEW_MAX_COLUMNS,
  OFFICE_PREVIEW_MAX_NODES,
  OFFICE_PREVIEW_MAX_ROWS,
  OFFICE_PREVIEW_MAX_SHEETS,
  type WorkspaceOfficePreviewData
} from "../../../shared/workspace-file-preview"

const text = (value: string) => ({ nodeType: 3, textContent: value }) as ChildNode
function element(
  tagName: string,
  childNodes: ChildNode[] = [],
  attributes: Record<string, string> = {}
) {
  return {
    nodeType: 1,
    tagName,
    childNodes,
    getAttribute: (name: string) => attributes[name] ?? null
  } as unknown as ChildNode
}
function renderNodes(nodes: ChildNode[], images?: ArrayBuffer[], kind: "docx" | "pptx" = "docx") {
  vi.stubGlobal(
    "DOMParser",
    class {
      parseFromString() {
        return { querySelector: () => ({ content: { childNodes: nodes } }) }
      }
    }
  )
  const html = renderToStaticMarkup(
    createElement(OfficeFilePreview, {
      filePath: "核对报告." + kind,
      preview: { kind, html: "<p>fixture</p>", images }
    })
  )
  return { html, truncated: html.includes("仅展示部分内容") }
}
function renderWorkbook(
  sheets: Extract<WorkspaceOfficePreviewData, { kind: "spreadsheet" }>["sheets"],
  truncated = false,
  images?: ArrayBuffer[]
) {
  return renderToStaticMarkup(
    createElement(OfficeFilePreview, {
      filePath: "核对报告.xlsx",
      preview: { kind: "spreadsheet", sheets, truncated, images }
    })
  )
}

afterEach(() => vi.unstubAllGlobals())

describe("Office safe content projection", () => {
  it("retains Chinese headings, lists, table cells and safe spans while discarding source attributes", () => {
    const { html, truncated } = renderNodes([
      element("h1", [text("核对报告")], { style: "position:fixed", onclick: "alert(1)" }),
      element("ol", [element("li", [text("退款 -7.20，合计 74.13")])]),
      element("table", [
        element("tbody", [
          element("tr", [
            element("td", [text("金额")], { colspan: "2", rowspan: "3", onmouseover: "alert(1)" })
          ])
        ])
      ])
    ])
    expect(html).toContain("核对报告</h1>")
    expect(html).toContain("<ol")
    expect(html).toContain("<li>退款 -7.20，合计 74.13</li>")
    expect(html).toContain('colSpan="2" rowSpan="3"')
    expect(html).not.toMatch(/onclick|onmouseover|position:fixed|style=/i)
    expect(truncated).toBe(false)
  })

  it("projects only validated re-encoded images, once each, in document order", async () => {
    const raster = await sharp({ create: { width: 3, height: 2, channels: 3, background: "red" } })
      .webp()
      .toBuffer()
    const slot = (index: string) =>
      element("span", [], {
        "data-office-image": index,
        src: "file:///secret",
        onerror: "alert(1)",
        style: "position:fixed"
      })
    const { html } = renderNodes(
      [
        text("图前"),
        slot("0"),
        text("图后"),
        slot("0"),
        slot("1"),
        slot("2"),
        slot("03"),
        slot("https://bad.invalid")
      ],
      [Uint8Array.from(raster).buffer, new TextEncoder().encode("<svg />").buffer]
    )
    expect(html).toMatch(
      /图前<span [^>]*data-draft-figure="0"[^>]*><button [^>]*><img [^>]*alt="第 1 张图片"[^>]*loading="lazy"[^>]*><\/button><\/span>图后/
    )
    expect(html.match(/<img /g)).toHaveLength(1)
    expect(html.match(/图片不可用/g)).toHaveLength(5)
    expect(html).not.toMatch(/src=|secret|alert|fixed|invalid|onerror/)
    const many = renderNodes([slot("100"), slot("255"), slot("256")],
      Array(257).fill(Uint8Array.from(raster).buffer))
    expect(many.html.match(/<img /g)).toHaveLength(2)
    expect(many.html.match(/图片不可用/g)).toHaveLength(1)
  })

  it("labels compact Office pixels by their original positions and rejects invalid ordinals", async () => {
    const raster = await sharp({ create: { width: 3, height: 2, channels: 3, background: "blue" } })
      .webp()
      .toBuffer()
    const ordinals = ["4", "0", "-1", "1.5", String(OFFICE_PREVIEW_MAX_NODES + 1), "x", "0x4"]
    const { html } = renderNodes(
      ordinals.map((ordinal, index) =>
        element("span", [], {
          "data-office-image": String(index),
          "data-office-ordinal": ordinal
        })
      ),
      ordinals.map(() => Uint8Array.from(raster).buffer)
    )
    expect(html).toContain('alt="第 4 张图片"')
    expect(html).toContain('aria-label="第 4 张图片"')
    expect(html).toContain('aria-label="预览图片 核对报告.docx · 第 4 张"')
    expect(html.replace(/<[^>]+>/g, "")).not.toMatch(/核对报告|第 4 张/)
    expect(html.match(/<img /g)).toHaveLength(1)
    expect(html.match(/图片不可用/g)).toHaveLength(6)
  })

  it("preserves authored slide and table order without adding captions or following links", async () => {
    const raster = await sharp({ create: { width: 3, height: 2, channels: 3, background: "blue" } })
      .webp()
      .toBuffer()
    const { html } = renderNodes(
      [
        element("h2", [text("第 1 张幻灯片")]),
        element("table", [
          element("tbody", [
            element("tr", [
              element("td", [
                text("前"),
                element("span", [], { "data-office-image": "0", "data-office-ordinal": "4" }),
                text("后")
              ])
            ])
          ])
        ]),
        element("h2", [text("第 2 张幻灯片")]),
        element("a", [text("来源")], { href: "file:///x" })
      ],
      [Uint8Array.from(raster).buffer],
      "pptx"
    )
    expect(html).toMatch(
      /第 1 张幻灯片.*<td[^>]*>前.*核对报告.pptx · 第 4 张.*后<\/td>.*第 2 张幻灯片.*来源/
    )
    expect(html).not.toMatch(/figcaption|href=|file:|src=/)
    expect(html.replace(/<[^>]+>/g, "")).toBe("第 1 张幻灯片前后第 2 张幻灯片来源")
  })

  it("removes executable/resource subtrees and turns links into escaped plain content", () => {
    const blocked = [
      "script",
      "style",
      "link",
      "meta",
      "iframe",
      "object",
      "embed",
      "img",
      "picture",
      "video",
      "audio",
      "svg",
      "math",
      "form",
      "input",
      "template"
    ]
    const { html } = renderNodes([
      ...blocked.map((tag) =>
        element(tag, [text(`blocked-${tag}`)], {
          src: "file:///secret",
          href: "https://example.invalid"
        })
      ),
      element("a", [text('<img src="file:///secret">来源')], {
        href: "javascript:alert(1)",
        target: "_blank"
      }),
      element("div", [element("span", [text("中文正文")])])
    ])
    expect(html).toContain("&lt;img src=&quot;file:///secret&quot;&gt;来源中文正文</div>")
    expect(html).not.toMatch(/blocked-|<a\b|<img\b|href=|javascript:/)
  })

  it.each(["0", "-1", "101", "999999", "2e1", "2.5", "01", " 2", '2" onclick="x'])(
    "rejects unsafe table span %s",
    (span) => {
      const { html } = renderNodes([
        element("table", [
          element("tbody", [
            element("tr", [element("td", [text("单元格")], { colspan: span, rowspan: span })])
          ])
        ])
      ])
      expect(html).not.toMatch(/colSpan|rowSpan/)
      expect(html).toContain("单元格</td>")
    }
  )

  it("keeps DOMParser input inside an inert template even when input contains closing template tags", () => {
    const parseFromString = vi.fn(() => ({
      querySelector: () => ({ content: { childNodes: [element("p", [text("来源")])] } })
    }))
    vi.stubGlobal(
      "DOMParser",
      class {
        parseFromString = parseFromString
      }
    )
    const html = renderToStaticMarkup(
      createElement(OfficeFilePreview, {
        filePath: "来源.docx",
        preview: {
          kind: "docx",
          html: '<p>来源</p></TeMpLaTe ><img src="https://example.invalid/x"><iframe src="file:///x">'
        }
      })
    )
    const [source, mime] = parseFromString.mock.calls[0] as unknown as [string, string]
    expect(mime).toBe("text/html")
    expect(source.startsWith("<template>")).toBe(true)
    expect(source.match(/<\/template/gi)).toHaveLength(1)
    expect(source).toContain("&lt;/template >")
    expect(html).toContain("来源</p>")
  })

  it("caps projected nodes and deeply nested content with an explicit truncation result", () => {
    const bounded = renderNodes(
      Array.from({ length: OFFICE_PREVIEW_MAX_NODES + 1 }, (_, index) => text(`#${index}#`))
    )
    expect(bounded.truncated).toBe(true)
    expect(bounded.html).toContain(`#${OFFICE_PREVIEW_MAX_NODES - 1}#`)
    expect(bounded.html).not.toContain(`#${OFFICE_PREVIEW_MAX_NODES}#`)
    let nested = text("too deep")
    for (let index = 0; index < 100; index++) nested = element("span", [nested])
    const deep = renderNodes([nested])
    expect(deep.truncated).toBe(true)
    expect(deep.html).not.toContain("too deep")
  })
})

describe("Shared spreadsheet content preview", () => {
  it("interleaves validated drawings after each row, including sheet-only drawings", async () => {
    const raster = await sharp({ create: { width: 3, height: 2, channels: 3, background: "blue" } })
      .webp()
      .toBuffer()
    const images = [Uint8Array.from(raster).buffer, Uint8Array.from(raster).buffer]
    const html = renderWorkbook(
      [
        {
          name: "明细",
          rows: [["表头"], ["第一行"], ["第二行"]],
          truncated: false,
          drawings: [
            { row: 0, column: 1, reason: "<img src=bad>" },
            { row: 1, column: 0, image: 0, ordinal: 4 },
            { row: 1, column: 1, image: 0 },
            { row: 3, column: 0, image: 1, ordinal: 6 }
          ]
        },
        {
          name: "未打开",
          rows: [],
          truncated: false,
          drawings: [{ row: 0, column: 0, image: 1, ordinal: 7 }]
        }
      ],
      false,
      images
    )
    expect(html).toMatch(
      /表头.*&lt;img src=bad&gt;.*第一行.*核对报告.xlsx · 第 4 张.*图片不可用.*第二行.*第 6 张图片/
    )
    expect(html).not.toMatch(/第 7 张|<img src=bad/)
    expect(html.match(/<img /g)).toHaveLength(2)
    const only = renderWorkbook(
      [
        {
          name: "图",
          rows: [],
          truncated: false,
          drawings: [{ row: 0, column: 0, image: 1, ordinal: 7 }]
        }
      ],
      false,
      images
    )
    expect(only).toContain("第 7 张图片")
    expect(only).not.toContain("工作表为空")
  })

  it("uses workbook tabs and escapes cell content without calculating formulas", () => {
    const html = renderWorkbook([
      {
        name: "明细",
        rows: [['<img src=x onerror="alert(1)">', "=SUM(B2:B4)（未计算）", "74.13"]],
        truncated: false
      },
      { name: "汇总", rows: [["second sheet"]], truncated: false }
    ])
    expect(html).toContain('role="tablist"')
    expect(html).toContain('role="tabpanel"')
    expect(html).toContain("明细</button>")
    expect(html).toContain("汇总</button>")
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;")
    expect(html).not.toContain("<img")
    expect(html).toContain("=SUM(B2:B4)（未计算）")
    expect(html).not.toContain("second sheet")
  })

  it("bounds rows, columns and sheet tabs and makes truncation visible", () => {
    const row = Array.from(
      { length: OFFICE_PREVIEW_MAX_COLUMNS + 1 },
      (_, index) => `column-${index}`
    )
    const sheets = Array.from({ length: OFFICE_PREVIEW_MAX_SHEETS + 1 }, (_, index) => ({
      name: `sheet-${index}`,
      rows: Array.from({ length: OFFICE_PREVIEW_MAX_ROWS + 1 }, () => row),
      truncated: false
    }))
    const html = renderWorkbook(sheets)
    expect(html.match(/<tr>/g)).toHaveLength(OFFICE_PREVIEW_MAX_ROWS)
    expect(html.match(/<td\b/g)).toHaveLength(
      (OFFICE_PREVIEW_MAX_ROWS - 1) * OFFICE_PREVIEW_MAX_COLUMNS
    )
    expect(html.match(/role="tab"/g)).toHaveLength(OFFICE_PREVIEW_MAX_SHEETS)
    expect(html).not.toContain(`column-${OFFICE_PREVIEW_MAX_COLUMNS}`)
    expect(html).toContain("仅展示部分行、列或工作表")
  })

  it("renders workbook limitations as escaped text next to the sheet", () => {
    const html = renderToStaticMarkup(
      createElement(OfficeFilePreview, {
        filePath: "报告.xlsx",
        preview: {
          kind: "spreadsheet",
          sheets: [{ name: "明细", rows: [["数据"]], truncated: false }],
          truncated: false,
          notice: "已省略 <隐藏行>"
        }
      })
    )
    expect(html).toContain("已省略 &lt;隐藏行&gt;")
    expect(html).toContain("数据")
  })

  it("shows empty sheets and upstream truncation without inventing data", () => {
    expect(renderWorkbook([])).toContain("工作表为空")
    expect(renderWorkbook([{ name: "空表", rows: [], truncated: true }])).toContain(
      "请下载查看完整工作簿"
    )
    expect(renderWorkbook([{ name: "空表", rows: [], truncated: false }], true)).toContain(
      "请下载查看完整工作簿"
    )
  })

  it("keeps table headers, preview row numbers and fixed-width cells readable without interpreting text", () => {
    const longValue = "长备注".repeat(100)
    const html = renderWorkbook([
      {
        name: "明细",
        rows: [
          ["编号", "金额", "备注"],
          ["A", "0", longValue],
          ["B", "74.13", '<b>literal</b>\t\n"quoted"'],
          ["C", "", "   "]
        ],
        truncated: false
      }
    ])
    expect(html).toContain("<thead")
    expect(html).toContain('scope="col"')
    expect(html).toContain('scope="row"')
    expect(html).toContain('aria-label="预览第 2 行 · 金额：0"')
    expect(html).toContain('aria-label="预览第 2 行 · 编号：A"')
    expect(html).toContain('aria-label="预览第 4 行 · 金额：空单元格"')
    expect(html).toContain('aria-label="预览第 3 行 · 备注：&lt;b&gt;literal&lt;/b&gt;')
    expect(html).toContain('data-office-row="1" data-office-column="1"')
    expect(html).toContain(">0</button>")
    expect(html).toContain(longValue)
    expect(html).toContain("&lt;b&gt;literal&lt;/b&gt;")
    expect(html).not.toContain("<b>literal</b>")
    expect(html).toContain("table-fixed")
    expect(html).toContain("width:176px")
    expect(html).toContain("truncate")
    expect(html).not.toContain('aria-label="所选单元格"')
  })

  it("does not multiply a long first cell into every row's accessible name", () => {
    const header = "长列名".repeat(2000)
    const html = renderWorkbook([
      {
        name: "长表头",
        rows: [[header], ["0"], [""]],
        truncated: false
      }
    ])
    const labels = html.match(/aria-label="预览第 [^"]*"/g) ?? []
    expect(labels).toHaveLength(3)
    expect(labels.every((label) => label.length < 260)).toBe(true)
    expect(labels.slice(1).every((label) => label.length < 130)).toBe(true)
    expect(html).toContain(header)
    expect(html).toContain(">0</button>")
  })
})
