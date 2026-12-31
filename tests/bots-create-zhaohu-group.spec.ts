// Run against the gateway's isolated BotChannelLocalServer with its simulated Zhaohu API only.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { NativeSqliteAdapter } from "../src/main/db/native-sqlite-adapter"
import { BotStore } from "../src/main/bots/store"
import { LocalBotHost } from "../src/main/bots/host"
import { ImGatewayWsClient } from "../src/main/services/im/gateway-ws-client"
import { BotImChannelService } from "../src/main/services/im/bot-channel-service"
import { parseCreateZhaohuGroup } from "../src/main/ipc/bot-group-creation"
import { searchDirectory } from "../src/main/services/im/user-directory"
import { USER_DIRECTORY_PATH } from "../src/shared/user-directory"
import { defaultZhaohuOpening } from "../src/shared/bots/im-create-group"

async function wait(condition: () => boolean | Promise<boolean>, label: string) {
  const end = Date.now() + 15000
  while (!(await condition())) {
    if (Date.now() >= end) throw new Error("Timed out waiting for " + label)
    await delay(100)
  }
}

async function main() {
  const base = process.env.BOT_IM_TEST_GATEWAY_URL
  assert(base && /^http:\/\/127\.0\.0\.1:\d+$/.test(base), "loopback gateway required")
  const platform = async (path: string) => {
    const response = await fetch(base + "/local-bot-platform/" + path)
    assert.equal(response.status, 200)
    return response.json()
  }
  assert(Array.isArray(await platform("groups")))
  let members = [{ openId: "local-member-open", name: "测试用户" }]
  if (process.env.BOT_IM_TEST_DIRECTORY === "1") {
    const url = base + USER_DIRECTORY_PATH
    const form = new FormData()
    form.set("key", "测试用户")
    assert.equal((await fetch(url, { method: "POST", body: form })).status, 401)
    const { users } = await searchDirectory("测试用户", () => ({
      url, token: "local-test-identity-only", scope: "local-test"
    }))
    assert.equal(users[0].employeeId, "00000123")
    members = users.map(user => ({ openId: user.openId, name: user.userName }))
    console.log("PASS: authenticated HTTP directory search before opening a socket")
  }
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const store = new BotStore(db)
  const bot = store.create({
    name: "客户经营助手",
    color: "#123456",
    instructions: "回答问题",
    modelRef: null
  })
  const errors: unknown[] = []
  const background = {
    title: "客户经营分析报表优化",
    description: "仅供参考",
    links: ["https://example.test/internal"]
  }
  let runs = 0
  const host: LocalBotHost = new LocalBotHost(store, {
    onAvailable: () => () => {},
    acquire: (_bot, task) => ({
      release: () => undefined,
      execute: async () => {
        runs++
        host.mockExecution(task)
        assert.equal(task.message, "本群目标是什么")
        assert.deepEqual(host.threadContexts.groupBackground(task), background)
        return { state: "completed", result: "已收到群内提问" }
      }
    })
  })
  const client: ImGatewayWsClient = new ImGatewayWsClient({
    url: () => base.replace("http:", "ws:") + "/ws/desktop",
    token: () => "local-test-identity-only",
    appVersion: "local-group-creation",
    onRemoteEvent: () => assert.fail("unexpected non-Bot event"),
    onBotEvent: (event) => service.receive(event),
    isProactiveRouteConfirmed: (key, owner) => service.isRouteConfirmed(key, owner)
  })
  const service = new BotImChannelService(
    client,
    "local-test",
    () => host,
    (error) => errors.push(error),
    () => false
  )
  try {
    service.start()
    client.start()
    await wait(() => client.supportsBotChannel(), "Bot protocol")
    assert.equal(client.getStatus().principalId, "local-bot-owner")
    assert(client.supportsGroupCreation(), "local gateway needs bot-group-create-v1")
    const groupName = "协作群-" + randomUUID()
    const openingMessage = defaultZhaohuOpening(bot.name, background.title, "product_mode")
    const request = parseCreateZhaohuGroup({
      botId: bot.id,
      operationId: randomUUID(),
      expectedScope: "local-test",
      groupName,
      members,
      selection: { mode: "independent" },
      businessContext: background,
      openingMessage
    })
    const created = await service.createGroup(request)
    assert.equal(created.status, "connected", JSON.stringify(created))
    assert.equal(created.message, undefined)
    assert.equal((await service.createGroup(request)).status, "failed")
    const matches = (await platform("groups")).filter(
      (g: { groupname: string }) => g.groupname === groupName
    )
    assert.equal(matches.length, 1)
    const [group] = matches
    assert.equal(group.creatorOpenId, "local-owner-open")
    assert.deepEqual(group.userList.map((m: { openid: string }) => m.openid).sort(), [
      "local-bot-robot-open",
      "local-member-open",
      "local-owner-open"
    ])
    const messages = async () =>
      (await platform("messages")).filter(
        (m: { groupOpenId: string }) => m.groupOpenId === group.groupOpenId
      )
    await wait(async () => (await messages()).length > 0, "welcome")
    const [greeting] = await messages()
    assert.deepEqual(greeting.content, [{ type: "mdContainer", content: openingMessage }])
    assert.equal(greeting.fromId, "local-bot-robot-open")
    assert.equal(runs, 0)
    assert.equal(
      host.imGateway.groupConversations().find((c) => c.id === created.conversationId)?.title,
      groupName
    )
    const response = await fetch(base + "/api/v1/platform/zhaohu/bot/callback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        msgId: randomUUID(),
        msgType: "at",
        timestamp: Date.now(),
        fromId: "local-member-open",
        toId: "local-bot-robot-open",
        groupName,
        groupOpenId: group.groupOpenId,
        msgContent: "本群目标是什么"
      })
    })
    assert.equal(response.status, 200)
    await wait(async () => (await messages()).length >= 2, "reply")
    assert.deepEqual(
      (await messages()).map((m: { content: unknown }) => m.content),
      [greeting.content, [{ type: "mdContainer", content: "已收到群内提问" }]]
    )
    assert.equal(runs, 1)
    await wait(() => host.imGateway.active().length === 0, "acknowledgement")
    assert.deepEqual(errors, [])
    console.log(
      "PASS: group creation, deduplication, verified members, welcome, group-only background and reply"
    )
  } finally {
    service.stop()
    client.stop()
    await host.stop()
    db.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
