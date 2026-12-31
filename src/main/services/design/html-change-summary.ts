import { createHash } from "node:crypto"

export interface HtmlChangeSummary {
  beforeHash: string
  afterHash: string
  changedSections: string[]
  addedText: string[]
  removedText: string[]
  summary: string
}

const textNodes = (html: string) =>
  [...html.matchAll(/>([^<>]{2,200})</g)]
    .map((match) => match[1].replace(/\s+/g, " ").trim())
    .filter(Boolean)

export function summarizeHtmlChange(before: string, after: string, maxItems = 24): HtmlChangeSummary {
  const beforeSections = new Set(
    [...before.matchAll(/(?:id|data-design-section)=["']([^"']+)["']/gi)].map((m) => m[1])
  )
  const afterSections = new Set(
    [...after.matchAll(/(?:id|data-design-section)=["']([^"']+)["']/gi)].map((m) => m[1])
  )
  const changedSections = [...new Set([...afterSections, ...beforeSections])]
    .filter((id) => before.includes(id) !== after.includes(id) || before.split(id).length !== after.split(id).length)
    .slice(0, maxItems)
  const beforeText = new Set(textNodes(before))
  const afterText = new Set(textNodes(after))
  const addedText = [...afterText].filter((value) => !beforeText.has(value)).slice(0, maxItems)
  const removedText = [...beforeText].filter((value) => !afterText.has(value)).slice(0, maxItems)
  const summary = [
    changedSections.length ? `区块 ${changedSections.join("、")}` : "页面结构",
    addedText.length ? `新增文本 ${addedText.slice(0, 4).join("、")}` : "",
    removedText.length ? `移除文本 ${removedText.slice(0, 4).join("、")}` : ""
  ].filter(Boolean).join("；")
  return {
    beforeHash: createHash("sha256").update(before).digest("hex"),
    afterHash: createHash("sha256").update(after).digest("hex"),
    changedSections,
    addedText,
    removedText,
    summary: summary.slice(0, 1_000)
  }
}
