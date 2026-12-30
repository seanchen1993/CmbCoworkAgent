import { invitedMemberRef } from "../src/main/services/im/group-member-ref"
import { BOT_GROUP_MENTIONS_EXTENSION, validMentionRefs } from "../src/shared/bots/im-mentions"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { WebSocketServer, type WebSocket } from "ws"
import { MockImGateway } from "../src/main/services/im/mock-gateway"
import { assertRemoteImReplyV1 } from "../src/shared/im-gateway-contract"
import { BOT_IM_FILE_EXTENSION, BOT_IM_FILE_MAX_BYTES, BOT_IM_FILE_CHUNK_BYTES, type BotImFileCommand } from "../src/shared/bots/im-file"
import { BOT_IM_EXTENSION, type BotImBinding, type BotImCommand } from "../src/shared/bots/im-channel"
import { BOT_GROUP_CREATE_EXTENSION, GROUP_OPEN_ID, MAX_GROUP_INVITEES } from "../src/shared/bots/im-create-group"
import { DIRECTORY_PAGE_SIZE, USER_DIRECTORY_PATH, validDirectoryKey } from "../src/shared/user-directory"
import { getCmbCoworkAgentDataRoot } from "../src/main/app-data-root"

const principal = "zhaohu-dev-owner"
const validName = (s: unknown): s is string =>
  typeof s === "string" && !!s.trim() && s.length <= 100 && !/\p{Cc}/u.test(s)

// Synthetic identities only. This HTTP endpoint stays available without a WebSocket.
const directory = Array.from({ length: 32 }, (_, index) => {
  const n = index + 1
  const orgName = ["产品体验组", "应用研发组", "数据分析组"][index % 3]
  return {
    userName: ["林夏", "陈晓", "陈晓", "许言", "测试群主", "模拟机器人"][index] ?? "测试成员" + n,
    employeeId: String(81000000 + n), ystId: String(100000 + n),
    openId: "dev-employee-" + n, orgName, pathName: "模拟招乎/协作中心/" + orgName,
    ...(n === 5 ? { isSelf: true } : n === 6 ? { isRobot: true } : {})
  }
})

/** Development process only. The Electron desktop still speaks its normal gateway protocol. */
export async function startDevZhaohu(root: string) {
  mkdirSync(root, { recursive: true })
  const db = new DatabaseSync(join(root, "simulated-zhaohu.sqlite"))
  db.exec(`CREATE TABLE IF NOT EXISTS bindings(seq INTEGER PRIMARY KEY, operation TEXT UNIQUE, id TEXT UNIQUE, bot TEXT, data TEXT);
    CREATE INDEX IF NOT EXISTS bindings_bot ON bindings(bot,seq);
    CREATE TABLE IF NOT EXISTS group_members(binding TEXT, ref TEXT, name TEXT, PRIMARY KEY(binding,ref));
    CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY, room TEXT, sender TEXT, text TEXT, receipt TEXT UNIQUE);
    CREATE TABLE IF NOT EXISTS files(receipt TEXT PRIMARY KEY, room TEXT NOT NULL, name TEXT NOT NULL, bytes BLOB NOT NULL);
    CREATE INDEX IF NOT EXISTS messages_room ON messages(room,seq);`)
  // A simulated room survives disconnection and may be bound again. Only load
  // room names and keys from this profile, never copy private member identities.
  const rooms = new Map([
    ["payments", "支付协作群 · 模拟"],
    ["operations", "运营协作群 · 模拟"],
    ["dm", "本人私聊"]
  ])
  for (const row of db.prepare(
    "SELECT json_extract(data,'$.conversationKey') AS room, json_extract(data,'$.peerLabel') AS name " +
    "FROM bindings WHERE json_extract(data,'$.conversationKey') GLOB 'dev-group-*' ORDER BY seq"
  ).iterate()) {
    if (typeof row.room === "string" && validName(row.name)) rooms.set(row.room, row.name)
  }
  const key = randomBytes(24).toString("hex")
  const token = randomBytes(24).toString("hex")
  const leases = new MockImGateway()
  const routes = new Map<string, BotImBinding>()
  const redeliveries = new Map<string, ReturnType<typeof setTimeout>>()
  let active: { peer: WebSocket; sessionId: string } | undefined
  const connections = new WebSocketServer({ noServer: true, maxPayload: 65536 })
  const decode = (row: { data?: unknown } | undefined): BotImBinding | undefined =>
    row && JSON.parse(String(row.data))
  const lookup = (id: string) => decode(db.prepare("SELECT data FROM bindings WHERE id=?").get(id))
  const byRoom = (room: string) =>
    decode(
      db
        .prepare(
          "SELECT data FROM bindings WHERE json_extract(data,'$.conversationKey')=? AND json_extract(data,'$.state')='active'"
        )
        .get(room)
    )
  const save = (b: BotImBinding) =>
    db.prepare("UPDATE bindings SET data=? WHERE id=?").run(JSON.stringify(b), b.id)
  function bindingCommand(c: BotImCommand, op: string) {
    if (c.action === "list") {
      const rows = db
        .prepare("SELECT seq,data FROM bindings WHERE bot=? AND seq<? ORDER BY seq DESC LIMIT 41")
        .all(c.botId, c.before ? Number(c.before) : Number.MAX_SAFE_INTEGER)
      return {
        items: rows.slice(0, 40).map((r) => decode(r)),
        before: rows.length > 40 ? String(rows[39].seq) : null
      }
    }
    if (c.action === "create") {
      if (c.provision !== undefined && (c.provision !== true || c.kind !== "group"))
        throw new Error("仅群聊支持自动接入")
      const prior = decode(db.prepare("SELECT data FROM bindings WHERE operation=?").get(op))
      if (prior) {
        if (prior.botId !== c.botId || prior.kind !== c.kind || prior.label !== c.label ||
            (prior.state === "pending" && (prior.instruction === undefined) !== Boolean(c.provision)))
          throw new Error("绑定请求与原操作不一致")
        return prior
      }
      const b: BotImBinding = {
        id: randomUUID(),
        kind: c.kind,
        botId: c.botId,
        label: c.label,
        version: 1,
        state: "pending",
        conversationKey: null,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 600000).toISOString(),
        ...(c.provision ? {} : { instruction: "/绑定Bot " + randomBytes(18).toString("base64url") })
      }
      db.prepare("INSERT INTO bindings(operation,id,bot,data) VALUES(?,?,?,?)").run(
        op,
        b.id,
        b.botId,
        JSON.stringify(b)
      )
      return b
    }
    const b = lookup(c.bindingId)
    if (c.action === "create_group") {
      // Only a fresh, code-less group reservation can be activated this way.
      if (!b || b.kind !== "group" || b.instruction !== undefined || b.state !== "pending" ||
          b.version !== c.expectedVersion || Date.parse(b.expiresAt) <= Date.now())
        throw new Error("建群请求已失效")
      if (!validName(c.groupName) || !Array.isArray(c.members) || c.members.length > MAX_GROUP_INVITEES ||
          c.members.some(m => typeof m?.openId !== "string" || !GROUP_OPEN_ID.test(m.openId) || !validName(m.name)))
        throw new Error("请检查群名称及成员信息")
      const room = "dev-group-" + b.id
      const name = c.groupName.trim()
      const group: BotImBinding = { ...b, state: "active", conversationKey: room, peerLabel: name }
      // Only opaque group references are retained for local member search.
      const add = db.prepare("INSERT OR IGNORE INTO group_members(binding,ref,name) VALUES(?,?,?)")
      db.exec("BEGIN")
      try {
        for (const person of c.members)
          add.run(group.id, invitedMemberRef(group.id, person.openId), person.name)
        save(group)
        db.exec("COMMIT")
      } catch (error) {
        db.exec("ROLLBACK")
        throw error
      }
      rooms.set(room, name)
      return group
    }
    if (c.action !== "revoke" || !b) throw new Error("绑定不存在")
    if (b.state === "revoked" && b.version === c.expectedVersion + 1) return b
    if (b.version !== c.expectedVersion) throw new Error("绑定已变更")
    delete b.instruction
    b.state = "revoked"
    b.version++
    save(b)
    return b
  }
  function roster(binding: BotImBinding) {
    const owner = { memberRef: invitedMemberRef(binding.id, principal), name: "测试群主", role: "owner" }
    const people = db.prepare("SELECT ref,name FROM group_members WHERE binding=? ORDER BY rowid").all(binding.id)
    return [owner, ...people.map(row => ({ memberRef: String(row.ref), name: String(row.name), role: "member" }))]
  }
  function send(peer: WebSocket, type: string, payload: unknown, commandId?: string) {
    peer.send(
      JSON.stringify({
        schemaVersion: 1,
        type,
        messageId: randomUUID(),
        commandId,
        sentAt: new Date().toISOString(),
        payload
      })
    )
  }
  function flushInbound() {
    if (!active) return
    for (const event of leases.takeDeliveries(active.sessionId)) {
      const b = routes.get(event.eventId)
      if (!b || byRoom(event.conversationKey)?.id !== b.id) {
        routes.delete(event.eventId)
        leases.acknowledge(active.sessionId, {
          eventId: event.eventId,
          leaseId: event.lease.id,
          type: "received"
        })
        continue
      }
      send(active.peer, "BOT_EVENT", {
        event,
        route: {
          bindingId: b.id,
          kind: b.kind,
          botId: b.botId,
          label: b.label,
          version: b.version,
          senderId: b.kind === "group" ? invitedMemberRef(b.id, principal) : principal
        }
      })
    }
  }
  function fromMember(room: string, text: string) {
    if (!active) throw new Error("请先打开开发版 App 并连接招乎")
    if (text.startsWith("/绑定Bot ")) {
      const b = decode(
        db.prepare("SELECT data FROM bindings WHERE json_extract(data,'$.instruction')=?").get(text)
      )
      if (!b || b.state !== "pending" || Date.parse(b.expiresAt) <= Date.now())
        throw new Error("指令已失效，请在 App 重新生成")
      if ((room === "dm") !== (b.kind === "dm")) throw new Error("请选择指令对应的私聊或群聊")
      const previous = byRoom(room)
      const notice = previous
        ? `已从「${previous.label}」切换为「${b.label}」。`
        : `已接入「${b.label}」。`
      db.exec("BEGIN")
      try {
        if (previous) save({ ...previous, state: "revoked", version: previous.version + 1 })
        delete b.instruction
        save({
          ...b,
          conversationKey: room,
          peerLabel: rooms.get(room),
          state: "active"
        })
        db.prepare("INSERT INTO messages(room,sender,text) VALUES(?,?,?)").run(room, "招乎", notice)
        db.exec("COMMIT")
      } catch (e) {
        db.exec("ROLLBACK")
        throw e
      }
      return
    }
    const b = byRoom(room)
    if (!b) throw new Error("请先粘贴 App 的接入指令")
    const incoming = leases.ingestText({
      platformMessageId: randomUUID(),
      principalId: principal,
      conversationKey: room,
      text
    })
    if (!incoming.event) throw new Error("App 尚未连接")
    routes.set(incoming.event.eventId, b)
    db.prepare("INSERT INTO messages(room,sender,text) VALUES(?,?,?)").run(
      room,
      room === "dm" ? "本人" : "群成员",
      text
    )
    flushInbound()
  }
  connections.on("connection", (peer) => {
    let canCreateGroup = false
    if (active) active.peer.terminate()
    const { session } = leases.connectSession({ principalId: principal })
    active = { peer, sessionId: session.sessionId }
    // The desktop negotiates sequential chunks. Drop unfinished transfers on disconnect.
    const uploads = new Map<string, { begin: Extract<BotImFileCommand, {action:"begin"}>; bindingId: string; chunks: Buffer[]; size: number }>()
    function fileCommand(c: BotImFileCommand) {
      if (c.action === "begin") {
        const binding = byRoom(c.conversationKey)
        if (!binding || !Number.isSafeInteger(c.size) || c.size < 0 || c.size > BOT_IM_FILE_MAX_BYTES ||
            !/^[a-f0-9]{64}$/.test(c.sha256) || !c.name || c.name.length > 512) throw Error("文件信息无效")
        if (db.prepare("SELECT 1 FROM files WHERE room=? AND receipt=?").get(c.conversationKey, c.deliveryId))
          return { state: "accepted" }
        if (uploads.size >= 4) throw Error("同时发送的文件过多")
        const uploadId = randomUUID()
        uploads.set(uploadId, {begin:c, bindingId:binding.id, chunks:[], size:0})
        return { state:"uploading", uploadId, offset:0 }
      }
      if (c.action === "status") throw Error("未启用文件状态查询")
      const upload = uploads.get(c.uploadId)
      if (!upload) throw Error("文件上传已过期")
      const {begin} = upload
      if (c.action === "abort") { uploads.delete(c.uploadId); return {state:"aborted"} }
      if (byRoom(begin.conversationKey)?.id !== upload.bindingId) throw Error("群连接已变化")
      if (c.action === "chunk") {
        const chunk = Buffer.from(c.data, "base64")
        if (c.offset !== upload.size || !chunk.length || chunk.length > BOT_IM_FILE_CHUNK_BYTES ||
            upload.size + chunk.length > begin.size) throw Error("文件分块无效")
        upload.chunks.push(chunk)
        upload.size += chunk.length
        return {state:"uploading", uploadId:c.uploadId, offset:upload.size}
      }
      uploads.delete(c.uploadId)
      const bytes = Buffer.concat(upload.chunks)
      if (bytes.length !== begin.size || createHash("sha256").update(bytes).digest("hex") !== begin.sha256)
        throw Error("文件校验失败")
      db.exec("BEGIN")
      try {
        db.prepare("INSERT OR IGNORE INTO files VALUES(?,?,?,?)").run(begin.deliveryId, begin.conversationKey, begin.name, bytes)
        db.prepare("INSERT OR IGNORE INTO messages(room,sender,text,receipt) VALUES(?,?,?,?)").run(begin.conversationKey, "Bot", begin.name, begin.deliveryId)
        db.exec("COMMIT")
      } catch (e) { db.exec("ROLLBACK"); throw e }
      return {state:"accepted"}
    }
    peer.on("close", () => {
      uploads.clear()
      leases.disconnectSession(session.sessionId)
      if (active?.peer === peer) active = undefined
    })
    peer.on("message", (raw) => {
      if (active?.peer !== peer) return
      let commandId: string | undefined
      try {
        const frame = JSON.parse(String(raw)),
          p = frame.payload
        commandId = frame.commandId
        const result = (type: string, body: unknown) => send(peer, type, body, commandId)
        switch (frame.type) {
          case "HELLO":
            canCreateGroup = Array.isArray(p.protocolExtensions) && p.protocolExtensions.includes(BOT_IM_EXTENSION)
              && p.protocolExtensions.includes(BOT_GROUP_CREATE_EXTENSION)
            return result("WELCOME", {
              sessionId: session.sessionId,
              principalId: principal,
              serverTime: new Date().toISOString(),
              heartbeatIntervalSeconds: 30,
              protocolExtensions: [BOT_IM_EXTENSION, "markdown-reply-v1", BOT_IM_FILE_EXTENSION,
                ...(p.protocolExtensions?.includes(BOT_GROUP_MENTIONS_EXTENSION) ? [BOT_GROUP_MENTIONS_EXTENSION] : []),
                ...(canCreateGroup ? [BOT_GROUP_CREATE_EXTENSION] : [])]
            })
          case "SYNC_REQUEST":
            result("SYNC_STATE", { routes: [] })
            return flushInbound()
          case "BOT_GROUP_MEMBER_SEARCH": {
            const binding = lookup(p.bindingId)
            if (binding?.kind !== "group" || binding.state !== "active" || binding.version !== p.expectedVersion ||
                typeof p.keyword !== "string" || !Number.isSafeInteger(p.offset) || p.offset < 0)
              throw new Error("群聊或成员查询条件无效")
            const matches = roster(binding).filter(person => person.name.toLowerCase().includes(p.keyword.trim().toLowerCase()))
            return result("BOT_GROUP_MEMBER_SEARCH_RESULT", {
              schemaVersion: 1, members: matches.slice(p.offset, p.offset + 20), hasMore: p.offset + 20 < matches.length
            })
          }
          case "BOT_BINDING_COMMAND":
            if (!canCreateGroup && (p.action === "create_group" || p.provision !== undefined))
              return result("ERROR", { reasonCode: "BOT_GROUP_CREATE_DISABLED", message: "未协商建群能力" })
            return result("BOT_BINDING_RESULT", bindingCommand(p, frame.commandId))
          case "BOT_FILE_COMMAND": return result("BOT_FILE_RESULT", fileCommand(p))
          case "EVENT_ACK":
            leases.acknowledge(session.sessionId, p)
            clearTimeout(redeliveries.get(p.eventId))
            redeliveries.delete(p.eventId)
            if (p.type === "busy" && routes.has(p.eventId)) {
              const id: string = p.eventId
              const retry = setTimeout(() => {
                redeliveries.delete(id)
                if (active?.peer !== peer || !routes.has(id)) return
                leases.redeliver(id)
                flushInbound()
              }, 1000)
              redeliveries.set(id, retry)
            }
            if (["completed", "failed", "rejected"].includes(p.type)) routes.delete(p.eventId)
            return flushInbound()
          case "EXECUTION_PERMIT_ACQUIRE":
          case "EXECUTION_PERMIT_RENEW": {
            const args = {
              eventId: p.eventId,
              sessionId: session.sessionId,
              leaseId: p.lastLeaseId
            }
            const permit =
              frame.type === "EXECUTION_PERMIT_ACQUIRE"
                ? leases.acquirePermit(args)
                : leases.renewPermit(args)
            if (permit.status === "granted") {
              clearTimeout(redeliveries.get(p.eventId))
              redeliveries.delete(p.eventId)
            }
            return result("PERMIT_RESULT", { ...permit, status: permit.status.toUpperCase() })
          }
          case "REMOTE_REPLY": {
            assertRemoteImReplyV1(p)
            const binding = byRoom(p.conversationKey)
            if (!binding) throw new Error("这个会话尚未绑定 Bot")
            const refs = p.message.mentionMemberRefs
            let text = p.message.content
            if (refs) {
              const members = new Map(roster(binding).map(member => [member.memberRef, member.name]))
              if (binding.kind !== "group" || !validMentionRefs(refs) || refs.some(ref => !members.has(ref)))
                return result("ERROR", { reasonCode: "GROUP_MEMBER_NOT_FOUND", message: "成员已变化" })
              text += " " + refs.map(ref => "@" + members.get(ref)).join(" ")
            }
            db.prepare(
              "INSERT OR IGNORE INTO messages(room,sender,text,receipt) VALUES(?,?,?,?)"
            ).run(p.conversationKey, "Bot", text, p.idempotencyKey)
            return result("REPLY_ACCEPTED", {
              deliveryId: p.deliveryId,
              idempotencyKey: p.idempotencyKey,
              segmentIndex: p.segment.index,
              state: "ACCEPTED"
            })
          }
        }
      } catch (e) {
        send(
          peer,
          "ERROR",
          { reasonCode: "INVALID_PAYLOAD", message: e instanceof Error ? e.message : "无效请求" },
          commandId
        )
      }
    })
  })
  const page = readFileSync(join(process.cwd(), "scripts/dev-zhaohu.html"))
  let origin = ""
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("Referrer-Policy", "no-referrer")
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("X-Frame-Options", "DENY")
    if (!origin || req.headers.host !== new URL(origin).host) {
      res.writeHead(403).end()
      return
    }
    const url = new URL(req.url || "/", origin),
      base = "/" + key + "/"
    if (url.pathname === USER_DIRECTORY_PATH) {
      if (req.method !== "POST" || req.headers.authorization !== "Bearer " + token) {
        res.writeHead(401).end()
        return
      }
      try {
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size > 4096) throw new Error()
          chunks.push(chunk)
        }
        const form = await new Response(Buffer.concat(chunks), {
          headers: { "Content-Type": req.headers["content-type"] ?? "" }
        }).formData()
        const term = form.get("key")
        if (typeof term !== "string" || !validDirectoryKey(term.trim())) throw new Error()
        const exact = directory.filter(user => user.ystId === term.trim() || user.employeeId === term.trim())
        const matches = exact.length ? exact : directory.filter(user =>
          [user.userName, user.ystId, user.employeeId].some(s => s.includes(term.trim())))
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          success: true, code: "success", result: "操作成功",
          data: matches.slice(0, DIRECTORY_PAGE_SIZE), hasMore: matches.length > DIRECTORY_PAGE_SIZE
        }))
      } catch {
        res.writeHead(400).end()
      }
      return
    }
    if (!url.pathname.startsWith(base)) {
      res.writeHead(404).end()
      return
    }
    if (req.method === "GET" && url.pathname === base) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page)
      return
    }
    if (req.method === "GET" && url.pathname === base + "rooms") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify([...rooms]))
      return
    }
    const room = url.searchParams.get("room") || ""
    if (req.method === "GET" && rooms.has(room) && url.pathname === base + "file") {
      const file = db.prepare("SELECT name,bytes FROM files WHERE room=? AND receipt=?").get(room, url.searchParams.get("id"))
      if (!(file?.bytes instanceof Uint8Array)) { res.writeHead(404).end(); return }
      res.writeHead(200, { "Content-Type":"application/octet-stream",
        "Content-Disposition":"attachment; filename*=UTF-8''" + encodeURIComponent(String(file.name)).replace(/'/g, "%27") }).end(file.bytes)
      return
    }
    if (!rooms.has(room) || url.pathname !== base + "messages") {
      res.writeHead(404).end()
      return
    }
    try {
      if (req.method === "POST") {
        if (
          req.headers.origin !== origin ||
          req.headers["content-type"] !== "text/plain;charset=UTF-8"
        ) {
          res.writeHead(403).end()
          return
        }
        let bytes = 0
        const chunks: Buffer[] = []
        for await (const chunk of req) {
          bytes += chunk.length
          if (bytes > 16000) throw new Error("消息过长")
          chunks.push(chunk)
        }
        const body = Buffer.concat(chunks).toString().trim()
        if (!body) throw new Error("请输入消息")
        fromMember(room, body)
      } else if (req.method !== "GET") {
        res.writeHead(405).end()
        return
      }
      const messages = db
        .prepare("SELECT m.sender,m.text,f.receipt AS fileId FROM messages m LEFT JOIN files f ON f.receipt=m.receipt AND f.room=m.room WHERE m.room=? ORDER BY m.seq DESC LIMIT 100")
        .all(room)
        .map(({fileId,...message}) => fileId ? {...message,fileId} : message)
        .reverse()
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ connected: !!active, bot: byRoom(room)?.label, roomCount: rooms.size, messages }))
    } catch (e) {
      res.writeHead(400).end(e instanceof Error ? e.message : "发送失败")
    }
  })
  server.on("upgrade", (req, socket, head) => {
    if (
      req.url !== "/ws" ||
      req.headers.origin ||
      req.headers.authorization !== "Bearer " + token
    ) {
      socket.destroy()
      return
    }
    connections.handleUpgrade(req, socket, head, (peer) => connections.emit("connection", peer))
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error) => {
      db.close()
      reject(error)
    })
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (!address || typeof address !== "object") throw new Error("模拟招乎启动失败")
  origin = "http://127.0.0.1:" + address.port
  return {
    port: address.port,
    token,
    url: origin + "/" + key + "/",
    close() {
      for (const timer of redeliveries.values()) clearTimeout(timer)
      for (const peer of connections.clients) peer.terminate()
      connections.close()
      server.close()
      db.close()
    }
  }
}

export async function configureDevZhaohu(vite: import("vite").ViteDevServer) {
  const root = getCmbCoworkAgentDataRoot() + "-zhaohu-dev"
  const mock = await startDevZhaohu(root)
  const environment = {
    CMB_DEV_ZHAOHU_PORT: String(mock.port),
    CMB_DEV_ZHAOHU_TOKEN: mock.token,
    CMB_DEV_ZHAOHU_PAGE: mock.url
  }
  const previous = Object.keys(environment).map((key) => [key, process.env[key]] as const)
  Object.assign(process.env, environment)
  vite.config.logger.info("模拟招乎已启动，可从 Bot 的「招乎接入」打开。")
  vite.httpServer?.once("close", () => {
    mock.close()
    if (process.env.CMB_DEV_ZHAOHU_PORT !== String(mock.port)) return
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}
