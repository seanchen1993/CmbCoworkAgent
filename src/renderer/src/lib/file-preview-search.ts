import { parseFragment, type DefaultTreeAdapterMap } from "parse5"
import type { LocalFilePreview } from "../../../shared/attachment-preview"

// Search the viewer's content. Do not mix in a clipped model transcript or
// interpret markup in the browser, even in a hidden element.
export function previewSearchText(preview: LocalFilePreview) {
  const { office } = preview
  if (!office) return preview.text ?? ""
  if (office.kind === "spreadsheet")
    return office.sheets.map(sheet => sheet.rows.map(row => row.join("\t")).join("\n")).join("\n")
  const chunks: string[] = []
  const visit = (node: DefaultTreeAdapterMap["childNode"]) => {
    if ("value" in node) chunks.push(node.value)
    if (!("tagName" in node) || ["script", "style", "template"].includes(node.tagName)) return
    node.childNodes.forEach(visit)
    if (/^(p|div|br|li|h[1-6]|tr|td|th)$/.test(node.tagName)) chunks.push("\n")
  }
  parseFragment(office.html).childNodes.forEach(visit)
  return chunks.join("").trim()
}

export function findPreviewText(text: string, query: string, start: number, end: number, backward: boolean) {
  if (!query) return
  let index = backward
    ? (start >= query.length ? text.lastIndexOf(query, start - query.length) : -1)
    : text.indexOf(query, end)
  if (index < 0) index = backward ? text.lastIndexOf(query) : text.indexOf(query)
  return index >= 0 ? { start: index, end: index + query.length } : undefined
}
