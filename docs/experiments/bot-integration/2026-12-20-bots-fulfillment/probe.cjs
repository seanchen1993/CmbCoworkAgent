// Opt-in UI walk-through using disposable local inputs and one configured model.
const fs = require("node:fs"),
  path = require("node:path")
const { join } = path
const { tmpdir } = require("node:os")
const { createHash, randomUUID } = require("node:crypto")
const { execFileSync } = require("node:child_process")
const { createServer } = require("node:http")
const { createInterface } = require("node:readline")
const { pipeline } = require("node:stream/promises")
const { Readable } = require("node:stream")
const assert = require("node:assert/strict")
const use = require("node:module").createRequire(path.resolve("package.json"))
const { _electron } = use("playwright")
const { selectedBotRoutingModel } = use("./tests/support/bot-routing-model.ts")
const out = use("./tests/support/bot-test-app.ts").botTestAppOutput()
assert.equal(process.argv[2], "--live")
const csv =
  "订单号,商品,应发件数\nP101,手账,12\nP102,帆布袋,20\nP103,礼盒,9\nP104,徽章,15\nP105,立牌,6\n"
const shipments = [
  ["P101", 12],
  ["P102", 8],
  ["P104", 15],
  ["P102", 9],
  ["P105", 7],
  ["P106", 4]
]
const html = `<!DOCTYPE html><html lang="zh-CN"><meta charset="UTF-8"><title>仓库出库流水 · 冬日市集</title>
<style>body{background:#f5f7fa;color:#192637;font:17px system-ui;margin:0}main{max-width:760px;margin:5vh auto;padding:24px}
h1{font-size:27px;margin:0 0 10px}p{color:#426259}table{background:#fff;border-spacing:0;border:1px solid #dae1e2;border-radius:12px;width:100%;text-align:left}th,td{padding:10px 24px;border-bottom:1px solid #edf0f0}
th{color:#526771}td:last-child{font-weight:bold;color:#12695c}</style>
<main><h1>冬日市集 · 仓库出库流水</h1><p>午班　/　已出库　/　按单号汇总所有批次</p>
<table><tr><th>批次</th><th>订单号</th><th>出库件数</th></tr>
${shipments.map(([id, n], i) => "<tr><td>W0" + (i + 1) + "</td><td>" + id + "</td><td>" + n + "</td></tr>").join("")}</table></main></html>`
const now = () => new Date().toISOString()
const hash = (x) => createHash("sha256").update(x).digest("hex")
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim()
const id = now().replace(/[^0-9TZ]/g, "") + "-" + randomUUID().slice(0, 8)
const archive = join(__dirname, id)
const restart = process.env.BOT_TEST_JOURNEY
if (restart) assert(/^bot-journey-[a-zA-Z0-9]{6}$/.test(restart))
const root = restart ? join(tmpdir(), restart) : fs.mkdtempSync(join(tmpdir(), "bot-journey-"))
assert.equal(fs.realpathSync(root), join(fs.realpathSync(tmpdir()), path.basename(root)))
if (!restart) console.log("Temporary fixture:", path.basename(root))
const profile = join(root, "profile")
fs.mkdirSync(archive)
const input = join(root, "午班订单.csv")
if (restart) assert.equal(fs.readFileSync(input, "utf8"), csv)
else fs.writeFileSync(input, csv)
const secret = randomUUID()
const manifest = JSON.parse(fs.readFileSync(join(out, "bot-test-build.json")))
const report = {
  id,
  restart: !!restart,
  start: now(),
  build: manifest.builtAt,
  branch: git("branch", "--show-current"),
  head: git("rev-parse", "HEAD"),
  source: hash(execFileSync("git", ["diff", "HEAD", "--", "src"])),
  buildSources: hash(JSON.stringify(manifest.sourceAtBuild.files)),
  main: hash(fs.readFileSync(join(out, "main/index.js"))),
  renderer: hash(fs.readFileSync(join(out, "renderer/index.html"))),
  runner: hash(fs.readFileSync(__filename)),
  platform: process.platform,
  arch: process.arch,
  node: process.version,
  electron: use("electron/package.json").version,
  csv,
  shipments,
  expected: {
    ordered: 62,
    issued: 55,
    short: 12,
    over: 1,
    unmatched: 4,
    revision: { issued: 58, short: 9, over: 1, unmatched: 4 }
  },
  steps: [],
  requests: [],
  pageLoads: [],
  state: [],
  saves: [],
  errors: [],
  exitCode: null
}
let app,
  page,
  model,
  origin,
  phase = "boot",
  seq = 0,
  timer,
  pending = false,
  closed = false,
  transport = false
const clean = (v) =>
  String(v)
    .replaceAll(secret, "<token>")
    .replaceAll(model?.apiKey || secret, "<token>")
    .replaceAll(model?.baseUrl || secret, "<model>")
    .replaceAll(origin || secret, "<fixture>")
    .replaceAll(root, "<tmp>")
    .replaceAll(process.cwd(), "<app>")
    .replaceAll(process.env.HOME, "<home>")
    .replace(/\/(?:private\/)?(?:var\/folders|Users|tmp)\/[^\s"\u4e00-\u9fa5]*/g, "<path>")
    .replace(/https?:\/\/[^\s"'\]\)]+/g, "<url>")
const save = () =>
  fs.writeFileSync(join(archive, "record.json"), clean(JSON.stringify(report, null, 2)) + "\n")
const note = (...a) =>
  console.log(clean(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")))
const relay = createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/warehouse") {
    report.pageLoads.push(now())
    save()
    return res
      .writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
      .end(html)
  }
  if (
    req.method !== "POST" ||
    req.url !== "/v1/chat/completions" ||
    req.headers.authorization !== "Bearer " + secret ||
    transport ||
    report.requests.length >= (restart ? 10 : 24)
  )
    return res.writeHead(403).end()
  const rec = { n: report.requests.length + 1, phase, start: now(), http: null }
  report.requests.push(rec)
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const data = Buffer.concat(chunks),
      body = JSON.parse(data)
    assert(body.model === model.model)
    const tools = body.tools?.map((t) => t.function.name) || []
    const messages = body.messages || []
    const user = JSON.stringify(messages.filter((m) => m.role === "user").map((m) => m.content))
    Object.assign(rec, {
      role: tools.includes("bot_work_update")
        ? "worker"
        : tools.includes("bot_work_create")
          ? "main"
          : "other",
      toolsHash: hash(JSON.stringify(tools)),
      schemaHash: hash(JSON.stringify(body.tools ?? [])),
      hasBrowser: tools.includes("bot_browser"),
      signals: [
        "P101",
        "P102",
        "P103",
        "P104",
        "P105",
        "午班订单.csv",
        "/warehouse",
        "CMB_TURN_COMPLETION_GATE"
      ].filter((k) => user.includes(k)),
      last: messages.slice(-3).map((m) => (m.role === "tool" ? m.name || "tool" : m.role)),
      input: hash(data)
    })
    save()
    note("MODEL", rec.n, rec.role, rec.phase, rec.last)
    const response = await fetch(model.baseUrl.replace(/\/+$/, "") + "/chat/completions", {
      method: "POST",
      body: data,
      headers: { "Content-Type": "application/json", authorization: "Bearer " + model.apiKey },
      redirect: "error",
      signal: AbortSignal.timeout(90000)
    })
    rec.http = response.status
    rec.first = now()
    if (!response.ok) transport = true
    res.writeHead(response.status, {
      "content-type": response.headers.get("content-type") || "text/event-stream"
    })
    await pipeline(Readable.fromWeb(response.body), res)
    rec.end = now()
  } catch (err) {
    rec.failure = err.cause?.code || err.code || "transport"
    if (!res.destroyed) {
      transport = true
      if (!res.headersSent) res.writeHead(400)
      res.end()
    }
  } finally {
    save()
  }
})
const messages = (rows) =>
  rows.flatMap((m) => {
    const text = typeof m.content === "string" ? m.content : ""
    const at = m.created_at
    if (m.role === "tool") {
      let val = {}
      try {
        val = JSON.parse(text) || {}
      } catch {}
      const failed = val.ok === false || m.status === "error" || !!val.error || /^Error:/.test(text)
      return [
        {
          at,
          name: m.name || "tool",
          receipt: m.tool_call_id,
          ok: val.ok,
          failed,
          reason: failed ? text.slice(0, 230) : undefined,
          kind: val.kind,
          files: val.files?.map?.((f) => path.basename(f.name || f.filePath || "-")),
          markers: [
            "P101",
            "P102",
            "P103",
            "P104",
            "P105",
            "P106",
            "image/png",
            "Foreground execution budget reached.",
            "bot-foreground-continuation"
          ].filter((k) => text.includes(k))
        }
      ]
    }
    if (m.role === "assistant" && m.tool_calls?.length)
      return m.tool_calls.map((c) => ({
        at,
        call: c.id,
        name: c.name,
        action: c.args?.action,
        status: c.args?.status,
        summary: c.args?.summary,
        filename: c.args?.file_path ? path.basename(c.args.file_path) : undefined
      }))
    if (m.role === "assistant") return [{ at, assistant: text.slice(0, 1300) }]
    if (m.role === "user")
      return [
        {
          at,
          user: true,
          internalReview: text.startsWith('{"kind":"host_work_result"'),
          requestId: m.id
        }
      ]
    return []
  })
async function inspect() {
  const state = await page.evaluate(async () => {
    const api = window.api,
      a = api.bots,
      s = await a.snapshot(),
      b = s.bots[0]
    if (!b) return { bots: s.bots.length }
    const works = (await a.works.list(b.id)).items
    return {
      bots: s.bots.length,
      bot: b.name,
      ownership: s.tasks.map((t) => ({
        kind: t.origin.kind,
        review: t.origin.review?.phase,
        preview: t.origin.review?.previewInWork,
        attachment: !!t.origin.attachmentDelivery,
        requestId: t.requestId,
        location:
          t.threadId === b.threadId ? "main" : t.threadId === works[0]?.threadId ? "work" : "other"
      })),
      works: await Promise.all(
        works.map(async (w) => ({
          key: w.id,
          title: w.title,
          version: w.version,
          board: w.boardStatus,
          execution: w.executionState,
          state: w.state,
          review: w.reviewInfo?.summary,
          published: !!w.resultPublicationId,
          events: (await a.board.timeline(w.id)).items.map((e) => ({
            actor: e.actor,
            kind: e.kind,
            body: e.body?.slice(0, 250)
          })),
          rows: await api.threads.getMessages(w.threadId)
        }))
      ),
      main: await api.threads.getMessages(b.threadId)
    }
  })
  if (state.main) state.main = messages(state.main)
  for (const w of state.works || []) w.rows = messages(w.rows)
  report.snapshot = state
  save()
  note("SNAP", state)
}
async function track() {
  if (pending || closed || !page || page.isClosed()) return
  pending = true
  try {
    const state = await page.evaluate(async () => {
      const a = window.api?.bots
      if (!a) return null
      const s = await a.snapshot(),
        b = s.bots[0]
      if (!b) return null
      const tasks = s.tasks.filter((t) => t.botId === b.id)
      return {
        tasks: tasks.map((t) => [
          t.origin.kind,
          t.origin.dispatch,
          t.state,
          t.createdAt,
          t.updatedAt,
          t.workId || null
        ]),
        works: (await a.works.list(b.id)).items.map((w) => [
          w.id,
          w.boardStatus,
          w.executionState,
          w.resultReviewState,
          !!w.resultPublicationId,
          w.createdAt,
          w.version
        ])
      }
    })
    if (state && JSON.stringify(state) !== JSON.stringify(report.state.at(-1)?.data)) {
      report.state.push({ at: now(), data: state })
      save()
      note(
        "STATE",
        state.tasks.map((t) => t[0] + "/" + t[2]),
        state.works.map((w) => w.slice(1, 5))
      )
    }
  } catch {
  } finally {
    pending = false
  }
}
const shot = async (label) => {
  assert(/^[a-z0-9-]+$/.test(label))
  await page.waitForTimeout(360)
  const file = id + "-" + label + ".png"
  await page.screenshot({ path: join(tmpdir(), file), animations: "disabled" })
  const ui = await page.evaluate(() => ({
    width: innerWidth,
    height: innerHeight,
    focus: document.activeElement?.getAttribute("aria-label") || document.activeElement?.tagName,
    extraWidth: document.documentElement.scrollWidth - innerWidth,
    visible: document.body.innerText.trim().slice(-1350)
  }))
  report.steps.at(-1).ui = ui
  note("UI", label, ui)
}
const btn = (name, from = page) => from.getByRole("button", { name, exact: true })
const composer = () =>
  page
    .locator(
      '.bots-conversation textarea:visible, .bots-conversation [contenteditable="true"]:visible'
    )
    .first()
const actions = {
  amend:
    "退回修改。刚才只补了 P102，P103 为什么消失了？请根据原订单、原出库流水和那一笔补发，逐单重新核算。原图不变，不重开网站。缺发、多发、无对应订单都要列全。用总差额反向校验明细，交付 终版差异.csv 和一句核查结论。",
  start:
    "请用浏览器打开 <fixture>/warehouse 的午班出库流水，和附件订单按单号核对，分批出库要合并。告诉我应发和实发总数，缺发、多发和没有订单的流水分别有哪些。把差异明细做成 差异清单.csv，连同出库页截图一起发给我，等我验收。",
  ask: "为什么应发和实发的总差额跟缺发件数不一样？简单解释，不改文件。",
  revise:
    "仓库刚确认，P102 又补发了 3 件，网页还没更新。请在原任务里把这笔补上，其他不动。给我更新后的总数，并把修订版差异表作为 复核清单.csv 发给我，等我验收。不用重新截图。",
  recover: "请把这次核对的文件和截图作为可下载的附件发回来，仍在原任务里处理。"
}
report.inputs = actions
async function boot() {
  const entry = join(root, "background.cjs")
  fs.writeFileSync(
    entry,
    [
      "const {app,dialog,Notification}=require('electron')",
      "if(process.platform==='darwin'){app.setActivationPolicy('prohibited');app.dock.show=()=>Promise.resolve()}",
      "app.focus=()=>{};Notification.prototype.show=()=>{};app.commandLine.appendSwitch('use-mock-keychain');app.commandLine.appendSwitch('disable-renderer-backgrounding');app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')",
      "app.on('browser-window-created',(_,w)=>{w.setFocusable(false);w.setIgnoreMouseEvents(true);w.setOpacity(0);w.webContents.setBackgroundThrottling(false);w.show=w.showInactive=w.focus=w.moveTop=()=>{};w.hide();w.on('show',()=>w.hide());w.webContents.setWindowOpenHandler(()=>({action:'deny'}))})",
      "dialog.showOpenDialog=async()=>({canceled:false,filePaths:[" + JSON.stringify(input) + "]})",
      "globalThis.exportsLog=[];dialog.showSaveDialog=async(...args)=>{const label=require('node:path').basename(args.at(-1).defaultPath||'file');const filePath=require('node:path').join(" +
        JSON.stringify(root) +
        ",'save-" +
        id +
        "-'+globalThis.exportsLog.length+'-'+label);globalThis.exportsLog.push({filePath,label});return {canceled:false,filePath}}",
      "require(" + JSON.stringify(join(out, "main/index.js")) + ")"
    ].join("\n")
  )
  app = await _electron.launch({
    executablePath: use("electron"),
    args: [entry, "--user-data-dir=" + join(root, "electron")],
    env: {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      CMB_COWORK_AGENT_HOME: profile,
      CMB_TASK_CARDS_MOCK: "1",
      CMB_E2E_DISABLE_GPU: "1",
      HTTP_PROXY: "http://127.0.0.1:9",
      HTTPS_PROXY: "http://127.0.0.1:9",
      NO_PROXY: "127.0.0.1,localhost",
      NODE_USE_ENV_PROXY: "1"
    }
  })
  await app.context().route(/^https?:/, (r) =>
    r
      .request()
      .url()
      .startsWith(origin + "/")
      ? r.continue()
      : r.abort()
  )
  page = await app.firstWindow()
  assert(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every((w) => !w.isVisible() && !w.isFocusable())
    )
  )
  page.setDefaultTimeout(4800)
  page.on("pageerror", (error) => {
    report.errors.push({ at: now(), message: error.message.slice(0, 200) })
    save()
  })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.getByText("新任务", { exact: true }).first().waitFor({ timeout: 30000 })
  await page.evaluate(
    async (cfg) => {
      await window.api.models.setCustomConfig(cfg)
      await window.api.models.setDefault("custom:" + cfg.id)
    },
    {
      id: "walk",
      model: model.model,
      name: "DeepSeek Flash",
      apiKey: secret,
      baseUrl: origin + "/v1",
      maxTokens: 64000,
      maxOutputTokens: 3072
    }
  )
  await page.reload()
  await page.getByText("新任务", { exact: true }).first().waitFor({ timeout: 30000 })
}
async function downloads() {
  const log = await app.evaluate(() => globalThis.exportsLog)
  for (const { filePath, label } of log.slice(report.saves.length)) {
    if (!fs.existsSync(filePath)) break
    const blob = fs.readFileSync(filePath)
    const result = { at: now(), label, size: blob.length, sha256: hash(blob) }
    if (label.toLowerCase().endsWith(".csv")) result.csv = blob.toString("utf8").slice(0, 800)
    if (blob.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") {
      result.png = [blob.readUInt32BE(16), blob.readUInt32BE(20)]
      fs.writeFileSync(join(tmpdir(), id + "-saved-" + report.saves.length + ".png"), blob)
    }
    report.saves.push(result)
    note("EXPORTED", result)
  }
}
async function run(line) {
  const [op, ...rest] = line.trim().split(" "),
    value = rest.join(" ")
  if (op === "phase") phase = value
  const step = { at: now(), line }
  report.steps.push(step)
  save()
  const pv = page.locator(".bot-work-preview")
  try {
    switch (op) {
      case "phase":
        break
      case "wait":
        await page.waitForTimeout(Math.min(+value, 12000))
        break
      case "bots":
        await use("./tests/support/open-bot-chats.cjs").openBotChats(page)
        break
      case "create": {
        phase = "intro"
        const modal = page.getByRole("dialog", { name: "创建新 Bot" })
        await modal.getByRole("textbox", { name: "Bot 名称" }).fill("小禾 · 发货复核")
        await btn("更多设置", modal).press("Enter")
        await modal
          .getByPlaceholder("描述它擅长什么、如何与你合作…")
          .fill("帮我核对市集的发货记录，清楚列出差异，简短回复。")
        break
      }
      case "view":
        await page.setViewportSize({ width: +rest[0], height: +rest[1] })
        break
      case "shot":
        await shot(value)
        break
      case "snap":
        await inspect()
        break
      case "list":
        note(
          "CONTROLS",
          await page.evaluate(() =>
            [
              ...document.querySelectorAll(
                'button,[role="button"],input,textarea,[contenteditable="true"],[role="menuitem"],[role="tab"]'
              )
            ]
              .filter((e) => e.getClientRects().length)
              .map((e) =>
                [
                  e.getAttribute("aria-label") ||
                    e.getAttribute("title") ||
                    e.placeholder ||
                    e.innerText?.trim().slice(0, 32) ||
                    e.className?.slice?.(0, 30),
                  e.disabled ? "disabled" : ""
                ]
                  .filter(Boolean)
                  .join(" ")
              )
              .slice(-90)
          )
        )
        break
      case "b":
        await btn(value).first().click()
        break
      case "last":
        await btn(value).last().click()
        break
      case "text":
        await page.getByText(value, { exact: true }).first().click()
        break
      case "key":
        await page.keyboard.press(value)
        break
      case "pv":
        await btn(value, pv).press("Enter")
        break
      case "recent":
        await page
          .locator('.bot-detail-activity button[aria-label^="查看任务："]')
          .first()
          .press("Enter")
        break
      case "preview":
        await page.locator('button[aria-label^="预览任务："]').first().click()
        break
      case "amend":
        phase = "amend"
        await page.getByLabel("评论或补充指令", { exact: true }).fill(actions.amend)
        break
      case "type":
        assert(Object.hasOwn(actions, value))
        await composer().fill(actions[value].replace("<fixture>", origin))
        break
      case "send": {
        phase = value
        await btn("发送消息").first().click()
        break
      }
      case "enter":
        phase = value
        await composer().press("Enter")
        break
      case "paste":
        await composer().evaluate((el, csv) => {
          const transfer = new DataTransfer()
          transfer.items.add(new File([csv], "午班订单.csv", { type: "text/csv" }))
          el.dispatchEvent(
            new ClipboardEvent("paste", {
              bubbles: true,
              cancelable: true,
              clipboardData: transfer
            })
          )
        }, csv)
        break
      case "scroll":
        await page
          .locator(value)
          .first()
          .evaluate((el) => {
            el.scrollTop = el.scrollHeight
          })
        break
      case "outside":
        await composer().click()
        break
      case "downloads":
        await downloads()
        break
      case "reload":
        await page.reload()
        await btn("Bots 工作区")
          .or(page.locator(".bots-sidebar"))
          .first()
          .waitFor({ timeout: 14000 })
        break
      case "finish":
        await inspect()
        await downloads()
        closed = true
        break
      default:
        throw Error("unknown action")
    }
    step.done = now()
  } catch (err) {
    step.problem = err.message.slice(0, 250)
    note("ACTION", line, step.problem)
  }
  save()
}
async function main() {
  note("RUN", id)
  save()
  try {
    model = await selectedBotRoutingModel()
    report.model = model.model
    await new Promise((resolve) => relay.listen(0, "127.0.0.1", resolve))
    origin = "http://127.0.0.1:" + relay.address().port
    await boot()
    timer = setInterval(track, 600)
    for (const action of ["shot initial", "bots", "shot welcome", "list"]) await run(action)
    note("READY")
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
    for await (const line of lines) {
      for (const action of line.split("|")) {
        if (action.trim()) await run(action.trim())
        if (closed) break
      }
      if (closed) break
      note("READY")
    }
    if (!closed) throw new Error("interrupted")
    report.exitCode = 0
  } catch (err) {
    report.error = err.message.slice(0, 300)
    note("STOP", report.error)
    report.exitCode = 1
    process.exitCode = 1
  } finally {
    closed = true
    clearInterval(timer)
    if (app) await app.close().catch(() => {})
    relay.closeAllConnections()
    relay.close()
    report.end = now()
    save()
    note("EXIT", report.exitCode)
  }
}
main()
