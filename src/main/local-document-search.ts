import { indexDesktopDocuments } from "./desktop-reader/indexer"
import type { ProjectionSource } from "./deferred-projection"

/** The caller has already verified the automatic, whole-text grant. Never load
 * pixels or expose an index, filename path, or file handle to the recipient. */
export async function localDocumentSearch(
  filename: string,
  source: ProjectionSource,
  question: string,
  budget: number
) {
  const limit = Math.min(budget, 12_000)
  if (!question.trim() || limit < 512) return
  const {
    documents: [doc]
  } = await indexDesktopDocuments([{ name: filename, bytes: source.bytes }], source.signal, {
    check: source.check,
    // No-tool delivery must match the direct parser, including for previously
    // authorized Bot drafts. Only a versioned tool grant can add EMF text.
    legacyWord: true,
    usage: new Int32Array(new SharedArrayBuffer(8)),
    load: async () => {
      throw new Error("本地检索只读取正文")
    }
  })
  source.check()
  const hits = new Set<number>()
  const add = (i: number) => {
    if (i >= 0 && i < doc.passages.length) hits.add(i)
  }
  if (/开头|首段|首行|首页|第一[行段页]|\bfirst\b/i.test(question)) add(0)
  if (doc.textComplete && /结尾|末尾|末[页段行]|最后|\blast\b/i.test(question))
    add(doc.passages.length - 1)
  const overview = /能.{0,4}(?:读|看)|几张表|工作表数|sheet count/i.test(question)
  if (overview) {
    add(0)
    add(1)
    add(2)
  }
  const ordinal = /第\s*(\d{1,7})\s*(页|张|行|段)/g
  const words =
    question.replace(ordinal, " ").toLowerCase().match(/[a-z0-9_][a-z0-9_.-]{1,63}|[\p{Script=Han}]{2,32}/gu) ?? []
  const terms = [
    ...new Set(
      words.flatMap((word) => {
        const key = word
          .replace(/^(?:请问|请|帮我|查找|查询|搜索|检索|关于|文中|文件中|的)+/u, "")
          .replace(/(?:是多少|是什么|有哪些|的内容|的值|在哪|吗)$/u, "")
        return key.length >= 2 ? [word, key] : [word]
      })
    )
  ].slice(0, 20)
  const labels = new Set<string>()
  const rows = new Set<number>()
  for (const [, digits, unit] of [...question.matchAll(ordinal)].slice(0, 8)) {
    const number = Number(digits)
    if (unit === "行" && doc.visibleSheetCount) {
      rows.add(number)
      continue
    }
    labels.add("第 " + number + " " + unit)
    if (unit === "页") labels.add("第 " + number + " 张幻灯片")
  }
  const matches = terms.map(() => [] as number[])
  let prior = ""
  for (const [i, piece] of doc.passages.entries()) {
    if (i % 256 === 0) {
      if (i) await new Promise<void>((resolve) => setImmediate(resolve))
      source.signal.throwIfAborted()
      source.check()
    }
    const value = (await piece.read()).toLowerCase()
    const location = piece.location
    if (hits.size < 10) {
      if (labels.size && [...labels].some((label) => location.startsWith(label))) add(i)
      if (rows.size) {
        // Use the actual worksheet address, never the compact passage index.
        const address = /\.xlsb$/i.test(filename)
          ? / R(\d+)C\d+(?:，字符 \d+–\d+)?$/.exec(location)
          : / [A-Z]+(\d+):[A-Z]+\1(?:，字符 \d+–\d+)?$/.exec(location)
        if (address && rows.has(Number(address[1]))) add(i)
      }
    }
    // Preserve matches crossing a 440-unit split inside a single record.
    const before =
      i &&
      /，字符 /.test(location) &&
      location.split("，字符 ")[0] === doc.passages[i - 1].location.split("，字符 ")[0]
        ? prior
        : ""
    const joined = before + value
    for (const [j, term] of terms.entries()) {
      if (matches[j].length >= 8) continue
      const offset = joined.indexOf(term, Math.max(0, before.length - term.length + 1))
      if (offset >= 0) {
        if (offset < before.length) matches[j].push(i - 1)
        matches[j].push(i)
      }
    }
    prior = value.slice(-64)
  }
  // Give each query term a chance before adding secondary matches and context.
  for (let n = 0; n < 8; n++) for (const list of matches) if (n < list.length) add(list[n])
  if (!hits.size) return
  for (const i of [...hits]) {
    add(i - 1)
    add(i + 1)
  }
  const label =
    "仅提供本地检索命中的正文片段及相邻内容，未提供全文或图片。" +
    (doc.visibleSheetCount ? "可见工作表共 " + doc.visibleSheetCount + " 张。" : "")
  let room = limit - label.length
  const selected = new Map<number, string>()
  for (const i of hits) {
    const piece = doc.passages[i]
    const text = "\n【" + piece.location + "】\n" + (await piece.read())
    if (text.length > room) continue
    selected.set(i, text)
    room -= text.length
  }
  source.check()
  if (!selected.size) return
  return (
    label +
    [...selected]
      .sort(([a], [b]) => a - b)
      .map(([, value]) => value)
      .join("")
  )
}
