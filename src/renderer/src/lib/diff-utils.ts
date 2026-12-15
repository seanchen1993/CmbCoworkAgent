import { diffLines, parsePatch, type StructuredPatch } from "diff"

export type DiffRowType = "file" | "hunk" | "add" | "del" | "context"

const VIRTUAL_LINE_DIFF_TIMEOUT_MS = 250

export interface DiffRow {
  type: DiffRowType
  text: string
}

function splitDiffChangeLines(value: string): string[] {
  if (!value) return []
  return value.replace(/\n$/, "").split("\n")
}

/** Estimate an in-flight edit from its requested replacement. */
export function countRequestedEditLines(before: unknown, after: unknown) {
  if (typeof before !== "string" || typeof after !== "string" || before === after ||
      before.length + after.length > 32 * 1024) return undefined
  const changes = diffLines(before, after, { ignoreNewlineAtEof: true, timeout: 5 })
  if (!changes) return undefined
  let added = 0
  let removed = 0
  for (const change of changes) {
    if (change.added) added += change.count
    if (change.removed) removed += change.count
  }
  return { added, removed }
}

/**
 * Build virtual-list rows from the two reconstructed sides of a diff.
 *
 * This deliberately uses the same line comparison algorithm as
 * react-diff-viewer-continued. Replaying raw unified-diff rows is not equivalent:
 * a coarse hunk can encode a few scattered edits as one large delete block followed
 * by one large add block, even though most lines on both sides are unchanged.
 */
export function buildLineDiffRows(
  oldContent: string,
  newContent: string,
  filePath?: string
): DiffRow[] {
  const rows: DiffRow[] = filePath ? [{ type: "file", text: filePath }] : []
  const changes = diffLines(oldContent, newContent, {
    newlineIsToken: false,
    timeout: VIRTUAL_LINE_DIFF_TIMEOUT_MS
  })

  // Protect the renderer from pathological inputs. Sparse edits finish well below
  // the limit; a timeout falls back to a valid full replacement representation.
  if (!changes) {
    for (const line of splitDiffChangeLines(oldContent)) rows.push({ type: "del", text: line })
    for (const line of splitDiffChangeLines(newContent)) rows.push({ type: "add", text: line })
    return rows
  }

  for (const change of changes) {
    const type: DiffRowType = change.added ? "add" : change.removed ? "del" : "context"
    for (const line of splitDiffChangeLines(change.value)) {
      rows.push({ type, text: line })
    }
  }

  return rows
}

/** Drop git metadata lines that add noise without informing the reviewer. */
const DIFF_METADATA_LINE =
  /^(index |--- |\+\+\+ |new file mode|deleted file mode|old mode|new mode|similarity index|dissimilarity index|rename (from|to)|copy (from|to)|GIT binary patch|Binary files)/

/**
 * Parse a unified diff into display rows. File-header lines collapse into a single
 * filename row, metadata is dropped, and +/- markers are stripped (the gutter shows them),
 * so the body can wrap freely instead of forcing a wide horizontal scroll.
 */
export function parseUnifiedDiffRows(diff: string): DiffRow[] {
  const rows: DiffRow[] = []
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git")) {
      const match = raw.match(/ b\/(.+)$/)
      rows.push({ type: "file", text: match ? match[1] : raw.replace(/^diff --git\s+/, "") })
      continue
    }
    if (DIFF_METADATA_LINE.test(raw)) continue
    if (raw.startsWith("@@")) {
      rows.push({ type: "hunk", text: raw })
      continue
    }
    if (raw.startsWith("+")) {
      rows.push({ type: "add", text: raw.slice(1) })
      continue
    }
    if (raw.startsWith("-")) {
      rows.push({ type: "del", text: raw.slice(1) })
      continue
    }
    rows.push({ type: "context", text: raw.startsWith(" ") ? raw.slice(1) : raw })
  }
  return rows
}

/** Line numbers come from the saved hunk, including gaps between distant edits. */
export function savedPatchReviewRows(patch: string | StructuredPatch["hunks"]) {
  const rows: { oldLine?: number; newLine?: number; text: string; kind: "add" | "del" | "context" | "note" }[] = []
  const files = typeof patch === "string" ? parsePatch(patch) : [{ hunks: patch }]
  for (const file of files) {
    for (const hunk of file.hunks) {
      let before = hunk.oldStart
      let after = hunk.newStart
      if (rows.length) rows.push({ kind: "note", text: "⋯" })
      for (const line of hunk.lines) {
        const text = line.slice(1)
        switch (line[0]) {
          case "+":
            rows.push({ kind: "add", newLine: after++, text })
            break
          case "-":
            rows.push({ kind: "del", oldLine: before++, text })
            break
          case " ":
            rows.push({ kind: "context", oldLine: before++, newLine: after++, text })
            break
          case "\\":
            rows.push({ kind: "note", text: "文件末尾无换行符" })
            break
        }
      }
    }
  }
  return rows
}

export const MAX_COMPACT_EDIT_PATCH_LENGTH = 512 * 1024

export interface SavedEditReplacementText {
  before: string
  after: string
  occurrences: number
}

export interface SavedEditReplacement extends SavedEditReplacementText {
  neighbors?: readonly (SavedEditReplacementText & { alreadyApplied: boolean })[]
}

export function matchSavedEditReplacement(
  rows: ReturnType<typeof savedPatchReviewRows>,
  { before, after, occurrences, neighbors }: SavedEditReplacement
): { added: number; removed: number; rows: typeof rows } | null {
  if (!before || before === after || occurrences < 1 || rows.length > 4096) return null

  let remaining = occurrences
  let added = 0
  let removed = 0
  let neighborBudget = MAX_COMPACT_EDIT_PATCH_LENGTH
  const matches: { start: number; end: number }[] = []
  const neighborContext = neighbors?.length ? new Map<number, (typeof rows)[number] | null>() : undefined
  for (let index = 0; index < rows.length;) {
    if (rows[index].kind === "context" || rows[index].kind === "note") {
      index++
      continue
    }
    const start = index
    const deleted: string[] = []
    const inserted: string[] = []
    while (index < rows.length) {
      const row = rows[index]
      if (row.kind === "del") deleted.push(row.text)
      else if (row.kind === "add") inserted.push(row.text)
      else if (!(row.kind === "note" && row.text === "文件末尾无换行符")) break
      index++
    }
    const oldText = deleted.join("\n")
    const newText = inserted.join("\n")
    const parts = oldText.split(before)
    const matchesInBlock = parts.length - 1
    if (matchesInBlock > 0 && oldText.length + matchesInBlock * (after.length - before.length) === newText.length &&
        parts.join(after) === newText) {
      remaining -= matchesInBlock
      if (remaining < 0) return null
      added += inserted.length
      removed += deleted.length
      matches.push({ start, end: index })
    } else if (deleted.length !== inserted.length) {
      // An unattributed insertion or deletion can shift this edit's line numbers.
      return null
    } else if (neighborContext && neighbors) {
      // Matching nearby edits is optional context and can rescan a large block for every candidate.
      neighborBudget -= (oldText.length + newText.length) * neighbors.length
      if (neighborBudget < 0) continue
      const matching = neighbors.filter(next => {
        if (oldText.length + next.occurrences * (next.after.length - next.before.length) !== newText.length) return false
        const parts = oldText.split(next.before)
        return parts.length === next.occurrences + 1 && parts.join(next.after) === newText
      })
      if (matching.length === 1) {
        for (let i = start; i < index; i++) {
          const row = rows[i]
          const selected = matching[0].alreadyApplied ? row.kind === "add" : row.kind === "del"
          const line = matching[0].alreadyApplied ? row.newLine : row.oldLine
          neighborContext.set(i, selected
            ? { kind: "context", text: row.text, oldLine: line, newLine: line }
            : null)
        }
      }
    }
  }
  if (remaining !== 0) return null

  const matchedRows: typeof rows = []
  let previousEnd = 0
  for (const match of matches) {
    let { start, end } = match
    // Preserve nearby unchanged lines while never displaying another edit's block.
    while (start > previousEnd && (rows[start - 1].kind === "context" || neighborContext?.has(start - 1))) start--
    while (end < rows.length && (rows[end].kind === "context" || neighborContext?.has(end))) end++
    if (matchedRows.length && start > previousEnd) matchedRows.push({ kind: "note", text: "⋯" })
    for (let i = start; i < end; i++) {
      const row = neighborContext?.has(i) ? neighborContext.get(i) : rows[i]
      if (row) matchedRows.push(row)
    }
    previousEnd = end
  }
  return { added, removed, rows: matchedRows }
}
