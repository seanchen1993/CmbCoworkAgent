import { wordEmfBudget } from "../word-emf-text"
import type AdmZip from "adm-zip"
import {
  checkedOfficeData,
  checkOfficeDirectory,
  openOfficeArchive,
  prepareOfficeDocument
} from "../office-archive"
import { checkWorkbook, filterMergedCells, invalidWorkbook } from "../workbook-visibility"
import { MAX_DOCUMENT_PAGES } from "../paged-document"
import { visitPresentation } from "../presentation-parts"
import { sheetDrawingParts } from "../sheet-drawing-parts"
import type { CellObject } from "xlsx"
import {
  MAX_ATTACHMENT_DOCUMENT_BYTES,
  MAX_ATTACHMENT_IMAGE_BYTES
} from "../../shared/file-attachment"
import {
  OFFICE_PREVIEW_MAX_COLUMNS,
  OFFICE_PREVIEW_MAX_IMAGES,
  OFFICE_PREVIEW_MAX_IMAGE_BYTES,
  OFFICE_PREVIEW_MAX_TOTAL_IMAGE_BYTES,
  OFFICE_PREVIEW_IMAGE_EDGE,
  isOfficePreviewImage,
  OFFICE_PREVIEW_MAX_NODES,
  OFFICE_PREVIEW_MAX_OUTPUT_BYTES,
  OFFICE_PREVIEW_MAX_ROWS,
  OFFICE_PREVIEW_MAX_SHEETS,
  type WorkspaceSheetDrawing,
  type WorkspaceOfficePreviewData
} from "../../shared/workspace-file-preview"

/** Display the original formula when its cached result is absent; never calculate it. */
export function uncachedOfficeFormula(cell: CellObject): string | undefined {
  return cell.f && (cell.t === "z" || cell.v === null || cell.v === undefined)
    ? `=${cell.f.replace(/^=/, "")}（未计算）`
    : undefined
}

function previewTooLarge(): never {
  throw new Error("Office 预览内容超过上限，请保存原文件查看")
}

function assertSpreadsheetShape(zip: AdmZip): void {
  const workbook = zip.getEntry("xl/workbook.xml")
  if (!workbook) throw new Error("XLSX 缺少工作簿，无法预览")
  const count =
    workbook
      .getData()
      .toString("utf8")
      .match(/<(?:[\w.-]+:)?sheet(?:\s|\/|>)/g)?.length ?? 0
  if (count === 0) throw new Error("XLSX 没有可预览的工作表")
  if (count > OFFICE_PREVIEW_MAX_SHEETS) {
    throw new Error(`工作表超过 ${OFFICE_PREVIEW_MAX_SHEETS} 张，请保存原文件查看`)
  }
  // SheetJS has a row limit but no column limit. Reject wide XML before its cell parser.
  for (const entry of zip.getEntries()) {
    if (!/^xl\/worksheets\/[^/]+\.xml$/.test(entry.entryName)) continue
    const xml = entry.getData().toString("utf8")
    let rowCells = 0
    for (const match of xml.matchAll(/<(?:[\w.-]+:)?(row|dimension|c)\b([^>]*)>/g)) {
      if (match[1] === "row") rowCells = 0
      if (match[1] === "c" && ++rowCells > OFFICE_PREVIEW_MAX_COLUMNS) previewTooLarge()
      const reference = match[2].match(/\b(?:ref|r)=["']([A-Z]+\d+(?::[A-Z]+\d+)?)["']/)?.[1]
      const column = (reference?.split(":").at(-1) ?? "").match(/^[A-Z]+/)?.[0] ?? ""
      let index = 0
      for (const letter of column) index = index * 26 + letter.charCodeAt(0) - 64
      if (index > OFFICE_PREVIEW_MAX_COLUMNS) {
        throw new Error(`工作表超过 ${OFFICE_PREVIEW_MAX_COLUMNS} 列，请保存原文件查看`)
      }
    }
  }
}

// Decode one picture at a time in the preview worker. Only bounded WebP
// thumbnails cross IPC, independently of the model's embedded-image budget.
const previewInputBytes = 48 * 1024 * 1024

function officeDrawings(checkCancelled: () => void) {
  const images: ArrayBuffer[] = []
  let count = 0,
    input = 0,
    output = 0,
    pixels = 0
  const limit = "配图超过预览上限"
  const unsupported = "图片格式或尺寸不支持"
  const convert = async (part: string | undefined, load: (name: string) => Buffer) => {
    checkCancelled()
    if (
      ++count > OFFICE_PREVIEW_MAX_IMAGES ||
      input >= previewInputBytes ||
      output >= OFFICE_PREVIEW_MAX_TOTAL_IMAGE_BYTES
    )
      return limit
    if (!part) return "图片为外部链接或无法读取"
    if (/\.emf$/i.test(part)) return "暂不支持预览此 EMF 图片"
    if (/\.wmf$/i.test(part)) return "暂不支持预览此 WMF 图片"
    const format = /\.(png|jpe?g|webp)$/i.exec(part)?.[1].toLowerCase().replace("jpg", "jpeg")
    if (!format) return unsupported
    try {
      const source = load(part)
      input += source.length
      if (input > previewInputBytes || source.length > MAX_ATTACHMENT_IMAGE_BYTES)
        return limit
      if (
        source.length < 12 ||
        (format === "png" && source.readUInt32BE(0) !== 0x89504e47) ||
        (format === "jpeg" && source.readUInt16BE(0) !== 0xffd8) ||
        (format === "webp" &&
          (source.toString("ascii", 0, 4) !== "RIFF" || source.toString("ascii", 8, 12) !== "WEBP"))
      )
        return unsupported
      const { default: sharp } = await import("sharp")
      const decoder = sharp(source, { limitInputPixels: 24_000_000, failOn: "warning" })
      const metadata = await decoder.metadata()
      const { width, height } = metadata
      if (
        !width ||
        !height ||
        metadata.format !== format ||
        (metadata.pages ?? 1) > 1 ||
        Math.max(width, height) > 8192
      )
        return unsupported
      pixels += width * height
      if (pixels > 192_000_000) return limit
      checkCancelled()
      let bytes = await decoder
        .rotate()
        .flatten({ background: "#ffffff" })
        .resize(OFFICE_PREVIEW_IMAGE_EDGE, OFFICE_PREVIEW_IMAGE_EDGE, {
          fit: "inside",
          withoutEnlargement: true
        })
        .webp({ quality: 80 })
        .toBuffer()
      // Dense photos can exceed the per-image budget. Retry once from the
      // already bounded thumbnail rather than decoding the original again.
      const available = Math.min(
        OFFICE_PREVIEW_MAX_IMAGE_BYTES,
        OFFICE_PREVIEW_MAX_TOTAL_IMAGE_BYTES - output
      )
      if (bytes.length > available) {
        checkCancelled()
        const edge = OFFICE_PREVIEW_IMAGE_EDGE / 2
        bytes = await sharp(bytes)
          .resize(edge, edge, { fit: "inside", withoutEnlargement: true })
          .webp({ quality: 72 })
          .toBuffer()
        if (bytes.length > available) return limit
      }
      output += bytes.length
      const encoded = Uint8Array.from(bytes).buffer
      if (!isOfficePreviewImage(encoded)) return limit
      images.push(encoded)
      return images.length - 1
    } catch {
      checkCancelled()
      return "图片损坏或无法解码"
    }
  }
  return { images, convert }
}

type Drawings = ReturnType<typeof officeDrawings>

function imageHtml(token: number | string, ordinal: number) {
  return typeof token === "number"
    ? '<span data-office-image="' + token + '" data-office-ordinal="' + ordinal + '"></span>'
    : "<span>（" + token + "）</span>"
}

async function wordPreview(bytes: Buffer, drawings: Drawings, check: () => void) {
  const source = await prepareOfficeDocument(bytes, {
    word: true,
    wordLayer: { texts: new Map(), reserve: wordEmfBudget() },
    deferred: true,
    check,
    linkedImagePlaceholders: true
  })
  const mammoth = await import("mammoth")
  check()
  const tokens: (number | string | { text: string })[] = []
  let mismatch = false
  const converted = await mammoth.convertToHtml(
    { buffer: source.bytes },
    {
      externalFileAccess: false,
      includeEmbeddedStyleMap: false,
      styleMap: ["p[style-name='Title'] => h1:fresh"],
      convertImage: mammoth.images.imgElement(async (image) => {
        const name = source.drawings[tokens.length]
        // An empty entry is a linked image. Never ask Mammoth to read the link.
        if (name && (await image.readAsBuffer()).toString("utf8") !== name) mismatch = true
        const text = source.drawingText?.get(tokens.length)
        if (text) {
          tokens.push({ text })
          return { alt: "", src: String(tokens.length) }
        }
        tokens.push(
          await drawings.convert(name, (part) => {
            const entry = source.archive.getEntry(part)
            if (!entry || mismatch || entry.header.size > MAX_ATTACHMENT_IMAGE_BYTES)
              throw new Error("图片不可用")
            return source.read(entry)
          })
        )
        return { alt: "", src: String(tokens.length) }
      })
    }
  )
  check()
  let ordinal = 0
  const html = converted.value.replace(/<\/?a\b[^>]*>/g, "").replace(/<img\b[^>]*>/g, (tag) => {
    const token = tokens[ordinal++]
    if (!tag.includes(' src="' + ordinal + '"')) mismatch = true
    if (typeof token === "object")
      return "<span>" + token.text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;").replaceAll("\n", "<br>") + "</span>"
    return imageHtml(token, ordinal)
  })
  if (mismatch || tokens.length !== source.drawings.length || ordinal !== tokens.length)
    throw new Error("Office 预览内容的图片位置无法核实，请查看原件。")
  return html + (source.headerImage ? "<p>页眉或页脚图片未读取，请保存原文件查看</p>" : "")
}

async function presentationPreview(bytes: Buffer, drawings: Drawings, check: () => void) {
  const archive = openOfficeArchive(bytes)
  checkOfficeDirectory(bytes, archive.getEntries())
  const tags = new Map([
    ["p", "p"],
    ["tbl", "table"],
    ["tr", "tr"],
    ["tc", "td"]
  ])
  let html = "",
    ordinal = 0
  const append = (value: string) => {
    if (html.length <= OFFICE_PREVIEW_MAX_OUTPUT_BYTES)
      html += value.slice(0, OFFICE_PREVIEW_MAX_OUTPUT_BYTES + 1)
  }
  await visitPresentation(
    archive,
    {
      check,
      verifyDrawings: true,
      page(index) {
        if (index > MAX_DOCUMENT_PAGES) previewTooLarge()
        append("<h2>第 " + index + " 张幻灯片</h2>")
      },
      text: (value) =>
        append(value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")),
      breakLine: () => append("<br>"),
      open(name) {
        const tag = tags.get(name)
        if (tag) append("<" + tag + ">")
      },
      close(name) {
        const tag = tags.get(name)
        if (tag) append("</" + tag + ">")
      },
      chart: () => append("<p>图表仅预览可提取的文字，完整图形请查看原文件</p>"),
      async image(target, parts) {
        const token = await drawings.convert(target, (name) => parts.read(name))
        append(imageHtml(token, ++ordinal))
      }
    },
    (entry) => checkedOfficeData(entry, bytes)
  )
  if (!html) throw new Error("PPTX 没有可预览的幻灯片")
  return html
}

async function spreadsheetPreview(bytes: Buffer, drawings: Drawings, check: () => void) {
  const binary = bytes.toString("hex", 0, 8) === "d0cf11e0a1b11ae1"
  const source = binary ? undefined : await prepareOfficeDocument(bytes, { word: false, deferred: true, check })
  if (source) assertSpreadsheetShape(source.archive)
  const proof = checkWorkbook(source?.bytes ?? bytes, source?.archive, check)
  check()
  const XLSX = await import("xlsx")
  check()
  const workbook = XLSX.read(source?.bytes ?? bytes, {
    type: "buffer",
    sheetRows: OFFICE_PREVIEW_MAX_ROWS + 1,
    sheetStubs: true,
    cellStyles: true,
    cellFormula: !binary,
    cellText: true
  })
  const names = workbook.SheetNames
  if (
    (!binary && !proof) || names.length > OFFICE_PREVIEW_MAX_SHEETS ||
    (proof && names.length !== proof.length) ||
    new Set(names.map((name) => name.toLowerCase())).size !== names.length
  )
    invalidWorkbook()

  const sheets: Extract<WorkspaceOfficePreviewData, { kind: "spreadsheet" }>["sheets"] = []
  const notices = new Set<string>()
  const visibility = new Map<string, (r: number, c: number) => boolean>()
  // Reserve room for tab names, drawing metadata and the truncation notice.
  let remaining = OFFICE_PREVIEW_MAX_OUTPUT_BYTES - 8192
  const mergeBudget = { remaining: 1024 * 1024 }
  for (const [index, name] of names.entries()) {
    check()
    const expected = proof?.[index]
    const meta = workbook.Workbook?.Sheets?.[index]
    if (!meta || (expected && (!("id" in meta) || meta.id !== expected.id || meta.Hidden !== expected.hidden)))
      invalidWorkbook()
    if (meta.Hidden || expected?.rows.length || expected?.columns.length)
      notices.add("已排除隐藏区域。")
    if (meta.Hidden) continue
    const sheet = workbook.Sheets[name]
    if (
      !sheet ||
      !Object.hasOwn(workbook.Sheets, name) ||
      name.length > 31 ||
      (expected && (expected.merges.length !== (sheet["!merges"]?.length ?? 0) ||
      expected.merges.some((ref, i) => ref !== XLSX.utils.encode_range(sheet["!merges"]![i]))))
    )
      invalidWorkbook()
    const hiddenRows = new Set(expected?.rows)
    const hiddenCols = new Set(expected?.columns)
    const visible = (r: number, c: number) =>
      !hiddenRows.has(r) &&
      !hiddenCols.has(c) &&
      !sheet["!rows"]?.[r]?.hidden &&
      !sheet["!cols"]?.[c]?.hidden
    const skipped = filterMergedCells(
      sheet["!merges"] ?? [],
      mergeBudget,
      visible,
      (r, c) => {
        if (r < OFFICE_PREVIEW_MAX_ROWS && c < OFFICE_PREVIEW_MAX_COLUMNS)
          delete sheet[XLSX.utils.encode_cell({ r, c })]
      }
    )
    if (skipped) notices.add("已跳过跨越隐藏行列的合并单元格。")
    visibility.set(name, visible)
    const range = sheet["!ref"] ? XLSX.utils.decode_range(sheet["!ref"]) : null
    const full = sheet["!fullref"] ? XLSX.utils.decode_range(sheet["!fullref"]) : range
    if (range && range.e.c >= OFFICE_PREVIEW_MAX_COLUMNS) previewTooLarge()
    const rows: string[][] = []
    let truncated = Boolean(full && full.e.r >= OFFICE_PREVIEW_MAX_ROWS)
    if (range) {
      const end = Math.min(range.e.r, OFFICE_PREVIEW_MAX_ROWS - 1)
      for (let r = 0; r <= end; r++) {
        const cells: string[] = []
        for (let c = 0; c <= range.e.c; c++) {
          const key = XLSX.utils.encode_cell({ r, c })
          const cell: CellObject | undefined = visible(r, c) ? sheet[key] : undefined
          const value = !cell
            ? ""
            : expected?.uncached.has(key)
              ? (uncachedOfficeFormula({ ...cell, t: "z" }) ?? "")
              : (uncachedOfficeFormula(cell) ?? (cell.t === "z" ? "" : XLSX.utils.format_cell(cell)))
          if (
            Buffer.byteLength(value) > remaining ||
            (remaining -= Buffer.byteLength(JSON.stringify(value)) + 1) < 0
          ) {
            truncated = true
            break
          }
          cells.push(value)
        }
        if (cells.length) rows.push(cells)
        if (cells.length !== range.e.c + 1 || (remaining -= 2) < 0) {
          truncated = true
          break
        }
      }
    }
    sheets.push({ name, rows, truncated })
  }
  if (!sheets.length) throw new Error("XLSX 没有可预览的工作表")
  let ordinal = 0
  if (source && proof) for (const { name, parts } of sheetDrawingParts(source.archive, proof, true, check)) {
    const sheet = sheets.find((sheet) => sheet.name === name)
    const visible = visibility.get(name)
    if (!sheet || !visible) continue
    const positioned: WorkspaceSheetDrawing[] = []
    const position = (n: number) => (Number.isSafeInteger(n) ? n : Number.MAX_SAFE_INTEGER)
    parts.sort((a, b) => position(a.row) - position(b.row) || position(a.col) - position(b.col))
    for (const { row, col, part, reason, excluded } of parts) {
      check()
      if (excluded) {
        notices.add("已跳过隐藏或无法确认位置的图片。")
        continue
      }
      if (!visible(row, col)) continue
      if (ordinal >= OFFICE_PREVIEW_MAX_IMAGES) {
        notices.add("部分配图超过预览上限。")
        break
      }
      if (reason) {
        notices.add(reason + "。")
        continue
      }
      const anchor = {
        row: Math.min(position(row), sheet.rows.length),
        column: Number.isSafeInteger(col) ? col : 0
      }
      const target = part && /^xl\/media\/[^/]+$/.test(part) ? part : undefined
      const token = await drawings.convert(target, source.readMedia!)
      positioned.push({
        ...anchor,
        ordinal: ++ordinal,
        ...(typeof token === "number" ? { image: token } : { reason: token })
      })
    }
    if (positioned.length) sheet.drawings = positioned
  }
  if (source?.archive.getEntries().some((entry) => entry.entryName.startsWith("xl/richData/")))
    notices.add("单元格内的富数据图片未读取。")
  return {
    kind: "spreadsheet" as const,
    sheets,
    truncated: sheets.some((sheet) => sheet.truncated),
    ...(notices.size ? { notice: [...notices].join("") } : {})
  }
}

/** Clip generated markup at a token boundary. Close the fragment before adding
 * the notice, so a long table or paragraph cannot swallow it. */
async function boundedHtml(html: string, drawings: Drawings) {
  let size = 0,
    nodes = 0,
    end = 0
  const budget = OFFICE_PREVIEW_MAX_OUTPUT_BYTES - 1024
  for (const [token] of html.matchAll(/<[^>]*>|[^<]+/g)) {
    if (!token.startsWith("</") && ++nodes > OFFICE_PREVIEW_MAX_NODES - 16) break
    const cost = Buffer.byteLength(JSON.stringify(token)) - 2
    if (size + cost > budget) {
      if (!token.startsWith("<")) {
        for (const ch of token) {
          size += Buffer.byteLength(JSON.stringify(ch)) - 2
          if (size > budget) break
          end += ch.length
        }
      }
      break
    }
    size += cost
    end += token.length
  }
  if (end === html.length) return html
  const { parseFragment, serialize } = await import("parse5")
  const prefix = serialize(parseFragment(html.slice(0, end)))
  drawings.images.length = Math.min(
    drawings.images.length,
    prefix.match(/ data-office-image="/g)?.length ?? 0
  )
  return prefix + "<p>仅显示部分内容，请保存原文件查看全文。</p>"
}

/** Receives only already-authorized original bytes. No model output, context budget or image selection. */
export async function parseOfficeFilePreview(
  bytes: Buffer,
  fileName: string,
  check: () => void
): Promise<WorkspaceOfficePreviewData> {
  check()
  if (!/\.(rtf|doc[xm]?|xls[xmb]?|ppt|pp[ts][xm])$/i.test(fileName)) throw new Error("Office 预览不支持此格式")
  if (bytes.length > MAX_ATTACHMENT_DOCUMENT_BYTES) previewTooLarge()
  const drawings = officeDrawings(check)
  let result: WorkspaceOfficePreviewData
  try {
    if (/\.xlsb$/i.test(fileName)) {
      const { visitBinaryWorkbook } = await import("../binary-workbook")
      const rows: string[][] = []
      let truncated = false
      visitBinaryWorkbook(bytes, row => {
        if (rows.length < OFFICE_PREVIEW_MAX_ROWS) rows.push(row)
        else truncated = true
      }, check)
      result = { kind: "spreadsheet", truncated, sheets: [{ name: fileName, truncated, rows }] }
    } else if (/\.(rtf|doc|ppt)$/i.test(fileName)) {
      const doc = !/\.ppt$/i.test(fileName)
      const text = /\.rtf$/i.test(fileName)
        ? (await import("../rtf-text")).parseRtfText(bytes, check)
        : (await import("../legacy-office")).parseLegacyOffice(bytes, doc ? ".doc" : ".ppt", check)
      const escaped = text.slice(0, OFFICE_PREVIEW_MAX_OUTPUT_BYTES).replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\n", "<br>")
      const extra = text.length > OFFICE_PREVIEW_MAX_OUTPUT_BYTES ? "<p>仅显示部分内容</p>" : ""
      result = { kind: doc ? "docx" : "pptx", html: await boundedHtml("<p>" + escaped + "</p>" + extra, drawings) }
    } else if (/\.xls[xm]?$/i.test(fileName)) {
      result = await spreadsheetPreview(bytes, drawings, check)
    } else {
      const kind = /\.doc[xm]$/i.test(fileName) ? "docx" : "pptx"
      const html =
        kind === "docx"
          ? await wordPreview(bytes, drawings, check)
          : await presentationPreview(bytes, drawings, check)
      result = { kind, html: await boundedHtml(html, drawings) }
    }
  } catch (error) {
    check()
    if (
      error instanceof Error &&
      /^(cancelled$|Office |工作表|文档内容过多|无法解析 Word|无法核实|XLSX |PPTX |幻灯片包含)/.test(
        error.message
      )
    )
      throw error
    throw new Error("Office 文档无法解析，请检查文件格式和内容是否完整。")
  }
  check()
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > OFFICE_PREVIEW_MAX_OUTPUT_BYTES)
    previewTooLarge()
  if (drawings.images.length) result.images = drawings.images
  return result
}
