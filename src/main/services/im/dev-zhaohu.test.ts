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

it("binds and exchanges group and DM text over the desktop protocol, retaining rooms after restarting dev", async () => {
  const root = await mkdtemp(join(tmpdir(), "zhaohu-dev-"))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const connect = async () => {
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
