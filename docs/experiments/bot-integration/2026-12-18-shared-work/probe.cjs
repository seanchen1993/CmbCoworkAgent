// Run from the repository root. All operations use a disposable Bot profile.
const fs = require("node:fs")
const { join } = require("node:path")
const { tmpdir } = require("node:os")
const { createHash, randomUUID } = require("node:crypto")
const { execFileSync } = require("node:child_process")
const { DatabaseSync } = require("node:sqlite")
const { createServer } = require("node:http")
const { pipeline } = require("node:stream/promises")
const { Readable } = require("node:stream")
const assert = require("node:assert/strict")
const { _electron } = require("playwright")
const { NativeSqliteAdapter } = require("../../../../src/main/db/native-sqlite-adapter.ts")
const { BotStore } = require("../../../../src/main/bots/store.ts")
const { botTestAppOutput } = require("../../../../tests/support/bot-test-app.ts")
const { selectedBotRoutingModel } = require("../../../../tests/support/bot-routing-model.ts")

const scenario = process.argv[3]
const inputs = {
  goal: "核对演练清单：甲批17件、乙批26件。用一句话给出算式和总数，提交审核。不读写文件，不发群。",
  main: "请马上把更正转达给引用的原任务，让它按新数据重新核对并提交审核，不新建任务。乙批应为28件。",
  direct:
    scenario === "merge"
      ? "补充更正：甲批改为19件，乙批采用主对话最新更正。请按最新数字合计并提交审核。"
      : "最后更正：乙批是32件，替代之前乙批的所有数量，甲批保持17。请按新数字合计并提交审核。",
  expected: scenario === "merge" ? 47 : 49
}
assert(process.argv[2] === "--live" && ["merge", "override", "late"].includes(scenario))
const out = botTestAppOutput()
const hash = (x) => createHash("sha256").update(x).digest("hex")
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim()
const now = () => new Date().toISOString()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const secret = randomUUID()
const archive = join(__dirname, now().replace(/[^0-9TZ]/g, "") + "-" + randomUUID().slice(0, 8))
fs.mkdirSync(archive)
const root = fs.mkdtempSync(join(tmpdir(), "bot-receipt-"))
const home = join(root, "profile")
const dbFile = join(home, "bots", "control.sqlite")
const report = {
  start: now(),
  scenario,
  inputs,
  branch: git("branch", "--show-current"),
  head: git("rev-parse", "HEAD"),
  platform: process.platform,
  arch: process.arch,
  node: process.version,
  electron: require("electron/package.json").version,
  main: hash(fs.readFileSync(join(out, "main/index.js"))),
  runner: hash(fs.readFileSync(__filename)),
  srcDiff: hash(execFileSync("git", ["diff", "HEAD", "--", "src"])),
  titleHelper: hash(fs.readFileSync("src/shared/message-title.ts")),
  policy: hash(fs.readFileSync("src/main/bots/work-update-policy.ts")),
  requests: [],
  exitCode: null
}
const save = () => fs.writeFileSync(join(archive, "record.json"), JSON.stringify(report, null, 2) + "\n")
console.log("Run", archive.split("/").at(-1))
save()
let model,
  app,
  page,
  bot,
  work,
  transportFailed = false

const requestLimit = 12
const events = []
function mark(name) {
  events.push({ name, at: now() })
  report.events = events
  save()
}
const held = new Set(["worker", ...(scenario === "late" ? ["parent"] : [])])
// Only delay delivery of the first response. Do not alter requests or model output.
const relay = createServer(async (req, res) => {
  if (
    req.method !== "POST" ||
    req.url !== "/v1/chat/completions" ||
    req.headers.authorization !== "Bearer " + secret ||
    transportFailed ||
    report.requests.length >= requestLimit
  )
    return res.writeHead(403).end()
  try {
    const parts = []
    for await (const chunk of req) parts.push(chunk)
    const data = Buffer.concat(parts)
    const body = JSON.parse(data)
    assert.equal(body.model, model.model)
    const tools = body.tools?.map((t) => t.function.name) ?? []
    const role = tools.includes("bot_work_update")
      ? "worker"
      : body.messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("马上把更正转达"))
        ? "parent"
        : "other"
    const rec = {
      role,
      at: now(),
      http: null,
      tools: hash(JSON.stringify(tools)),
      input: hash(data),
      hasUpdate: tools.includes("bot_work_update"),
      hasSend: tools.includes("bot_work_send")
    }
    // Only classify synthetic user inputs. Never save provider payloads.
    rec.userTurns = body.messages
      .filter((m) => m.role === "user")
      .map((m) => {
        const t = JSON.stringify(m.content)
        return [
          "甲批17件",
          "乙批26件",
          "甲批改为19件",
          "乙批应为28件",
          "乙批是32件",
          "提交审核",
          "Host-linked",
          "已在任务中"
        ].filter((s) => t.includes(s))
      })
    report.requests.push(rec)
    save()
    const response = await fetch(model.baseUrl.replace(/\/+$/, "") + "/chat/completions", {
      method: "POST",
      body: data,
      headers: { "Content-Type": "application/json", authorization: "Bearer " + model.apiKey },
      redirect: "error",
      signal: AbortSignal.timeout(75000)
    })
    rec.http = response.status
    if (!response.ok) {
      transportFailed = true
      rec.failure = "http"
    }
    save()
    const start = Date.now()
    while (held.has(role) && !transportFailed && Date.now() - start < 30000) await sleep(70)
    rec.released = now()
    save()
    res.writeHead(response.status, { "content-type": response.headers.get("content-type") ?? "text/event-stream" })
    await pipeline(Readable.fromWeb(response.body), res)
    rec.done = now()
    save()
  } catch (e) {
    if (res.destroyed) {
      mark("client_closed")
      return
    }
    report.transport = e.cause?.code ?? e.code ?? "relay"
    transportFailed = true
    if (!res.headersSent) res.writeHead(400)
    res.end()
    save()
  }
})
async function boot() {
  const entry = join(root, "hidden.cjs")
  fs.writeFileSync(
    entry,
    [
      'const {app}=require("electron")',
      'if(process.platform==="darwin"){app.setActivationPolicy("prohibited");app.dock.show=()=>Promise.resolve()}',
      "app.focus=()=>{}",
      'app.on("browser-window-created",(_,w)=>{w.setFocusable(false);w.setIgnoreMouseEvents(true);w.setOpacity(0);w.webContents.setBackgroundThrottling(false);w.show=w.showInactive=w.focus=w.moveTop=()=>{};w.hide();w.on("show",()=>w.hide())})',
      "require(" + JSON.stringify(join(out, "main/index.js")) + ")"
    ].join("\n")
  )
  app = await _electron.launch({
    executablePath: require("electron"),
    args: [
      "--use-mock-keychain",
      "--disable-renderer-backgrounding",
      entry,
      "--user-data-dir=" + join(root, "electron")
    ],
    env: {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      CMB_COWORK_AGENT_HOME: home,
      CMB_TASK_CARDS_MOCK: "1",
      CMB_E2E_DISABLE_GPU: "1",
      CMB_COWORK_TRACE_STORAGE_MODE: "plaintext",
      HTTP_PROXY: "http://127.0.0.1:9",
      HTTPS_PROXY: "http://127.0.0.1:9",
      NO_PROXY: "127.0.0.1,localhost",
      NODE_USE_ENV_PROXY: "1"
    }
  })
  await app.context().route(/^https?:/, (r) => r.abort())
  page = await app.firstWindow()
  await page.getByText("新任务", { exact: true }).first().waitFor({ timeout: 32000 })
  assert(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every((w) => !w.isVisible() && !w.isFocusable())
    )
  )
}
const snapshot = async () =>
  page.evaluate(
    async ({ botId, id }) => {
      const a = window.api.bots
      const snap = await a.snapshot()
      const tasks = snap.tasks.filter((t) => t.botId === botId)
      const work = await a.works.get(botId, id)
      return {
        tasks: tasks.map((t) => ({
          origin: t.origin.kind,
          dispatch: t.origin.dispatch,
          state: t.state,
          work: t.workId === id,
          joined: !!t.injectedInto,
          nums: (t.result ?? "").match(/[0-9]+/g)?.slice(0, 18)
        })),
        works: (await a.works.list(botId)).items.length,
        controlled: !!work.userControl,
        status: work.boardStatus,
        summary: (work.reviewInfo?.summary ?? "").match(/[0-9]+/g),
        published: !!work.resultPublicationId
      }
    },
    { botId: bot.id, id: work.id }
  )
async function until(fn, ms, label) {
  const start = Date.now()
  while (Date.now() - start < ms) {
    if (transportFailed) throw Error("transport")
    if (await fn()) return true
    await sleep(150)
  }
  mark(label + "_timeout")
  return false
}
async function run() {
  model = await selectedBotRoutingModel()
  assert.equal(new URL(model.baseUrl).protocol, "https:")
  report.model = model.model
  await new Promise((resolve, reject) => relay.once("error", reject).listen(0, "127.0.0.1", resolve))
  await boot()
  await page.evaluate(
    async (cfg) => {
      await window.api.models.setCustomConfig(cfg)
      await window.api.models.setDefault("custom:trial")
    },
    {
      id: "trial",
      name: "回归模型",
      model: model.model,
      baseUrl: "http://127.0.0.1:" + relay.address().port + "/v1",
      apiKey: secret,
      maxTokens: 64000,
      maxOutputTokens: 2048
    }
  )
  await app.close()
  app = undefined

  const db = new DatabaseSync(dbFile)
  try {
    const store = new BotStore(new NativeSqliteAdapter(db))
    bot = store.create({
      name: "演练助手",
      color: "#168e87",
      instructions: "简洁核对清单。",
      modelRef: "custom:trial",
      memoryMode: "disabled"
    })
    const intro = store.introduce(bot.id)
    if (intro) {
      store.transition(intro.id, "running")
      store.transition(intro.id, "completed")
    }
  } finally {
    db.close()
  }
  await boot()
  work = await page.evaluate(async (input) => (await window.api.bots.works.create(input)).work, {
    botId: bot.id,
    operationId: randomUUID(),
    title: "演练清单",
    goal: inputs.goal
  })
  mark("start")
  const ref = {
    botId: bot.id,
    workId: work.id,
    parentThreadId: work.parentThreadId,
    threadId: work.threadId,
    title: work.title
  }
  const send = async (kind) => {
    const payload = {
      botId: bot.id,
      requestId: randomUUID(),
      message: inputs[kind],
      ...(kind === "main" ? { workReference: ref } : { workId: work.id })
    }
    await page.evaluate(async (p) => {
      await window.api.bots.send(p)
    }, payload)
    mark(kind)
  }
  if (!(await until(() => report.requests.some((r) => r.role === "worker"), 20000, "worker"))) throw Error("no_worker")
  if (scenario === "merge") await send("direct")
  await send("main")
  const parent = await until(() => report.requests.some((r) => r.role === "parent"), 10000, "parent")
  if (scenario === "late") {
    await send("direct")
    held.delete("worker")
    await sleep(350)
    held.delete("parent")
  } else {
    const forwarded = await until(
      async () => (await snapshot()).tasks.some((t) => t.dispatch === "follow_up"),
      14000,
      "forward"
    )
    if (forwarded) mark("forward")
    if (scenario === "override") await send("direct")
    held.delete("worker")
  }
  mark("released")
  let quiet = 0
  const settled = await until(
    async () => {
      const result = await snapshot()
      const busy = result.tasks.some((t) => ["queued", "running", "waiting_user"].includes(t.state))
      if (busy) quiet = 0
      else if (!quiet) quiet = Date.now()
      report.final = result
      return quiet && Date.now() - quiet > 1350
    },
    100000,
    "finish"
  )
  const actions = await page.evaluate(
    async (threads) => {
      const all = await Promise.all(threads.map((t) => window.api.threads.getMessages(t)))
      return all.map((ms) =>
        ms.flatMap((m) =>
          (m.tool_calls ?? []).map((c) => {
            const receipt = ms.find((r) => r.tool_call_id === c.id)
            const text = JSON.stringify(receipt?.content ?? "")
            const numbers = (value) =>
              String(value || "")
                .match(/(?:^|[^0-9])(17|19|26|28|32|43|45|47|49)(?![0-9])/g)
                ?.map((m) => m.slice(-2)) ?? []
            return {
              tool: c.name,
              summary: numbers(c.args?.summary),
              note: numbers(c.args?.message),
              status: c.args?.status,
              accepted: text.includes("bot-work-receipt"),
              stale: text.includes("WORK_INPUT_CHANGED"),
              error: receipt?.status === "error"
            }
          })
        )
      )
    },
    [bot.threadId, work.threadId]
  )
  report.actions = actions
  report.delivery = await page.evaluate(
    async ({ botId, id, threadId }) => {
      const api = window.api
      const receipt = (await api.bots.works.get(botId, id)).resultPublicationId
      const messages = await api.threads.getMessages(threadId)
      const sent = messages.filter((m) => m.role === "assistant" && m.id === receipt)
      const pubs = (await api.bots.snapshot()).tasks.filter(
        (t) =>
          t.origin.kind === "work_result" &&
          t.origin.workId === id &&
          t.origin.review?.phase === "publish" &&
          t.state === "completed"
      )
      const body = sent
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join(" ")
        .replace(/\[[^\]]*\]\([^)]+\)/g, "")
      return { messages: sent.length, published: pubs.length, numbers: body.match(/[0-9]+/g)?.slice(0, 18) ?? [] }
    },
    { botId: bot.id, id: work.id, threadId: bot.threadId }
  )
  mark("finish")
  const final = report.final
  const forwarded = final.tasks.some((t) => t.dispatch === "follow_up")
  const recorded = actions[0].some((a) => a.tool === "bot_work_send" && a.stale)
  report.pass = !!(
    settled &&
    parent &&
    final.works === 1 &&
    !final.controlled &&
    final.status === "in_review" &&
    final.summary?.includes(String(inputs.expected)) &&
    report.delivery.messages === 1 &&
    report.delivery.published === 1 &&
    report.delivery.numbers.includes(String(inputs.expected)) &&
    (scenario === "late" ? recorded && !forwarded : forwarded) &&
    final.tasks.some((t) => t.origin === "user" && t.work && t.joined) &&
    (scenario === "late" || final.tasks.some((t) => t.dispatch === "follow_up" && t.joined)) &&
    !final.tasks.some((t) => t.state === "failed")
  )
  console.log(
    JSON.stringify({ events: events.map((e) => e.name), actions, final, delivery: report.delivery, pass: report.pass })
  )
  if (!report.pass) throw Error("criteria")
}
run()
  .then(() => {
    report.exitCode = 0
  })
  .catch((e) => {
    report.exitCode = 1
    process.exitCode = 1
    report.failure = ["criteria", "transport", "no_worker"].includes(e.message) ? e.message : e.name
    report.where = String(e.stack).match(/probe\.cjs:\d+/)?.[0]
    console.error(
      report.failure,
      report.where,
      report.transport,
      report.requests.map((x) => x.http)
    )
  })
  .finally(async () => {
    held.clear()
    report.end = now()
    save()
    if (app) await app.close().catch(() => {})
    relay.closeAllConnections()
    relay.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
