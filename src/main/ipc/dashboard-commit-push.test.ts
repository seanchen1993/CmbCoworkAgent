import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { BrowserWindow, IpcMain } from "electron"
import { registerCommitPushAdmin } from "./dashboard-commit-push"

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
    _version: 3,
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
  const search = vi.fn(async (_query: Bag) => ({
    hits: { total: { relation: "eq", value: rows.length }, hits: structuredClone(rows) }
  }))
  const update = vi.fn(async (body: Bag) => {
    const { params } = body.script as { params: { fields: Bag; versions: Record<string, number> } }
    let updated = 0
    for (const row of rows) {
      if (row._version !== params.versions[row._id] || row._source.properties.pushed) continue
      Object.assign(row._source.properties, params.fields)
      row._version++
      updated++
    }
    return { updated }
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
    expect(f.update.mock.calls[0][0]).toMatchObject({
      query: {
        bool: {
          filter: [
            { term: { sapId: target.sapId } },
            { term: { "properties.commitSha": sha } },
            { terms: { eventName: ["git.commit.created", "code_adopt"] } },
            { term: { _index: "events" } },
            { ids: { values: ["a", "b"] } }
          ],
          must_not: [{ term: { "properties.pushed": true } }]
        }
      },
      script: { params: { versions: { a: 3, b: 3 }, ownerId: target.sapId, sha } }
    })
    expect(f.update.mock.calls[1][0]).toMatchObject({ script: { params: { versions: { c: 3 } } } })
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
    expect(f.rows[2]._version).toBe(3)
    expect(f.rows[3]._version).toBe(3)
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
  it("版本发生变化时停止，允许从剩余采纳记录继续，不覆盖前一次时间", async () => {
    const f = fixture()
    const { data } = await f.preview()
    f.rows[1]._version++
    expect(await f.apply(data.ticket)).toMatchObject({ success: false })
    expect(f.rows[0]._source.properties.pushed).toBeUndefined()
    const retry = await f.preview()
    expect(retry.data.pendingAdoptions).toBe(1)
    expect(await f.apply(retry.data.ticket)).toMatchObject({ success: true, data: { updated: 2 } })
    expect(f.rows[0]._source.properties.pushedAt).toBe(f.rows[2]._source.properties.pushedAt)
  })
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
    f.update.mockResolvedValueOnce({ updated: 2 }).mockResolvedValueOnce({ updated: 1 })
    const [result, duplicate] = await Promise.all([f.apply(data.ticket), f.apply(data.ticket)])
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("回查") })
    expect(duplicate).toMatchObject({ success: false })
    expect(login.refresh).toHaveBeenCalledTimes(1)
    expect(f.update).toHaveBeenCalledTimes(2)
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
