import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { BotImBinding } from "../../../shared/bots/im-channel"
import type { BotImGroupMember, BotImGroupMemberPage } from "../../../shared/bots/im-mentions"
import { NativeSqliteAdapter } from "../../db/native-sqlite-adapter"
import { LocalBotHost } from "../../bots/host"
import { BotStore } from "../../bots/store"
import { BotImChannelService, type BotImGatewayClient } from "./bot-channel-service"
import { GroupMemberWarmup } from "./group-member-warmup"

const roster = (size: number) => Array.from({ length: size }, (_, i): BotImGroupMember => ({
  memberRef: i.toString(16).padStart(64, "0"), name: "成员" + i, nickname: "昵称" + i, role: i ? "member" : "owner"
}))
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.useRealTimers()
  while (cleanups.length) await cleanups.pop()!()
})

function fixture(size = 23) {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const store = new BotStore(db)
  const bot = store.create({ name: "成员", instructions: "", color: "#123456", modelRef: null })
  const host = new LocalBotHost(store, { onAvailable: () => () => {}, acquire: () => null })
  const members = roster(size)
  const session = { principal: "owner", extensions: true }
  const search = vi.fn(async (_id: string, _version: number, query: string, offset: number): Promise<BotImGroupMemberPage> => {
    const all = members.filter(m => m.name.includes(query) || m.nickname?.includes(query))
    return { members: all.slice(offset, offset + 20), hasMore: all.length > offset + 20 }
  })
  const client = {
    supportsBotChannel: () => true, supportsGroupMentions: () => session.extensions,
    getStatus: () => ({ principalId: session.principal }) as ReturnType<BotImGatewayClient["getStatus"]>,
    searchGroupMembers: search, botBindingCommand: vi.fn(), acquireBotPermit: vi.fn(), renewBotPermit: vi.fn(),
    sendAcknowledgement: vi.fn(), submitReply: vi.fn()
  }
  const service = new BotImChannelService(client, "local", () => host)
  cleanups.push(async () => { service.stop(); await host.stop(); db.close() })
  const install = (key: string, extra: Partial<BotImBinding> = {}) => {
    const binding: BotImBinding = {
      id: key, kind: "group", label: key, botId: bot.id, state: "active", conversationKey: "room-" + key,
      version: 1, createdAt: new Date().toISOString(), expiresAt: new Date().toISOString(), ...extra
    }
    const { id } = host.registerImBinding("local", session.principal, binding)
    store.im.importImBinding({ id, botId: bot.id, kind: binding.kind, label: key, version: 1, channelKey: key })
    return id
  }
  const id = install("room")
  const stale = () => db.run("UPDATE bot_im_group_members SET last_seen_at=1")
  return { db, host, gateway: store.imGateway, service, session, members, search, install, id, stale }
}

describe("local Zhaohu group roles", () => {
  it("returns the saved member's roles and current group filters across pages without another lookup", async () => {
    const { service, id, members, search } = fixture()
    await service.searchGroupMembers(id, "")
    await service.searchGroupMembers(id, "", 20)
    const save = (index: number, roles: string[]) => service.setMemberRoles(id, 1, members[index].memberRef, roles)
    await save(22, ["需求评审"])
    expect(await save(0, [" 开发 ", "开发", "需求评审"])).toEqual({
      businessRoles: ["开发", "需求评审"], availableRoles: ["开发", "需求评审"]
    })
    expect(await save(0, [])).toEqual({ businessRoles: [], availableRoles: ["需求评审"] })
    expect(await save(22, [])).toEqual({ businessRoles: [], availableRoles: [] })
    expect(search).toHaveBeenCalledTimes(2)
  })

  it("preserves gateway roles, paginates local matches and only invalidates snapshots for visible changes", async () => {
    const { service, id, members, gateway, search, stale } = fixture()
    await service.searchGroupMembers(id, "")
    await service.searchGroupMembers(id, "", 20)
    const revision = () => gateway.groupConversations().find(row => row.id === id)?.memberRevision
    const cached = revision()
    stale()
    await service.searchGroupMembers(id, "")
    expect(revision()).toBe(cached)
    await service.searchGroupMembers(id, "", 20)
    await Promise.all(members.map(m => service.setMemberRoles(id, 1, m.memberRef, [" 开发", "测试", "开发"])))
    expect(revision()).toBe(cached! + members.length)
    const first = await service.searchGroupMembers(id, "", 0, "开发")
    const rest = await service.searchGroupMembers(id, "", 20, "开发")
    expect(first.hasMore).toBe(true)
    expect(rest.hasMore).toBe(false)
    expect([...first.members, ...rest.members].map(m => m.memberRef)).toEqual(members.map(m => m.memberRef))
    expect(first.members[0]).toMatchObject({ role: "owner", businessRoles: ["开发", "测试"] })
    expect(first.availableRoles).toEqual(["开发", "测试"])
    expect((await service.searchGroupMembers(id, "昵称22", 0, "测试")).members[0].memberRef).toBe(members[22].memberRef)
    expect(search).toHaveBeenCalledTimes(4)
    await service.setMemberRoles(id, 1, members[22].memberRef, [])
    expect((await service.searchGroupMembers(id, "昵称22", 0, "测试")).members).toEqual([])
    expect(gateway.groupMember(id, 1, members[22].memberRef)).toEqual(members[22])
  })

  it("checks exact member refs on expiry and preserves labels across rename and legitimate reappearance", async () => {
    const { service, id, members, stale, gateway, search } = fixture(2)
    const target = members[0]
    await service.searchGroupMembers(id, "")
    await service.setMemberRoles(id, 1, target.memberRef, ["开发"])
    stale()
    members[1].name = target.name
    members.shift()
    await expect(service.searchGroupMembers(id, "", 0, "开发")).rejects.toThrow("成员已变化")
    expect(search).toHaveBeenLastCalledWith("room", 1, target.name, 0)
    expect(gateway.groupMember(id, 1, target.memberRef)).toBeUndefined()
    expect(gateway.groupMember(id, 1, members[0].memberRef)?.businessRoles).toBeUndefined()
    members.push({ ...target, name: "新名字" })
    await service.searchGroupMembers(id, "新名字")
    expect(gateway.groupMember(id, 1, target.memberRef)).toMatchObject({ name: "新名字", businessRoles: ["开发"] })
  })

  it("checks expired namesakes across pages once, even when they have the same tag", async () => {
    const { service, id, members, stale, search } = fixture()
    for (const m of members) m.name = "同名"
    await service.searchGroupMembers(id, "")
    await service.searchGroupMembers(id, "", 20)
    const selected = [members[1], members[21]]
    for (const m of selected) await service.setMemberRoles(id, 1, m.memberRef, ["测试"])
    stale()
    search.mockClear()
    const page = await service.searchGroupMembers(id, "", 0, "测试")
    expect(page.members.map(m => m.memberRef)).toEqual(selected.map(m => m.memberRef))
    expect(search.mock.calls).toEqual([["room", 1, "同名", 0], ["room", 1, "同名", 20]])
  })

  it("does not select a stale candidate if a directory refresh races a role edit", async () => {
    const { service, id, members, stale, gateway, search } = fixture(1)
    await service.searchGroupMembers(id, "")
    await service.setMemberRoles(id, 1, members[0].memberRef, ["测试"])
    stale()
    const request = Promise.withResolvers<BotImGroupMemberPage>()
    search.mockReturnValueOnce(request.promise)
    const page = service.searchGroupMembers(id, "", 0, "测试")
    gateway.setGroupMemberRoles(id, 1, members[0].memberRef, ["开发"])
    request.resolve({ members, hasMore: false })
    await expect(page).rejects.toThrow("角色已变化")
    expect(gateway.groupMember(id, 1, members[0].memberRef)?.businessRoles).toEqual(["开发"])
  })

  it("isolates bindings, hides roles on revocation and never claims users from an unverified ref", async () => {
    const { service, id, members, gateway, install, host } = fixture()
    const other = install("another")
    const ref = members[0].memberRef
    await service.searchGroupMembers(id, "")
    await expect(service.setMemberRoles(other, 1, ref, ["开发"])).rejects.toThrow("查询")
    await expect(service.setMemberRoles(id, 2, ref, ["开发"])).rejects.toThrow("绑定已变化")
    await service.setMemberRoles(id, 1, ref, ["开发"])
    expect((await service.searchGroupMembers(other, "")).members[0].businessRoles).toBeUndefined()
    expect(gateway.groupMember(id, 2, ref)).toBeUndefined()
    const binding = gateway.binding(id)!.binding
    host.registerImBinding("local", "owner", { ...binding, version: 2, state: "revoked" })
    expect(gateway.groupMember(id, 1, ref)).toBeUndefined()
    expect(gateway.groupMember(other, 1, ref)).toEqual(members[0])
  })

  it.each(["account", "epoch", "version"])("discards an in-flight page on %s changes", async mode => {
    const { service, id, members, gateway, search, session, host } = fixture()
    const request = Promise.withResolvers<BotImGroupMemberPage>()
    search.mockReturnValueOnce(request.promise)
    const pending = service.searchGroupMembers(id, "")
    if (mode === "account") session.principal = "other"
    if (mode === "epoch") service.disconnected()
    if (mode === "version") host.registerImBinding("local", session.principal, { ...gateway.binding(id)!.binding, version: 2 })
    request.resolve({ members: members.slice(0, 1), hasMore: false })
    await expect(pending).rejects.toThrow()
    expect(gateway.groupMember(id, 1, members[0].memberRef)).toBeUndefined()
  })

  it("rejects unsupported, invalid, unscoped and project operations without querying the directory", async () => {
    const { service, id, search, members, session, install } = fixture()
    for (const roles of [[""], ["测试\n产品"], ["A".repeat(21)], new Array(9).fill("测试")])
      await expect(service.setMemberRoles(id, 1, members[0].memberRef, roles)).rejects.toThrow()
    for (const key of [install("personal", { kind: "dm" }), install("project", { spaceProjectId: "p" }),
      install("legacy", { contextMode: "reuse_bot_thread" })]) {
      await expect(service.searchGroupMembers(key, "", 0, "开发")).rejects.toThrow()
      await expect(service.setMemberRoles(key, 1, members[0].memberRef, [])).rejects.toThrow()
    }
    session.extensions = false
    await expect(service.searchGroupMembers(id, "")).rejects.toThrow("网关未启用")
    expect(search).not.toHaveBeenCalled()
  })

  it("evicts expendable rows but keeps user labels bounded to their original binding", async () => {
    const { service, id, gateway, db, members } = fixture(1)
    await service.searchGroupMembers(id, "")
    await service.setMemberRoles(id, 1, members[0].memberRef, ["测试"])
    gateway.cacheGroupMembers(id, 1, roster(5100).slice(1))
    expect(db.exec("SELECT COUNT(*) FROM bot_im_group_members")[0].values).toEqual([[5001]])
    expect(gateway.groupMember(id, 1, members[0].memberRef)?.businessRoles).toEqual(["测试"])
  })

  it("coalesces discovery, stops on a match and cancels queued work on disconnect", async () => {
    const { service, id, gateway, members, search } = fixture()
    vi.useFakeTimers()
    service.warmGroupMembers(id, 1, [members[1].memberRef])
    service.warmGroupMembers(id, 1, [members[22].memberRef])
    expect(search).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2000)
    expect(search.mock.calls.map(c => c[3])).toEqual([0, 20])
    expect(gateway.groupMember(id, 1, members[22].memberRef)).toMatchObject(members[22])
    service.warmGroupMembers(id, 1, [members[1].memberRef])
    await vi.advanceTimersByTimeAsync(2000)
    expect(search).toHaveBeenCalledTimes(2)
    service.warmGroupMembers(id, 1, ["f".repeat(64)])
    service.disconnected()
    await vi.advanceTimersByTimeAsync(2000)
    expect(search).toHaveBeenCalledTimes(2)
  })

  it("resumes bounded discovery passes on later activity without a recurring background scan", async () => {
    vi.useFakeTimers()
    const read = vi.fn(async (_id: string, _version: number, _refs: Set<string>, offset: number) => offset + 20)
    const warmer = new GroupMemberWarmup(read)
    warmer.schedule("a", 1, ["a"])
    await vi.advanceTimersByTimeAsync(2000)
    expect(read).toHaveBeenCalledTimes(5)
    warmer.schedule("a", 1, ["a"])
    await vi.advanceTimersByTimeAsync(65_000)
    expect(read).toHaveBeenCalledTimes(5)
    warmer.schedule("a", 1, ["b"])
    await vi.advanceTimersByTimeAsync(2000)
    expect(read.mock.calls[5][3]).toBe(100)
  })
})
