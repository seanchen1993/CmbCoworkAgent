import { BOT_TRACE_FIELDS } from "../../shared/bots/telemetry"
import { assertDashboardTraceSearchComplete, isDashboardTraceCursor } from "./dashboard-trace-pages"
import type {
  DashboardBotTracePage,
  DashboardBotTraceTurn
} from "../../shared/dashboard-thread-trace-scope"

type IndexedTurn = Omit<DashboardBotTraceTurn, "isSubagent"> & {
  traceKind: string
  sapId: string
  ystId: string
}
interface Hit {
  fields?: { [K in keyof IndexedTurn]?: Array<NonNullable<IndexedTurn[K]>> }
  sort?: Array<string | number>
}
type Filter = Record<string, unknown>
type Search = (body: Filter) => Promise<{ hits?: { hits?: Hit[] } }>

const fields = [
  ...BOT_TRACE_FIELDS,
  "traceId",
  "threadId",
  { field: "startedAt", format: "strict_date_time" },
  "traceKind",
  "outcome"
]
const pageSize = 25

function turn(hit?: Hit): DashboardBotTraceTurn | undefined {
  const s = hit?.fields
  if (
    !s?.botId?.[0] ||
    !s.botTaskId?.[0] ||
    !s.botChannel?.[0] ||
    !s.botRunKind?.[0] ||
    !s.botControlMode?.[0] ||
    !s.traceId?.[0] ||
    !s.threadId?.[0] ||
    !s.startedAt?.[0]
  )
    return
  return {
    traceId: s.traceId[0],
    threadId: s.threadId[0],
    startedAt: s.startedAt[0],
    botId: s.botId[0],
    botTaskId: s.botTaskId[0],
    botChannel: s.botChannel[0],
    botRunKind: s.botRunKind[0],
    botControlMode: s.botControlMode[0],
    botWorkId: s.botWorkId?.[0],
    botParentTaskId: s.botParentTaskId?.[0],
    isSubagent: s.traceKind?.[0] === "subagent",
    outcome: s.outcome?.[0]
  }
}

/** Resolve the anchor inside the current ACL and view. IDs for the next hop come only from that record. */
export async function loadBotTraceRelations(
  traceId: string,
  filters: Filter[],
  search: Search,
  cursor?: DashboardBotTracePage["nextCursor"]
): Promise<DashboardBotTracePage> {
  if (typeof traceId !== "string" || !traceId.trim() || traceId.length > 256)
    throw new Error("Trace 标识无效")
  if (cursor !== undefined && !isDashboardTraceCursor(cursor)) throw new Error("无效的链路分页游标")
  // All columns are indexed scalar keywords or dates. Reading their doc values skips stored transcripts.
  const base = {
    track_total_hits: false,
    _source: false,
    docvalue_fields: fields
  }
  const first = await search({
    ...base,
    docvalue_fields: [...fields, "sapId", "ystId"],
    size: 1,
    query: { bool: { filter: [...filters, { term: { traceId } }] } }
  })
  assertDashboardTraceSearchComplete(first)
  const hit = first.hits?.hits?.[0]
  const anchor = turn(hit)
  if (!anchor) throw new Error("当前范围内找不到这条 Bot 记录")
  const sapId = hit?.fields?.sapId?.[0]
  const ystId = hit?.fields?.ystId?.[0]
  const sameAccount = sapId
    ? { term: { sapId } }
    : ystId
      ? { term: { ystId } }
      : {
          bool: {
            filter: [{ term: { botId: anchor.botId } }],
            must_not: [{ exists: { field: "sapId" } }, { exists: { field: "ystId" } }]
          }
        }
  const should: Filter[] = [
    { term: { botTaskId: anchor.botTaskId } },
    { term: { botParentTaskId: anchor.botTaskId } }
  ]
  if (anchor.botParentTaskId) should.push({ term: { botTaskId: anchor.botParentTaskId } })
  if (anchor.botWorkId) should.push({ term: { botWorkId: anchor.botWorkId } })
  const result = await search({
    ...base,
    size: pageSize + 1,
    sort: [{ startedAt: "asc" }, { traceId: "asc" }],
    ...(cursor ? { search_after: cursor } : {}),
    query: {
      bool: {
        filter: [...filters, sameAccount, { bool: { should, minimum_should_match: 1 } }],
        must_not: [{ term: { traceId } }]
      }
    }
  })
  assertDashboardTraceSearchComplete(result)
  const hits = result.hits?.hits ?? []
  const page = hits.slice(0, pageSize)
  const last = page.at(-1)?.sort
  if (
    hits.length > pageSize &&
    (!isDashboardTraceCursor(last) || (cursor && cursor[0] === last[0] && cursor[1] === last[1]))
  )
    throw new Error("链路分页游标未前进，请重试")
  return {
    anchor,
    turns: page.flatMap((item) => turn(item) ?? []),
    ...(hits.length > pageSize && isDashboardTraceCursor(last) ? { nextCursor: last } : {})
  }
}
