import { createHash } from "node:crypto"
import type { CanvasContextDocument, CanvasImageRef } from "../../../../shared/design-canvas"
import { CANVAS_REFERENCE_MANIFEST_MARKER } from "../context-meter"

const PAGE_BYTES = 1200

/** UTF-8 bounds also reserve room for JSON escaping and metadata. */
export function canvasTextPrefix(text: string, bytes: number): string {
  let used = 0
  let end = 0
  for (const char of text) {
    used += Buffer.byteLength(char)
    if (used > bytes) break
    end += char.length
  }
  return text.slice(0, end)
}

export function makeCanvasDocument(
  kind: CanvasContextDocument["kind"],
  filename: string,
  text: string,
  truncated?: boolean
): CanvasContextDocument {
  const hash = createHash("sha256")
    .update(JSON.stringify([kind, filename, text]))
    .digest("hex")
  return { documentId: hash.slice(0, 24), kind, filename, text, truncated }
}

function indexDocument(text: string) {
  const headings = [...text.matchAll(/^ {0,3}#{1,6}\s+([^\r\n]+)/gm)]
  const starts = [{ start: 0, title: "开头" }]
  for (const heading of headings) {
    const entry = { start: heading.index, title: canvasTextPrefix(heading[1].trim(), 100) }
    if (heading.index === 0) starts[0] = entry
    else starts.push(entry)
  }
  if (!headings.length) {
    for (let start = 0; start < text.length; ) {
      const end = start + canvasTextPrefix(text.slice(start, start + 2100), 2100).length
      if (end >= text.length) break
      const paragraph = text.lastIndexOf("\n\n", end - 2)
      start = paragraph > start + (end - start) / 2 ? paragraph + 2 : end
      starts.push({ start, title: "正文 " + (starts.length + 1) })
    }
  }
  return starts.map((entry, index) => ({
    ...entry,
    section: index + 1,
    end: starts[index + 1]?.start ?? text.length
  }))
}

export function createCanvasDocumentStore(documents: readonly CanvasContextDocument[]) {
  const entries = new Map(
    documents.map((document) => [
      document.documentId,
      { ...document, sections: indexDocument(document.text) }
    ])
  )
  return {
    read(documentId: string, section?: number, cursor?: number) {
      const document = entries.get(documentId)
      if (!document) return { status: "not_found" as const }
      const range =
        section === undefined
          ? { start: 0, end: document.text.length }
          : document.sections[section - 1]
      const start = cursor ?? range?.start
      if (
        !range ||
        start === undefined ||
        start < range.start ||
        start > range.end ||
        (start < range.end && /[\uDC00-\uDFFF]/.test(document.text[start]))
      )
        return { status: "invalid_range" as const }
      let escapedBytes = 0
      let end = start
      for (const char of document.text.slice(start, Math.min(range.end, start + PAGE_BYTES + 1))) {
        escapedBytes += Buffer.byteLength(JSON.stringify(char)) - 2
        if (escapedBytes > PAGE_BYTES) break
        end += char.length
      }
      const text = document.text.slice(start, end)
      return {
        status: "ok" as const,
        documentId,
        text,
        start,
        end,
        section,
        sectionCount: document.sections.length,
        nextSection: section && section < document.sections.length ? section + 1 : null,
        sourceTruncated: document.truncated === true,
        truncated: end < range.end,
        nextCursor: end < range.end ? end : null,
        unreadRange: end < document.text.length ? [end, document.text.length] : null
      }
    },
    manifest(kind: "design-system" | "requirements") {
      const selected = [...entries.values()].filter(
        (doc) => (doc.kind === "design-system") === (kind === "design-system")
      )
      return selected.map(({ text, sections, ...doc }) => {
        const design = doc.kind === "design-system"
        const lines: string[] = []
        let tokenBytes = 0
        if (design) {
          for (const line of text.split("\n")) {
            if (
              !/#(?:[0-9a-f]{3,8})\b|\b(?:rgb|hsl|oklch)\(|\b(?:font|spacing|radius|color|typography)\b|颜色|间距|字号|字重/i.test(
                line
              )
            )
              continue
            const excerpt = canvasTextPrefix(line.trim(), 120)
            tokenBytes += Buffer.byteLength(excerpt) + 1
            if (tokenBytes > 900) break
            lines.push(excerpt)
          }
        }
        return {
          ...doc,
          filename: canvasTextPrefix(doc.filename, 96),
          chars: text.length,
          sectionCount: sections.length,
          headings: [
            ...sections.slice(0, 6),
            ...(sections.length > 6 ? sections.slice(-2).filter((s) => s.section > 6) : [])
          ].map(({ section, title, start }) => ({ section, title, start })),
          head: canvasTextPrefix(text, design ? 300 : 360),
          tail:
            text.length > 400
              ? Array.from(canvasTextPrefix(Array.from(text.slice(-260)).reverse().join(""), 240))
                  .reverse()
                  .join("")
              : undefined,
          tokens: lines.length ? lines : undefined
        }
      })
    }
  }
}

export function buildCanvasUserPrompt(
  prompt: string,
  documents: readonly CanvasContextDocument[],
  images: readonly CanvasImageRef[] = []
) {
  const manifest = createCanvasDocumentStore(documents).manifest("requirements")
  const parts = [
    documents.some((doc) => doc.kind === "instruction")
      ? canvasTextPrefix(prompt, 600) + "\n长指令已索引，请先读完整指令。"
      : prompt
  ]
  if (manifest.length) parts.push(CANVAS_REFERENCE_MANIFEST_MARKER + JSON.stringify(manifest))
  if (images.length)
    parts.push(
      "\n\n[Canvas image assets]\n" +
        JSON.stringify(
          images.map(({ assetId, filename, width, height, role, note }) => ({
            assetId,
            filename: canvasTextPrefix(filename, 72),
            width,
            height,
            role,
            note: note && canvasTextPrefix(note, 100)
          }))
        )
    )
  return parts.join("")
}
