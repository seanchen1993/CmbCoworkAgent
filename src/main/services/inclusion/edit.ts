import { diffChars, diffLines } from "diff"
import { extname } from "node:path"
import { decodeCodeBuffer } from "../adoption-lines"
import type { CacheMarker, EditImages, Fragment, Position } from "./protocol"

const languages: Record<string, string> = {
  ts: "typescript",
  tsx: "typescriptreact",
  js: "javascript",
  jsx: "javascriptreact",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  rs: "rust",
  kt: "kotlin",
  rb: "ruby",
  cc: "cpp",
  h: "c",
  hpp: "cpp",
  cs: "csharp",
  m: "objective-c",
  mm: "objective-cpp",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  tf: "terraform",
  proto: "protobuf"
}
export function languageFor(filePath: string): string {
  const ext = extname(filePath).slice(1).toLowerCase()
  return languages[ext] ?? ext
}

function decode(value: EditImages["before"]): string {
  return typeof value === "string"
    ? value
    : decodeCodeBuffer(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
}

// DevAgent numbers lines from one. Columns are UTF-16 offsets; end is exclusive.
function advance(start: Position, text: string): Position {
  let line = start.line
  let last = -1
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
    line++
    last = i
  }
  return { line, character: last === -1 ? start.character + text.length : text.length - last - 1 }
}

const FRAGMENT_CHARS = 16 * 1024

function additions(value: string, start: Position): Fragment[] {
  const fragments: Fragment[] = []
  for (let offset = 0; offset < value.length; ) {
    let endOffset = Math.min(offset + FRAGMENT_CHARS, value.length)
    if (endOffset < value.length) {
      const newline = value.slice(offset, endOffset).lastIndexOf("\n")
      if (newline >= 0) endOffset = offset + newline + 1
      else if (splitsPair(value, endOffset)) endOffset--
    }
    const snippet = value.slice(offset, endOffset)
    const end = advance(start, snippet)
    fragments.push({ snippet, changed_text: snippet, code_range: { start, end } })
    start = end
    offset = endOffset
  }
  return fragments
}

function splitsPair(text: string, offset: number): boolean {
  const next = text.charCodeAt(offset)
  return (next >= 0xdc00 && next <= 0xdfff) || (text[offset - 1] === "\r" && text[offset] === "\n")
}

function replacement(old: string, snippet: string, line: number, deadline: number): Fragment[] {
  // Most edits change a short span inside a much longer line. Trim shared edges
  // before tokenizing characters; never separate a UTF-16 surrogate pair or CRLF.
  let left = 0
  let right = 0
  const min = Math.min(old.length, snippet.length)
  while (left < min && old.charCodeAt(left) === snippet.charCodeAt(left)) left++
  if (left && (splitsPair(old, left) || splitsPair(snippet, left))) left--
  while (
    right < min - left &&
    old.charCodeAt(old.length - right - 1) === snippet.charCodeAt(snippet.length - right - 1)
  )
    right++
  if (right && (splitsPair(old, old.length - right) || splitsPair(snippet, snippet.length - right)))
    right--
  const from = old.slice(left, old.length - right)
  const to = snippet.slice(left, snippet.length - right)
  if (!to) return []
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new Error("edit diff budget")
  const chars = !from
    ? [{ added: true, removed: false, value: to }]
    : diffChars(from, to, { timeout: remaining, maxEditLength: 4096 })
  if (!chars) throw new Error("character diff budget")
  let cursor = advance({ line, character: 0 }, snippet.slice(0, left))
  let start: Position | undefined
  let end = cursor
  const inserted: string[] = []
  const fragments: Fragment[] = []
  for (const span of chars) {
    if (span.removed) continue
    const next = advance(cursor, span.value)
    if (span.added) {
      if (snippet.length > FRAGMENT_CHARS) {
        fragments.push(...additions(span.value, cursor))
        cursor = next
        continue
      }
      start ??= cursor
      end = next
      inserted.push(span.value)
    }
    cursor = next
  }
  if (start) return [{ snippet, changed_text: inserted.join(""), code_range: { start, end } }]
  return fragments
}

export function describeEdit(edit: EditImages): { fragments: Fragment[]; marker?: CacheMarker } {
  const before = decode(edit.before)
  const after = decode(edit.after)
  if (before === after) return { fragments: [] }
  if (!before) return { fragments: additions(after, { line: 1, character: 0 }) }

  const deadline = Date.now() + 250
  const parts = diffLines(before, after, { timeout: 180, maxEditLength: 4096 })
  if (!parts) throw new Error("line diff budget")
  const fragments: Fragment[] = []
  const marker: CacheMarker = { change: [], delete: [] }
  let oldLine = 1
  let newLine = 1
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (!part.added && !part.removed) {
      oldLine += part.count
      newLine += part.count
      continue
    }
    const removed = part.removed ? part : undefined
    const added = part.added ? part : parts[i + 1]?.added ? parts[++i] : undefined
    if (!added) {
      marker.delete.push({
        start: { line: oldLine, character: 0 },
        end: { line: oldLine + part.count, character: 0 }
      })
    } else {
      if (!removed) {
        fragments.push(...additions(added.value, { line: newLine, character: 0 }))
      } else if (added.count === removed.count && added.count > 1) {
        // Adjacent replaceAll matches are one Git hunk but have distinct edit coordinates.
        const oldLines = removed.value.match(/[^\n]*\n|[^\n]+$/g)!
        const newLines = added.value.match(/[^\n]*\n|[^\n]+$/g)!
        for (let n = 0; n < newLines.length; n++) {
          fragments.push(...replacement(oldLines[n], newLines[n], newLine + n, deadline))
        }
      } else {
        fragments.push(...replacement(removed.value, added.value, newLine, deadline))
      }
      if (edit.replacement === undefined)
        marker.change.push(added.value.replace(/\r?\n$/, "") + "\n")
    }
    oldLine += removed?.count ?? 0
    newLine += added?.count ?? 0
  }
  // The published edit_file cache format uses finalNewString + LF, except for
  // a single pure line deletion. For a shell edit each observed hunk is a selection.
  if (
    edit.replacement !== undefined &&
    !(marker.delete.length === 1 && parts.every((p) => !p.added))
  ) {
    marker.change = [edit.replacement + "\n"]
    marker.delete = []
  }
  return { fragments, marker }
}
