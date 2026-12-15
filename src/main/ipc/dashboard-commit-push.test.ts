import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { BrowserWindow, IpcMain } from "electron"
import { postCommitPushBatch, registerCommitPushAdmin } from "./dashboard-commit-push"

const login = vi.hoisted(() => ({
  profile: { ystId: "383331", ystRefreshToken: "fixture", sapId: "80383331" },
  refresh: vi.fn()
}))
vi.mock("electron", () => ({ BrowserWindow: { getAllWindows: () => [] } }))
vi.mock("../storage", () => ({
  getUserInfo: () => login.profile,
  upsertUserInfoConfig: (user: typeof login.profile) => {
    login.profile = user
  }
}))
vi.mock("../services/knowledge-base-manager", () => ({
  refreshKnowledgeBasesInBackground: vi.fn()
}))

const sha = "a".repeat(40)
const target = { eventId: "c", sapId: "80123456", ystId: "123456", commitSha: sha }
type Bag = Record<string, unknown>
function hit(id: string, eventName: string, properties: Bag = {}) {
  return {
    _id: id,
    _index: "events",
    _seq_no: 3,
    _primary_term: 7,
    _source: {
      eventId: id,
      eventName,
      sapId: target.sapId,
      ystId: target.ystId,
      properties: { commitSha: sha, ...properties } as Bag
    }
  }
}
function fixture() {
  const rows = [
    hit("c", "git.commit.created", {
      remoteUrl: "https://u:secret@git.example/team/demo.git?token=hidden"
    }),
    hit("a", "code_adopt"),
    hit("b", "code_adopt")
  ]
  const search = vi.fn(
    async (_query: Bag): Promise<unknown> => ({
      hits: { total: { relation: "eq", value: rows.length }, hits: structuredClone(rows) }
    })
  )
  const update = vi.fn(async (body: string): Promise<unknown> => {
    const items: Array<{
      update: { _id: string; status: number; result?: string; error?: { type: string } }
    }> = []
    const lines = body.trimEnd().split("\n")
    for (let i = 0; i < lines.length; i += 2) {
      const { _index, _id, if_seq_no, if_primary_term } = JSON.parse(lines[i]).update
      const row = rows.find((r) => r._index === _index && r._id === _id)
      if (!row || row._seq_no !== if_seq_no || row._primary_term !== if_primary_term) {
        items.push({
          update: { _id, status: 409, error: { type: "version_conflict_engine_exception" } }
        })
      } else {
        Object.assign(row._source.properties, JSON.parse(lines[i + 1]).doc.properties)
        row._seq_no++
        items.push({ update: { _id, status: 200, result: "updated" } })
      }
    }
    return { errors: items.some((item) => item.update.status !== 200), items }
  })
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const sender = { mainFrame: {}, isDestroyed: () => false }
  const event = { sender, senderFrame: sender.mainFrame }
  const win = { webContents: sender, isDestroyed: () => false } as unknown as BrowserWindow
  registerCommitPushAdmin(
    {
      handle: (key: string, handler: (...args: unknown[]) => unknown) => handlers.set(key, handler)
    } as unknown as IpcMain,
    () => win,
    search,
    update
  )
  const call = (name: string, ...args: unknown[]) =>
    handlers.get("dashboard:" + name)!(event, ...args)
  const preview = async (change: Bag = {}) =>
    (await call("previewCommitPush", { ...target, ...change })) as {
      success: boolean
      data: { ticket: string; pushedAt?: string; pendingAdoptions: number }
      error?: string
    }
  const apply = async (key: string, stamp?: string) => await call("markCommitPushed", key, stamp)
  return { rows, event, search, update, call, preview, apply }
}
beforeEach(() => {
  login.profile = { ystId: "383331", ystRefreshToken: "fixture", sapId: "80383331" }
  login.refresh.mockReset().mockImplementation(async () =>
    Response.json({
      returnCode: "SUC0000",
      body: { ystId: "383331", ystAccessToken: "valid" }
    })
  )
  vi.stubGlobal("fetch", login.refresh)
  vi.stubEnv("VITE_LOGIN_INFO_ENDPOINT", "https://login.test.invalid/fixture")
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("Commit Push 补标", () => {
  it("只允许主窗口的一事通 383331，无开发模式或其他管理员豁免", async () => {
    const f = fixture()
    expect(f.call("isCommitPushAdmin")).toBe(true)
    f.event.senderFrame = {}
    expect(f.call("isCommitPushAdmin")).toBe(false)
    f.event.senderFrame = f.event.sender.mainFrame
    login.profile.ystId = "293078"
    expect(f.call("isCommitPushAdmin")).toBe(false)
    expect(await f.preview()).toMatchObject({ success: false })
    expect(await f.apply("fake")).toMatchObject({ success: false })
    expect(f.search).not.toHaveBeenCalled()
    expect(f.update).not.toHaveBeenCalled()
  })
  it.each([undefined, "293078"])("拒绝用本地缓存的账号替代登录接口返回值 %s", async (ystId) => {
    const f = fixture()
    const { data } = await f.preview()
    login.refresh.mockResolvedValueOnce(
      Response.json({ returnCode: "SUC0000", body: { ystId, ystAccessToken: "valid" } })
    )
    expect(await f.apply(data.ticket)).toMatchObject({ success: false })
    expect(f.update).not.toHaveBeenCalled()
  })
  it("核对工号、SHA、文档版本，先补采纳再补提交，回查完成才能报告成功", async () => {
    const f = fixture()
    const { data } = await f.preview()
    expect(f.update).not.toHaveBeenCalled()
    expect(data.pendingAdoptions).toBe(2)
    const when = "2026-01-01T03:51:05.000Z"
    expect(await f.apply(data.ticket, when)).toEqual({ success: true, data: { updated: 3 } })
    expect(f.search).toHaveBeenCalledTimes(2)
    expect(f.update).toHaveBeenCalledTimes(2)
    expect(f.search.mock.calls[0][0]).toMatchObject({
      seq_no_primary_term: true,
      query: {
        bool: {
          should: expect.arrayContaining([
            {
              bool: {
                filter: [
                  { term: { sapId: target.sapId } },
                  { term: { "properties.commitSha": sha } },
                  { terms: { eventName: ["git.commit.created", "code_adopt"] } }
                ]
              }
            }
          ])
        }
      }
    })
    for (const [i, ids] of [["a", "b"], ["c"]].entries()) {
      const body = f.update.mock.calls[i][0]
      expect(body.endsWith("\n")).toBe(true)
      const records = body
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line))
      expect(records).toHaveLength(ids.length * 2)
      for (const [j, docId] of ids.entries()) {
        expect(records[2 * j]).toEqual({
          update: { _index: "events", _id: docId, if_seq_no: 3, if_primary_term: 7 }
        })
        expect(records[2 * j + 1]).toMatchObject({ doc: { properties: { pushed: true } } })
      }
    }
    expect(JSON.stringify(f.update.mock.calls)).not.toMatch(
      /secret|token=hidden|git\.push\.executed/
    )
    for (const row of f.rows) {
      expect(row._source.properties).toMatchObject({
        pushed: true,
        pushMarkedByYstId: "383331",
        pushMarkedAt: expect.any(String),
        pushOperationId: f.rows[0]._source.properties.pushOperationId,
        commitUrl: "https://git.example/team/demo/commit/" + sha
      })
      expect(Date.parse(String(row._source.properties.pushedAt))).toBe(Date.parse(when))
    }
    expect(await f.apply(data.ticket)).toMatchObject({ success: false })
    expect(await f.preview()).toMatchObject({ success: false })
    expect(f.update).toHaveBeenCalledTimes(2)
  })
  it("沿用真实推送时间和操作 ID，不写已标记的事件", async () => {
    const f = fixture()
    const previous = { pushOperationId: "real", pushedAt: "2026-01-01T11:00:00+08:00" }
    f.rows.push(hit("p", "git.push.executed", { ...previous, pushedCommitShas: [sha] }))
    Object.assign(f.rows[2]._source.properties, previous, { pushed: true })
    const { data } = await f.preview()
    expect(data.pendingAdoptions).toBe(1)
    expect(Date.parse(data.pushedAt!)).toBe(Date.parse(previous.pushedAt))
    expect(await f.apply(data.ticket)).toMatchObject({ success: true, data: { updated: 2 } })
    expect(f.rows[0]._source.properties.pushOperationId).toBe("real")
    expect(f.rows[2]._seq_no).toBe(3)
    expect(f.rows[3]._seq_no).toBe(3)
  })
  it("短 SHA、缺少工号、跨用户、重复记录和错选事件均拒绝", async () => {
    const f = fixture()
    expect(await f.preview({ commitSha: "abc1234" })).toMatchObject({ success: false })
    expect(await f.preview({ sapId: "", ystId: "" })).toMatchObject({ success: false })
    expect(f.search).not.toHaveBeenCalled()
    expect(await f.preview({ eventId: "other" })).toMatchObject({ success: false })
    expect(await f.preview({ sapId: "80123457" })).toMatchObject({ success: false })
    f.rows.push(hit("another", "git.commit.created"))
    expect(await f.preview()).toMatchObject({ success: false })
    expect(f.update).not.toHaveBeenCalled()
  })
  it.each(["_seq_no", "_primary_term"] as const)(
    "预览后 %s 变化时停止，重试只处理剩余记录",
    async (field) => {
      const f = fixture()
      const { data } = await f.preview()
      f.rows[1][field]++
      expect(await f.apply(data.ticket)).toMatchObject({
        success: false,
        error: expect.stringContaining("1 条在确认期间发生变化")
      })
      expect(f.rows[0]._source.properties.pushed).toBeUndefined()
      const retry = await f.preview()
      expect(retry.data.pendingAdoptions).toBe(1)
      expect(await f.apply(retry.data.ticket)).toMatchObject({
        success: true,
        data: { updated: 2 }
      })
      expect(f.rows[0]._source.properties.pushedAt).toBe(f.rows[2]._source.properties.pushedAt)
    }
  )
  it("总条数不完整或已有矛盾的 Push 时间时停止", async () => {
    const f = fixture()
    f.search.mockResolvedValueOnce({
      hits: { total: { value: 9999, relation: "gte" }, hits: f.rows }
    })
    expect(await f.preview()).toMatchObject({ success: false })
    Object.assign(f.rows[1]._source.properties, { pushed: true, pushedAt: "2026-01-01T00:00:00Z" })
    Object.assign(f.rows[2]._source.properties, { pushed: true, pushedAt: "2026-01-02T00:00:00Z" })
    expect(await f.preview()).toMatchObject({ success: false })
    expect(f.update).not.toHaveBeenCalled()
  })
  it("重复点击只写一次，回查没有命中时不报告成功", async () => {
    const f = fixture()
    const { data } = await f.preview()
    f.search.mockResolvedValueOnce({ hits: { total: 3, hits: structuredClone(f.rows) } })
    const [result, duplicate] = await Promise.all([f.apply(data.ticket), f.apply(data.ticket)])
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("回查") })
    expect(duplicate).toMatchObject({ success: false })
    expect(login.refresh).toHaveBeenCalledTimes(1)
    expect(f.update).toHaveBeenCalledTimes(2)
  })
  it("接受序号 0，缺少并发信息时禁止写入", async () => {
    const f = fixture()
    f.rows[1]._seq_no = 0
    expect(await f.preview()).toMatchObject({ success: true })
    f.rows[1]._primary_term = 0
    expect(await f.preview()).toMatchObject({ success: false })
    expect(f.update).not.toHaveBeenCalled()
  })
  it("逐条检查 ES 返回的失败原因，不能把字段映射错误误报为版本冲突", async () => {
    const f = fixture()
    const { data } = await f.preview()
    f.update.mockResolvedValueOnce({
      errors: true,
      items: [
        { update: { _id: "a", status: 200, result: "updated" } },
        {
          update: {
            _id: "b",
            status: 400,
            error: { type: "mapper_parsing_exception", reason: "private source" }
          }
        }
      ]
    })
    const result = await f.apply(data.ticket)
    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining("400 mapper_parsing_exception")
    })
    expect(JSON.stringify(result)).not.toContain("private source")
    expect(f.update).toHaveBeenCalledTimes(1)
  })
  it("分批写入大提交，最后一批单独处理提交记录", async () => {
    const f = fixture()
    for (let i = 0; i < 255; i++) f.rows.push(hit("e" + i, "code_adopt"))
    const { data } = await f.preview()
    expect(await f.apply(data.ticket)).toMatchObject({ success: true, data: { updated: 258 } })
    expect(f.update.mock.calls.map(([text]) => text.trimEnd().split("\n").length / 2)).toEqual([
      256, 1, 1
    ])
  })
  it("登录校验时账号切换，不回写旧账号或补标", async () => {
    const f = fixture()
    const { data } = await f.preview()
    login.refresh.mockImplementationOnce(async () => {
      login.profile.ystId = "123456"
      return Response.json({
        returnCode: "SUC0000",
        body: { ystId: "383331", ystAccessToken: "valid" }
      })
    })
    expect(await f.apply(data.ticket)).toMatchObject({ success: false })
    expect(login.profile.ystId).toBe("123456")
    expect(f.update).not.toHaveBeenCalled()
  })
  it("拒绝过期确认、未来时间和切换账号后的操作", async () => {
    const f = fixture()
    const time = Date.now()
    const clock = vi.spyOn(Date, "now").mockReturnValue(time)
    let preview = await f.preview()
    clock.mockReturnValue(time + 301000)
    expect(await f.apply(preview.data.ticket)).toMatchObject({ success: false })
    preview = await f.preview()
    expect(await f.apply(preview.data.ticket, "2099-01-01T00:00:00.000Z")).toMatchObject({
      success: false
    })
    preview = await f.preview()
    login.profile.ystId = "123456"
    expect(await f.apply(preview.data.ticket)).toMatchObject({ success: false })
    expect(f.update).not.toHaveBeenCalled()
  })
})

// Exercise the actual ES wire format, which an in-memory version check cannot model.
// DASHBOARD_TEST_ES_URL=http://127.0.0.1:19210 npx vitest run dashboard-commit-push
const localEs = process.env.DASHBOARD_TEST_ES_URL
const http = globalThis.fetch.bind(globalThis)
it.runIf(!!localEs)(
  "真实 ES 补标不误跳过正常记录，遇到真实冲突时保留他人变更",
  async () => {
    const base = new URL(localEs!)
    expect(["localhost", "127.0.0.1", "[::1]"]).toContain(base.hostname)
    expect(base.protocol).toBe("http:")
    const index = "devclaw-mark-test-" + crypto.randomUUID()
    const url = base.origin + "/" + index
    const es = async (path: string, method: string, body?: Bag) => {
      const res = await http(url + path, {
        method,
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined
      })
      const data = await res.json()
      if (!res.ok) throw Error(JSON.stringify(data))
      return data
    }
    const kw = { type: "keyword" }
    await es("", "PUT", {
      settings: { number_of_shards: 1, number_of_replicas: 0 },
      mappings: {
        properties: {
          eventName: kw,
          sapId: kw,
          ystId: kw,
          properties: {
            properties: { commitSha: kw, pushed: { type: "boolean" }, pushedCommitShas: kw }
          }
        }
      }
    })
    try {
      // Only permit login mocks and requests for this temporary loopback index.
      vi.stubGlobal("fetch", (input: string, init: RequestInit) => {
        if (input.startsWith(url + "/_bulk?")) return http(input, init)
        if (input === "https://login.test.invalid/fixture") return login.refresh(input, init)
        throw Error("Unexpected URL")
      })
      const f = fixture()
      f.search.mockImplementation((query) => es("/_search", "POST", query))
      f.update.mockImplementation((body) =>
        postCommitPushBatch(url, {}, body, async (r) => new Uint8Array(await r.arrayBuffer()))
      )
      const otherUser = hit("other", "code_adopt")
      otherUser._source.sapId = "IT00002"
      const otherCommit = hit("different", "code_adopt", { commitSha: "b".repeat(40) })
      const actor = { sapId: "IT00001" }
      for (const row of [...f.rows, otherCommit, otherUser]) {
        if (row !== otherUser) row._source.sapId = actor.sapId
        await es("/_doc/" + row._id, "PUT", row._source)
      }
      await es("/_refresh", "POST")
      const stamp = "2026-01-01T03:51:05.000Z"
      const preview = await f.preview(actor)
      expect(preview.data.pendingAdoptions).toBe(2)
      await es("/_update/a?refresh=true", "POST", { doc: { properties: { otherChange: true } } })
      expect(await f.apply(preview.data.ticket, stamp)).toMatchObject({
        success: false,
        error: expect.stringContaining("1 条在确认期间发生变化")
      })
      expect((await es("/_doc/c", "GET"))._source.properties.pushed).toBeUndefined()
      const retry = await f.preview(actor)
      expect(retry.data.pendingAdoptions).toBe(1)
      expect(await f.apply(retry.data.ticket)).toEqual({ success: true, data: { updated: 2 } })
      const results = await Promise.all(["c", "a", "b"].map((id) => es("/_doc/" + id, "GET")))
      for (const { _source } of results) {
        expect(_source.properties).toMatchObject({
          commitSha: sha,
          pushed: true,
          pushMarkedByYstId: "383331",
          pushOperationId: results[0]._source.properties.pushOperationId
        })
        expect(Date.parse(_source.properties.pushedAt)).toBe(Date.parse(stamp))
      }
      expect(results[1]._source.properties.otherChange).toBe(true)
      expect(await f.preview(actor)).toMatchObject({
        success: false,
        error: expect.stringContaining("已标记")
      })
      for (const id of ["other", "different"]) {
        expect((await es("/_doc/" + id, "GET"))._source.properties.pushed).toBeUndefined()
      }

      // A fresh correction must work on the first click, even for a commit
      // from the same owner whose other SHA was just updated.
      const secondSha = "b".repeat(40)
      const commit = hit("second", "git.commit.created", { commitSha: secondSha })
      await es("/_doc/second?refresh=true", "PUT", { ...commit._source, ...actor })
      const fresh = await f.preview({ ...actor, eventId: "second", commitSha: secondSha })
      expect(fresh.data.pendingAdoptions).toBe(1)
      expect(await f.apply(fresh.data.ticket)).toEqual({ success: true, data: { updated: 2 } })
      const second = await es("/_doc/second", "GET")
      const adoption = await es("/_doc/different", "GET")
      expect(second._source.properties.pushed).toBe(true)
      expect(adoption._source.properties.pushed).toBe(true)
      expect(adoption._source.properties.commitSha).toBe(secondSha)
      expect(adoption._source.properties.pushOperationId).toBe(
        second._source.properties.pushOperationId
      )
      expect(adoption._source.properties.pushOperationId).not.toBe(
        results[0]._source.properties.pushOperationId
      )
    } finally {
      await es("", "DELETE")
    }
  },
  30000
)
