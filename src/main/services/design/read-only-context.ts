import { createHash } from "node:crypto"
import { indexDesignDocument } from "./document-index"

export interface ReadOnlyHtmlEvidence {
  text: string
  truncated: boolean
  bytes: number
}

const MAX_EVIDENCE = 32 * 1024

function bounded(value: string, max: number): string {
  if (Buffer.byteLength(value, "utf8") <= max) return value
  const suffix = "\n…[截断]"
  let low = 0
  let high = value.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(value.slice(0, middle) + suffix, "utf8") <= max) low = middle
    else high = middle - 1
  }
  return value.slice(0, low) + suffix
}

export function buildReadOnlyHtmlEvidence(
  html: string,
  query?: string,
  maxBytes = MAX_EVIDENCE
): ReadOnlyHtmlEvidence {
  const source = typeof html === "string" ? html : ""
  if (!source) return { text: "当前没有 HTML 产物。", truncated: false, bytes: 0 }
  const sections = [...source.matchAll(/<([a-z][\w-]*)\b[^>]*(?:id|data-design-section)=["']([^"']+)["'][^>]*>/gi)]
    .slice(0, 120)
    .map((match) => `${match[1]}#${match[2]}`)
  const dom = [...source.matchAll(/<(button|input|textarea|select|h[1-6]|img|a)\b[^>]*>/gi)]
    .slice(0, 120)
    .map((match) => match[0].replace(/\s+/g, " ").slice(0, 240))
  const styles = [...source.matchAll(/([^{}]+)\{[^{}]*\}/g)]
    .slice(0, 100)
    .map((match) => match[1].replace(/\s+/g, " ").trim().slice(0, 160))
  const indexed = (() => {
    try {
      const result = indexDesignDocument(source)
      return JSON.stringify(result).slice(0, 500)
    } catch {
      return "索引不可用"
    }
  })()
  const needle = query?.trim().toLowerCase()
  const excerpts: string[] = []
  if (needle) {
    let offset = source.toLowerCase().indexOf(needle)
    while (offset >= 0 && excerpts.length < 6) {
      excerpts.push(source.slice(Math.max(0, offset - 500), offset + needle.length + 900))
      offset = source.toLowerCase().indexOf(needle, offset + needle.length)
    }
  }
  const head = source.slice(0, 4_000)
  const tail = source.slice(-4_000)
  const body = [
    `[HTML摘要] 字符数=${source.length}; sha256=${createHash("sha256").update(source).digest("hex").slice(0, 16)}`,
    `[区块索引] ${sections.join(", ") || "无"}`,
    `[DOM索引] ${dom.join(" | ") || "无"}`,
    `[CSS选择器索引] ${styles.join(" | ") || "无"}`,
    excerpts.length ? `[定向片段]\n${excerpts.join("\n---\n")}` : "",
    `[结构化文档索引] ${indexed}`,
    `[页面开头]\n${head}`,
    `[页面结尾]\n${tail}`,
    ""
  ].filter(Boolean).join("\n\n")
  const text = bounded(body, maxBytes)
  return { text, truncated: text.length < body.length, bytes: Buffer.byteLength(text, "utf8") }
}
