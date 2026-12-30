import type { DashboardTraceCursor } from "../../shared/dashboard-thread-trace-scope"

type JsonRecord = Record<string, unknown>
const record = (value: unknown): JsonRecord =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {}

interface TracePageSource {
  order?: "asc" | "desc"
  filters: JsonRecord[]
  sourceIncludes: string[]
  query: (body: JsonRecord) => Promise<unknown>
  isResponseTooLarge: (error: unknown) => boolean
}

export function isDashboardTraceCursor(value: unknown): value is DashboardTraceCursor {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    (Number.isFinite(value[0]) || typeof value[0] === "string") &&
    typeof value[1] === "string"
  )
}

export function assertDashboardTraceSearchComplete(raw: unknown): void {
  const response = record(raw)
  if (
    response.timed_out ||
    Number(record(response._shards).failed) > 0 ||
    !Array.isArray(record(response.hits).hits)
  )
    throw new Error("完整会话未加载成功，请重试")
}

/** Interactive reading peeks one row ahead. Streaming exports keep all fetched rows. */
export async function readDashboardTraceBatch(
  input: TracePageSource,
  after?: DashboardTraceCursor,
  size = 9,
  peek = true
) {
  if (after !== undefined && !isDashboardTraceCursor(after)) throw new Error("无效的会话分页游标")
  for (;;) {
    let raw: JsonRecord
    try {
      raw = record(
        await input.query({
          size,
          track_total_hits: false,
          query: { bool: { filter: input.filters } },
          sort: [
            { startedAt: { order: input.order ?? "asc", missing: "_last" } },
            { traceId: { order: input.order ?? "asc" } }
          ],
          ...(after && { search_after: after }),
          _source: { includes: input.sourceIncludes }
        })
      )
    } catch (error) {
      if (!input.isResponseTooLarge(error) || size === 1) throw error
      size = Math.max(1, Math.floor(size / 2))
      continue
    }
    assertDashboardTraceSearchComplete(raw)
    const rows = record(raw.hits).hits as JsonRecord[]
    const hasMore = rows.length === size
    const hits = (peek && hasMore && size > 1 ? rows.slice(0, -1) : rows).map(record)
    if (!hasMore) return { hits, size, nextCursor: undefined }
    const cursor = hits.at(-1)?.sort
    if (!isDashboardTraceCursor(cursor))
      throw new Error("会话分页游标缺失，无法确认完整会话，请重试")
    if (after && cursor[0] === after[0] && cursor[1] === after[1])
      throw new Error("会话分页游标未前进，请重试")
    return { hits, size, nextCursor: cursor }
  }
}

/** Read full trace documents in chronological order, shrinking oversized ES responses in place. */
export async function* readDashboardTracePages(
  input: TracePageSource
): AsyncGenerator<JsonRecord[]> {
  const cursors = new Set<string>()
  let size = 10
  let after: DashboardTraceCursor | undefined
  for (;;) {
    const page = await readDashboardTraceBatch(input, after, size, false)
    yield page.hits
    if (!page.nextCursor) break
    const key = JSON.stringify(page.nextCursor)
    if (cursors.has(key)) throw new Error("会话分页游标未前进，请重试")
    cursors.add(key)
    after = page.nextCursor
    size = page.size
  }
}
