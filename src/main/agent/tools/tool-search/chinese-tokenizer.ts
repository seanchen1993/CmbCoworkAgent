import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { setImmediate as yieldToMain } from "node:timers/promises"

interface Word {
  p: number
  f: number
}

interface Segment {
  DICT: { TABLE: Record<string, Word>; TABLE2: Record<number, Record<string, Word>> }
  useDefault(): void
  loadDict(name: string, type?: string, lowerCase?: boolean): this
  _resolveDictFilename(name: string): string
  doSegment(text: string, options: { simple: true; stripPunctuation: true }): string[]
}

const require = createRequire(import.meta.url)

interface SearchDictionary {
  segmenter: Segment
  groups: Map<number, string>
}

async function loadSegmenter(): Promise<SearchDictionary> {
  const Segment = require("segment") as new () => Segment
  const dictionaries: string[] = []
  // useDefault owns module selection, dictionary precedence, and the small auxiliary tables.
  // Only its word-table reader changes: the upstream loader splits and indexes the entire
  // dictionary synchronously, blocking the Electron main loop on the first Chinese search.
  class SearchSegment extends Segment {
    override loadDict(name: string, type?: string, lowerCase?: boolean): this {
      if (type || lowerCase) return super.loadDict(name, type, lowerCase)
      dictionaries.push(this._resolveDictFilename(name))
      return this
    }
  }

  const instance = new SearchSegment()
  instance.useDefault()
  const linesByInitial = new Map<number, string[]>()
  const groupLine = (line: string) => {
    const first = line.trimStart().charCodeAt(0)
    if (!(first >= 0x4e00 && first <= 0x9fff)) return
    const group = linesByInitial.get(first)
    if (group) group.push(line)
    else linesByInitial.set(first, [line])
  }

  for (const path of dictionaries) {
    // Electron can read an ASAR entry directly with readFile; opening a stream may
    // extract the entry to a temporary file. Partition the CPU work after the read.
    const text = await readFile(path, "utf8")
    let start = 0
    while (start < text.length) {
      const newline = text.indexOf("\n", start + 32 * 1024)
      const end = newline < 0 ? text.length : newline
      const lines = text.slice(start, end).split("\n")
      for (const line of lines) groupLine(line)
      start = end + 1
      await yieldToMain()
    }
  }
  const groups = new Map<number, string>()
  let deadline = performance.now() + 4
  for (const [first, lines] of linesByInitial) {
    // Joining with a trailing newline also copies single-line groups. A slice of a
    // dictionary file would otherwise retain the entire file until its last group is used.
    lines.push("")
    groups.set(first, lines.join("\n"))
    linesByInitial.delete(first)
    if (performance.now() >= deadline) {
      await yieldToMain()
      deadline = performance.now() + 4
    }
  }
  instance.DICT.TABLE = {}
  instance.DICT.TABLE2 = {}
  return { segmenter: instance, groups }
}

async function prepareGroups(
  { groups, segmenter }: SearchDictionary,
  texts: string[]
): Promise<void> {
  // Every word considered by segment's tokenizer and optimizer is a substring of the
  // original Chinese run, so only word lists beginning with a character in it can match.
  const { TABLE, TABLE2 } = segmenter.DICT
  let deadline = performance.now() + 4
  for (const text of texts) {
    for (let i = 0; i < text.length; i++) {
      const first = text.charCodeAt(i)
      if (first < 0x4e00 || first > 0x9fff) continue
      const group = groups.get(first)
      if (!group) continue
      // The segmenter only reads these attributes. Many words share a POS/frequency
      // pair. Reuse entries within this group without retaining a second dictionary.
      const attributes = new Map<string, Word>()
      for (const line of group.split("\n")) {
        const fields = line.split("|")
        if (fields.length < 3) continue
        const word = fields[0].trim()
        const key = line.slice(line.indexOf("|") + 1)
        let entry = attributes.get(key)
        if (!entry) {
          entry = { p: Number(fields[1]), f: Number(fields[2]) }
          attributes.set(key, entry)
        }
        TABLE[word] = entry
        const bucket = (TABLE2[word.length] ??= {})
        bucket[word] = entry
      }
      groups.delete(first)
      if (performance.now() >= deadline) {
        await yieldToMain()
        deadline = performance.now() + 4
      }
    }
  }
}

let ready: SearchDictionary | undefined
let loading: Promise<SearchDictionary> | undefined

export function prepareChineseTokenizer(...texts: string[]): Promise<void> | undefined {
  if (!texts.some((text) => /[\u4e00-\u9fff]/.test(text))) return
  if (ready) return prepareGroups(ready, texts)
  // Concurrent searches share one initialization. A transient read error can be retried.
  loading ??= loadSegmenter()
    .then((instance) => {
      ready = instance
      return instance
    })
    .finally(() => {
      loading = undefined
    })
  return loading.then((dictionary) => prepareGroups(dictionary, texts))
}

export function tokenizeChinese(text: string): string[] {
  if (!ready) throw new Error("Chinese search dictionary has not been prepared")
  return ready.segmenter.doSegment(text, { simple: true, stripPunctuation: true })
}
