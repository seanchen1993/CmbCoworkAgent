import { randomBytes } from "node:crypto"
import type { AttachmentCitation } from "../../shared/attachment-qa"
import { continuesRecord } from "../attachment-reader/round"
import type { InlineDocuments } from "./inline"

// The key identifies a source, never a filesystem path or a grant. Retain only
// ranges and a small owner lookup; reopening must re-validate the original.
type Entry = {
  thread: string
  resolve: NonNullable<InlineDocuments["reopen"]>
  ranges: Map<number, Array<[number, number]>>
  starts: Map<string, number>
}
const entries = new Map<string, Entry>()
export function issueCitationSource(docs: InlineDocuments) {
  if (!docs.reopen || process.env.CMB_DESKTOP_ATTACHMENT_QA_DISABLED === "1") return
  const key = randomBytes(10).toString("hex")
  const ranges: Entry["ranges"] = new Map()
  const starts = new Map<string, number>()
  const entry = { thread: docs.threadId, resolve: docs.reopen, ranges, starts }
  const prefix = "#doc-" + key + "-"
  return {
    prefix,
    valid(href: string) {
      const match = /^#doc-([a-f0-9]{20})-([1-9]\d{0,2})-([1-9]\d{0,5})$/.exec(href)
      return match && match[1] === key &&
        ranges.get(Number(match[2]))?.some(([a, b]) => a <= Number(match[3]) && Number(match[3]) <= b)
    },
    include(position: number, first: number, last: number, match = false) {
      if (!Number.isSafeInteger(first) || first < 1 || first > last || !Number.isSafeInteger(last)) return
      if (match && first < last) {
        const id = position + "-" + last
        starts.set(id, Math.min(first, starts.get(id) ?? first))
      }
      entries.set(key, entry)
      if (entries.size > 512) entries.delete(entries.keys().next().value!)
      const items = ranges.get(position) ?? []
      if (!items.some(([a, b]) => first >= a && last <= b)) items.push([first, last])
      ranges.set(position, items)
    }
  }
}

export async function readCitation(
  thread: string, href: string, check: () => void
): Promise<AttachmentCitation> {
  const match = /^#doc-([a-f0-9]{20})-([1-9]\d{0,2})-([1-9]\d{0,5})$/.exec(href)
  const entry = match && entries.get(match[1])
  const position = Number(match?.[2])
  const number = Number(match?.[3])
  const denied = "原文位置已失效，请在原会话重新添加文档"
  if (!entry || entry.thread !== thread ||
      !entry.ranges.get(position)?.some(([a, b]) => a <= number && number <= b))
    throw new Error(denied)
  check()
  const docs = await entry.resolve(check)
  const file = docs?.files.find(f => f.position === position)
  if (!docs || docs.threadId !== thread || !file) throw new Error(denied)
  const first = entry.starts.get(position + "-" + number) ?? number
  const signal = AbortSignal.timeout(30000)
  const records: { number: number; location: string; text: string }[] = []
  for (let n = first; n <= number; n++) {
    const result = await docs.read({ position, op: "range", range: [n, n] }, signal)
    check()
    docs.assertCurrent()
    const record = JSON.parse(result.text).records?.[0]
    if (record?.number !== n || !record.text || !record.location ||
        (records.length && !continuesRecord(records.at(-1), record))) throw new Error(denied)
    records.push(record)
  }
  const location = records.length === 1 ? records[0].location :
    records[0].location + " 至 " + records.at(-1)!.location
  return { name: file.name, number, text: records.map(r => r.text).join(""), location }
}
