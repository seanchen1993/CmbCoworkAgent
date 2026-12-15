import type { Change } from "diff"
import type { savedPatchReviewRows } from "@/lib/diff-utils"
import type { HighlightSection } from "../tabs/code-highlight-worker"
import { getCodePreviewLanguage } from "../tabs/CodeViewer"
import { requestCodeHighlight } from "../tabs/code-highlight-client"

type Rows = ReturnType<typeof savedPatchReviewRows>

// Highlight each hunk independently on each side so deleted syntax cannot affect new code.
function sourceBlocks(rows: Rows): number[][] {
  const blocks: number[][] = []
  let before: number[] = [], after: number[] = []
  function flush() {
    if (before.some(i => rows[i].kind === "del")) blocks.push(before)
    if (after.length) blocks.push(after)
    before = []
    after = []
  }
  rows.forEach((row, i) => {
    if (row.kind === "note") {
      if (row.text === "⋯") flush()
      return
    }
    if (row.kind !== "add") before.push(i)
    if (row.kind !== "del") after.push(i)
  })
  flush()
  return blocks
}

export async function highlightPatch(
  rows: Rows, path: string,
  lineWords: ((rows: Rows, index: number, normalizeEol: boolean) => Change[] | undefined) | undefined,
  signal: AbortSignal
): Promise<string[] | undefined> {
  const language = /\.java$/i.test(path) ? "java" : getCodePreviewLanguage(path)
  if (!language || signal.aborted) return
  const text = rows.map(row => row.text.replace(/\r$/, ""))
  // Keep literal carriage returns in plain text. HTML parsing would change them to LF.
  if (text.some(line => line.includes("\r"))) return
  const blocks = sourceBlocks(rows)
  if (!blocks.length) return
  const sections: HighlightSection[] = blocks.map(indexes => {
    const decorations: NonNullable<HighlightSection["decorations"]> = []
    if (lineWords) indexes.forEach((i, line) => {
      let character = 0
      for (const part of lineWords(rows, i, true) ?? []) {
        if (rows[i].kind === "add" ? part.removed : part.added) continue
        const next = character + part.value.length
        if (part.added || part.removed) decorations.push({
          start: { line, character }, end: { line, character: next }, alwaysWrap: true,
          properties: { class: [
            part.added ? "bg-status-nominal/30" : "bg-status-critical/30",
            "text-foreground!", "[&_*]:text-foreground!"
          ] }
        })
        character = next
      }
    })
    return { code: indexes.map(i => text[i]).join("\n"), decorations }
  })
  const grammar = language === "java" ? (await import("shiki/langs/java.mjs")).default : undefined
  if (signal.aborted) return
  const request = requestCodeHighlight(sections, language, grammar)
  signal.addEventListener("abort", request.cancel, { once: true })
  try {
    const html = await request.promise
    if (signal.aborted) return
    const code = new DOMParser().parseFromString(html, "text/html").querySelectorAll("pre > code")
    if (code.length !== blocks.length) return
    const lines: string[] = []
    for (let block = 0; block < code.length; block++) {
      const tokens = code[block].querySelectorAll(":scope > .line")
      if (tokens.length !== blocks[block].length) return
      for (let i = 0; i < tokens.length; i++) {
        const index = blocks[block][i]
        if (tokens[i].textContent !== text[index]) return
        lines[index] = tokens[i].innerHTML
      }
    }
    return lines
  } finally {
    signal.removeEventListener("abort", request.cancel)
  }
}
