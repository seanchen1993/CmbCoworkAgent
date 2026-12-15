import { describe, expect, it, vi } from "vitest"
import { loadBotTraceRelations } from "./dashboard-bot-trace-relations"
import { buildThreadTraceScopeFilters } from "./dashboard-trace-thread-list"

const base = {
  botId: "owner",
  botTaskId: "dispatch",
  botChannel: "zhaohu_group" as const,
  botControlMode: "automatic" as const,
  botRunKind: "chat" as const,
  traceId: "source",
  threadId: "group",
  startedAt: "2026-01-01T05:00:00Z",
  sapId: "user"
}
function hit(source: Record<string, unknown>) {
  return {
    fields: Object.fromEntries(
      Object.entries(source)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => [key, [value]])
    )
  }
}
const filters = [
  ...buildThreadTraceScopeFilters({
    range: { from: "from", to: "to" },
    triggerScope: "bot",
    scope: "project",
    sapId: "user",
    skill: "review"
  }),
  { terms: { upperOrgLv1: ["allowed"] } }
]

describe("Bot Trace lineage", () => {
  it("follows two independently assigned jobs with both queries scoped, without requesting transcripts", async () => {
    const hits = ["one", "two"].map((id) =>
      hit({ ...base, traceId: id, botTaskId: id, botParentTaskId: "dispatch" })
    )
    const search = vi
      .fn()
      .mockResolvedValueOnce({ hits: { hits: [hit(base)] } })
      .mockResolvedValueOnce({ hits: { hits } })
    const page = await loadBotTraceRelations(base.traceId, filters, search)
    expect(page.turns.map((t) => t.botTaskId)).toEqual(["one", "two"])
    for (const [query] of search.mock.calls) {
      expect(query.query.bool.filter).toEqual(expect.arrayContaining(filters))
      expect(query._source).toBe(false)
      expect(query.docvalue_fields).toContainEqual({
        field: "startedAt",
        format: "strict_date_time"
      })
      expect(query.docvalue_fields).not.toContain("_raw")
      expect(query.docvalue_fields).not.toContain("userMessage")
    }
    expect(search.mock.calls[0][0].query.bool.filter).toContainEqual({
      term: { traceId: "source" }
    })
    const query = search.mock.calls[1][0].query.bool
    expect(query.filter).toContainEqual({ term: { sapId: "user" } })
    expect(query.filter.at(-1).bool.should).toContainEqual({
      term: { botParentTaskId: "dispatch" }
    })
    expect(query.must_not).toEqual([{ term: { traceId: "source" } }])
  })
  it("supports walking back from a report to execution and forward through a paginated work history", async () => {
    const execution = { ...base, botTaskId: "exec", botParentTaskId: "dispatch", botWorkId: "work" }
    const hits = Array.from({ length: 26 }, (_, i) => ({
      ...hit({ ...execution, traceId: String(i) }),
      sort: [i, String(i)]
    }))
    const search = vi
      .fn()
      .mockResolvedValueOnce({ hits: { hits: [hit(execution)] } })
      .mockResolvedValueOnce({ hits: { hits } })
    const page = await loadBotTraceRelations("exec", [], search, [0, "prev"])
    expect(page.turns).toHaveLength(25)
    expect(page.nextCursor).toEqual([24, "24"])
    const body = search.mock.calls[1][0]
    expect(body.search_after).toEqual([0, "prev"])
    expect(body.query.bool.filter.at(-1).bool.should).toEqual(
      expect.arrayContaining([
        { term: { botParentTaskId: "exec" } },
        { term: { botTaskId: "dispatch" } },
        { term: { botWorkId: "work" } }
      ])
    )
  })
  it("rejects hidden and unmarked anchors and scopes anonymous records to their original Bot", async () => {
    for (const hits of [[], [hit({ ...base, botId: undefined })]]) {
      const search = vi.fn().mockResolvedValue({ hits: { hits } })
      await expect(loadBotTraceRelations("unknown", filters, search)).rejects.toThrow()
      expect(search).toHaveBeenCalledTimes(1)
    }
    const search = vi
      .fn()
      .mockResolvedValueOnce({ hits: { hits: [hit({ ...base, sapId: undefined })] } })
      .mockResolvedValueOnce({ hits: { hits: [] } })
    expect((await loadBotTraceRelations("source", [], search)).turns).toEqual([])
    expect(search.mock.calls[1][0].query.bool.filter[0]).toEqual({
      bool: {
        filter: [{ term: { botId: "owner" } }],
        must_not: [{ exists: { field: "sapId" } }, { exists: { field: "ystId" } }]
      }
    })
  })
  it("reports incomplete searches instead of showing an empty lineage", async () => {
    const partial = { timed_out: true, hits: { hits: [] } }
    for (const responses of [[partial], [{ hits: { hits: [hit(base)] } }, partial]]) {
      const search = vi.fn()
      for (const response of responses) search.mockResolvedValueOnce(response)
      await expect(loadBotTraceRelations("source", filters, search)).rejects.toThrow("重试")
      expect(search).toHaveBeenCalledTimes(responses.length)
    }
  })
})
