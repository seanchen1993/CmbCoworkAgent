import { afterEach, expect, it, vi } from "vitest"
import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EventEmitter } from "node:events"
import type { ViteDevServer } from "vite"
import { configureDevZhaohu, startDevZhaohu } from "../../../../scripts/dev-zhaohu"
import { ImGatewayWsClient } from "./gateway-ws-client"
import type { BotImBinding } from "../../../shared/bots/im-channel"

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})

it("only overrides the gateway, preserving the Bot data root and Electron profile", async () => {
  const parent = await mkdtemp(join(tmpdir(), "zhaohu-profile-"))
  const root = join(parent, "my-bots")
  const args = JSON.stringify(["--user-data-dir=" + join(parent, "my-profile")])
  const httpServer = new EventEmitter()
  try {
    vi.stubEnv("CMB_COWORK_AGENT_HOME", root)
    vi.stubEnv("ELECTRON_CLI_ARGS", args)
    await configureDevZhaohu({ httpServer, config: { logger: { info: vi.fn() } } } as unknown as ViteDevServer)
    expect(process.env.CMB_COWORK_AGENT_HOME).toBe(root)
    expect(process.env.ELECTRON_CLI_ARGS).toBe(args)
    expect(process.env.CMB_DEV_ZHAOHU_PAGE).toMatch(/^http:\/\/127\.0\.0\.1:/)
  } finally {
    httpServer.emit("close")
    vi.unstubAllEnvs()
    await rm(parent, { recursive: true, force: true })
  }
})

function devConnector(root: string) {
  return async () => {
    const mock = await startDevZhaohu(root)
    const received: string[] = []
    let busy = true
    const client = new ImGatewayWsClient({
      url: () => `ws://127.0.0.1:${mock.port}/ws`,
      token: () => mock.token,
      appVersion: "dev-test",
      onRemoteEvent: () => {
        throw Error("Expected a Bot event")
      },
      onBotEvent: async ({ event }) => {
        const ack = { eventId: event.eventId, leaseId: event.lease.id }
        if (busy) {
          busy = false
          await client.sendAcknowledgement({ ...ack, type: "busy" })
          return
        }
        await client.sendAcknowledgement({ ...ack, type: "received" })
        expect((await client.acquireBotPermit(ack)).status).toBe("granted")
        received.push(event.message.text)
        const reply = {
          schemaVersion: 1 as const,
          eventId: event.eventId,
          deliveryId: event.eventId,
          idempotencyKey: event.eventId + ":reply",
          conversationKey: event.conversationKey,
          segment: { index: 0, count: 1 },
          message: { type: "text" as const, content: "已收到：" + event.message.text }
        }
        await client.submitReply(reply)
        await client.submitReply(reply)
        await client.sendAcknowledgement({ ...ack, type: "completed" })
      }
    })
    const close = () => {
      client.stop()
      mock.close()
    }
    cleanup.push(close)
    client.start()
    await vi.waitFor(() => expect(client.supportsBotChannel()).toBe(true))
    const platform = (room: string, body?: string, origin = new URL(mock.url).origin) =>
      fetch(
        mock.url + "messages?room=" + room,
        body ? { method: "POST", headers: { origin }, body } : {}
      )
    return { client, platform, received, mock }
  }
}

it("binds and exchanges group and DM text over the desktop protocol, retaining rooms after restarting dev", async () => {
  const root = await mkdtemp(join(tmpdir(), "zhaohu-dev-"))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const connect = devConnector(root)
  const { client, platform, received, mock } = await connect()
  expect((await fetch(mock.url)).status).toBe(200)
  expect((await platform("payments", "hello", "https://unrelated.invalid")).status).toBe(403)
  expect((await fetch(new URL("/messages?room=payments", mock.url))).status).toBe(404)
  for (const [room, kind] of [
    ["payments", "group"],
    ["dm", "dm"]
  ] as const) {
    const op = "operation-" + room
    const command = { action: "create" as const, kind, botId: "tester", label: "测试 Bot" }
    const b = (await client.botBindingCommand(command, op)) as BotImBinding
    expect(await client.botBindingCommand(command, op)).toEqual(b)
    expect((await platform(room === "dm" ? "payments" : "dm", b.instruction)).status).toBe(400)
    expect((await platform(room, b.instruction)).status).toBe(200)
    expect((await platform(room, "排查" + room)).status).toBe(200)
    await vi.waitFor(async () => {
      const page = await (await platform(room)).json()
      expect(page.messages.filter((m: { sender: string }) => m.sender === "Bot")).toEqual([
        { sender: "Bot", text: "已收到：排查" + room }
      ])
    }, { timeout: 3500 })
  }
  const bytes = Buffer.from("模拟附件内容")
  const begin = {action:"begin" as const, deliveryId:"file-test", conversationKey:"payments", name:"清单.txt",
    size:bytes.length, sha256:createHash("sha256").update(bytes).digest("hex")}
  const upload = await client.botFileCommand(begin)
  await client.botFileCommand({action:"chunk", uploadId:upload.uploadId!, offset:0, data:bytes.toString("base64")})
  expect((await client.botFileCommand({action:"finish", uploadId:upload.uploadId!})).state).toBe("accepted")
  expect((await client.botFileCommand(begin)).state).toBe("accepted")
  expect(await (await fetch(mock.url + "file?room=payments&id=file-test")).text()).toBe(bytes.toString())
  expect((await fetch(mock.url + "file?room=operations&id=file-test")).status).toBe(404)
  expect(received).toEqual(["排查payments", "排查dm"])
  expect((await (await platform("operations")).json()).messages).toEqual([])
  await cleanup.pop()!()
  const next = await connect()
  const bindings = await next.client.botBindingCommand({ action: "list", botId: "tester" })
  if (!("items" in bindings)) throw Error("missing list")
  expect(bindings.items.map((b) => b.state)).toEqual(["active", "active"])
  const b = bindings.items.find((b) => b.kind === "group")!
  await next.client.botBindingCommand({
    action: "revoke",
    bindingId: b.id,
    expectedVersion: b.version
  })
  expect((await next.platform("payments", "已解绑")).status).toBe(400)
  expect((await (await next.platform("payments")).json()).messages).toHaveLength(4)
})

it("creates a mock group without a pairing code, keeps it selectable after restart and routes only to that group", async () => {
  const root = await mkdtemp(join(tmpdir(), "zhaohu-create-"))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const connect = devConnector(root)
  const { client, platform, mock, received } = await connect()
  expect(client.supportsGroupCreation()).toBe(true)
  const base = { action: "create", kind: "group", label: "需求助手", botId: "sample" } as const
  const reservation = { ...base, provision: true } as const
  const pending = (await client.botBindingCommand(reservation, "create-new")) as BotImBinding
  expect(pending.instruction).toBeUndefined()
  expect(await client.botBindingCommand(reservation, "create-new")).toEqual(pending)
  const manual = (await client.botBindingCommand(base, "manual")) as BotImBinding
  expect(manual.instruction).toBeTruthy()
  const create = {
    action: "create_group" as const,
    bindingId: pending.id,
    expectedVersion: pending.version,
    groupName: "客户经营报表协作群",
    members: [{ name: "同事", openId: "test-member" }]
  }
  await expect(client.botBindingCommand({ ...create, bindingId: manual.id })).rejects.toThrow()
  await expect(client.botBindingCommand({ ...create, members: [{ name: "同事", openId: "" }] })).rejects.toThrow()
  await expect(client.botBindingCommand({ ...create, expectedVersion: 2 })).rejects.toThrow()
  const active = (await client.botBindingCommand(create)) as BotImBinding
  expect(active).toMatchObject({ id: pending.id, state: "active", kind: "group", peerLabel: create.groupName })
  await expect(client.botBindingCommand(create)).rejects.toThrow()
  const room = active.conversationKey!
  expect(client.supportsGroupMentions()).toBe(true)
  const member = { name: "同事", role: "member", memberRef: createHash("sha256").update(active.id + ":test-member").digest("hex") }
  expect(await client.searchGroupMembers(active.id, active.version, "同事", 0)).toEqual({ members: [member], hasMore: false })
  const list = async (url: string) => (await fetch(url + "rooms")).json()
  expect(await list(mock.url)).toContainEqual([room, create.groupName])
  expect(JSON.stringify(await list(mock.url))).not.toContain("test-member")
  const welcome = {
    schemaVersion: 1 as const,
    deliveryId: "welcome",
    idempotencyKey: "welcome:reply:0",
    conversationKey: room,
    segment: { index: 0, count: 1 },
    message: { type: "markdown" as const, content: "大家好，我是需求助手 👋" }
  }
  await client.submitReply(welcome)
  await client.submitReply(welcome)
  const question = { ...welcome, deliveryId: "user-input-request:test:0", idempotencyKey: "question:reply:0",
    message: { type: "text" as const, content: "请确认范围，回复 /回答 ABCDEF 1", mentionMemberRefs: [member.memberRef] } }
  await client.submitReply(question)
  await client.submitReply(question)
  expect((await platform(room, "今天进展如何")).ok).toBe(true)
  const expected = [
    { sender: "Bot", text: welcome.message.content },
    { sender: "Bot", text: question.message.content + " @同事" },
    { sender: "群成员", text: "今天进展如何" },
    { sender: "Bot", text: "已收到：今天进展如何" }
  ]
  await vi.waitFor(async () => {
    expect((await (await platform(room)).json()).messages).toEqual(expected)
  }, { timeout: 3500 })
  expect(received).toEqual(["今天进展如何"])
  expect((await (await platform("dm")).json()).messages).toEqual([])
  expect((await (await platform("payments")).json()).messages).toEqual([])
  await cleanup.pop()!()
  const next = await connect()
  expect(await list(next.mock.url)).toContainEqual([room, create.groupName])
  expect((await next.client.searchGroupMembers(active.id, active.version, "同事", 0)).members).toEqual([member])
  expect((await (await next.platform(room)).json()).messages).toEqual(expected)
  await next.client.botBindingCommand({ action: "revoke", bindingId: active.id, expectedVersion: active.version })
  expect((await next.platform(room, "已解绑")).ok).toBe(false)
  expect((await next.platform(room, manual.instruction)).ok).toBe(true)
})
