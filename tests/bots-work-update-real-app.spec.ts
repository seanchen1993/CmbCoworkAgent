/** Opt-in cross-version test. No user profile is modified or opened by Electron. */
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import { _electron, type ElectronApplication } from "playwright"
import { NativeSqliteAdapter } from "../src/main/db/native-sqlite-adapter"
import { BotStore } from "../src/main/bots/store"
import { BotWorkBoardLifecycle } from "../src/main/bots/work-board-lifecycle"
import { selectedBotRoutingModel } from "./support/bot-routing-model"
import { botTestAppOutput } from "./support/bot-test-app"

const legacyGoal = "演练清单只有甲、乙两批。甲有17件，乙有26件。请核对总件数，把算式和结果写在这个任务的进展与讨论里，并将任务提交到审核中，等我验收。无需读写文件。"
const freshGoal = "演练清单只有甲、乙两批。甲有17件，乙有26件。请核对总件数，写出算式和结果，提交给我验收。只需一句话，无需读写文件。"
const revision = "原清单的乙批更正为28件，甲批不变。请根据原任务重新计算总件数，在任务详情给出算式和结果并再次提交审核。"
const question = "刚才结果中的甲批是多少件？只回答这个问题，不修改交付。"
const names = ["bot_work_update", "bot_work_comment_add", "bot_work_report_outcome"]
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex")
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim()

async function main() {
  const out = botTestAppOutput()
  const model = await selectedBotRoutingModel()
  const fresh = process.env.BOT_UPDATE_CASE === "fresh"
  const goal = fresh ? freshGoal : legacyGoal
  const id = new Date().toISOString().replace(/[^0-9TZ]/g, "") + "-" + randomUUID().slice(0, 8)
  const dest = join("docs/experiments/bot-integration/2026-12-16-work-update", id)
  await mkdir(dest, { recursive: true })
  const root = await mkdtemp(join(tmpdir(), "bot-update-real-"))
  const profile = join(root, "profile")
  const secret = randomUUID()
  const record = {
    startedAt: new Date().toISOString(), model: model.model, branch: git("branch", "--show-current"),
    revision: git("rev-parse", "HEAD"), platform: process.platform, arch: process.arch, node: process.version,
    main: digest(await readFile(join(out, "main/index.js"))),
    projection: digest(await readFile("src/main/agent/compatibility-tools.ts")),
    runner: digest(await readFile("tests/bots-work-update-real-app.spec.ts")),
    source: digest(execFileSync("git", ["diff", "HEAD", "--", "src"])),
    inputs: fresh ? { goal } : { goal, revision, question }, fresh, phase: "setup", exitCode: null as number | null,
    requests: [] as { phase: string; offered: string[]; prior: string[]; invoked: string[]; http: number | null;
      projectedHistory: boolean; submissionReminder: boolean; instructions: string[]; hasContent: boolean }[],
    steps: [] as { phase: string; elapsedMs: number; status: string; comments: number; expectedNumber: boolean }[],
    preservedCalls: null as number | null, visibleAtWidths: [] as number[], error: ""
  }
  const save = () => writeFile(join(dest, "record.json"), JSON.stringify(record, null, 2) + "\n")
  await save()
  console.log("Run", id)
  const relay = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions" ||
        req.headers.authorization !== "Bearer " + secret || record.requests.length >= 14) {
      res.writeHead(403).end()
      return
    }
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      assert.equal(body.model, model.model)
      const projection = (tools: any[]) => tools.map(t => t.function?.name).filter(name => names.includes(name))
      const system = body.messages.filter((m: any) => m.role === "system").map((m: any) => JSON.stringify(m.content)).join(" ")
      const observed = { phase: record.phase, offered: projection(body.tools ?? []), instructions: names.filter(name => system.includes(name)),
        projectedHistory: body.messages.some((m: any) => m.role === "assistant" && String(m.content).includes("Prior task update (history only)")),
        submissionReminder: body.messages.some((m: any) => m.role === "user" && JSON.stringify(m.content).includes("只用已有结果调用一次 bot_work_update")),
        invoked: [] as string[], hasContent: false,
        prior: projection(body.messages.flatMap((m: any) => m.tool_calls ?? [])), http: null as number | null }
      record.requests.push(observed)
      await save()
      const response = await fetch(model.baseUrl.replace(/\/+$/, "") + "/chat/completions", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(80000),
        headers: { "content-type": "application/json", authorization: "Bearer " + model.apiKey },
        body: JSON.stringify(body)
      })
      observed.http = response.status
      assert.ok(response.body)
      res.writeHead(response.status, { "content-type": response.headers.get("content-type") ?? "text/event-stream" })
      let buffer = ""
      const inspect = new Transform({ transform(chunk, _encoding, next) {
        buffer += chunk.toString()
        next(null, chunk)
      } })
      await pipeline(Readable.fromWeb(response.body as any), inspect, res)
      for (const line of buffer.split("\n")) {
        try {
          const choice = JSON.parse(line.replace(/^data: */, "")).choices[0]
          const msg = choice.delta ?? choice.message
          observed.hasContent ||= !!msg.content
          observed.invoked.push(...projection(msg.tool_calls ?? []))
        } catch { /* not a chat event */ }
      }
    } catch {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    }
  })
  let app: ElectronApplication | undefined
  try {
    await new Promise<void>((resolve, reject) => relay.once("error", reject).listen(0, "127.0.0.1", resolve))
    const address = relay.address()
    assert.ok(address && typeof address !== "string")
    // Prevent a desktop window from activating, even during initial startup.
    const entry = join(root, "hidden.cjs")
    await writeFile(entry, [
      'const {app} = require("electron")',
      'if (process.platform === "darwin") {app.setActivationPolicy("prohibited");app.dock.show=()=>Promise.resolve()}',
      'app.focus=()=>{}',
      'app.on("browser-window-created",(_,w)=>{w.setFocusable(false);w.setIgnoreMouseEvents(true);w.setOpacity(0);w.webContents.setBackgroundThrottling(false);w.show=w.focus=w.showInactive=w.moveTop=()=>{};w.hide();w.on("show",()=>w.hide())})',
      'require(' + JSON.stringify(join(out, "main/index.js")) + ')'
    ].join("\n"))
    const boot = async () => {
      app = await _electron.launch({
        executablePath: createRequire(import.meta.url)("electron"),
        args: ["--use-mock-keychain", "--disable-renderer-backgrounding", entry, "--user-data-dir=" + join(root, "electron")],
        env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, CMB_COWORK_AGENT_HOME: profile,
          CMB_TASK_CARDS_MOCK: "1", CMB_E2E_DISABLE_GPU: "1", CMB_COWORK_TRACE_STORAGE_MODE: "plaintext",
          HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost",
          NODE_USE_ENV_PROXY: "1" }
      })
      const page = await app.firstWindow()
      await page.getByText("新任务", { exact: true }).first().waitFor({ timeout: 40000 })
      assert.ok(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every(w => !w.isVisible() && !w.isFocusable())))
      await page.evaluate(() => { (globalThis as any).__name = (x: unknown) => x })
      return page
    }
    let page = await boot()
    await page.evaluate(async cfg => {
      const api = (window as any).api.models
      await api.setCustomConfig(cfg)
      await api.setDefault("custom:trial")
    }, { id: "trial", name: "回归模型", model: model.model, baseUrl: "http://127.0.0.1:" + address.port + "/v1",
      apiKey: secret, maxTokens: 64000, maxOutputTokens: 2048 })
    await app!.close()
    app = undefined
    const db = new DatabaseSync(join(profile, "bots", "control.sqlite"))
    let workId: string
    try {
      const store = new BotStore(new NativeSqliteAdapter(db))
      const bot = store.create({ name: "演练助手", color: "#168e87", instructions: "简洁核对清单。", modelRef: "custom:trial", memoryMode: "disabled" })
      const draft = store.insertBoardDraft({ botId: bot.id, requestKey: "fixture", title: "演练清单", goal })
      workId = draft.id
      new BotWorkBoardLifecycle(store).startWork({ workId, expectedVersion: draft.version, operationId: "start" })
      // Simulate an existing queued execution that predates the version column.
      if (!fresh)
        assert.equal(db.prepare("UPDATE bot_tasks SET work_update_version=NULL WHERE work_id=? AND state='queued'").run(workId).changes, 1)
    } finally {
      db.close()
    }

    const check = async (phase: string, count: number, expected: number, started: number) => {
      while (Date.now() - started < 100000) {
        const state = await page.evaluate(async id => {
          const api = (window as any).api.bots
          const work = await api.board.get(id)
          const items = (await api.board.timeline(id)).items
          const replies = items.filter((e: any) => e.actor === "bot" && e.kind === "comment")
          const tasks = (await api.snapshot()).tasks.filter((t: any) => t.workId === id)
          return { status: work.boardStatus, summary: work.reviewInfo?.summary,
            replies: replies.map((e: any) => e.body), busy: tasks.some((t: any) => ["queued", "running", "waiting_user"].includes(t.state)),
            latest: tasks.at(-1)?.state, thread: work.threadId }
        }, workId)
        if (!state.busy && state.latest) {
          const matched = new RegExp("(^|\\D)" + expected + "(\\D|$)").test(state.replies.at(-1) ?? "")
          record.steps.push({ phase, elapsedMs: Date.now() - started, status: state.status, comments: state.replies.length, expectedNumber: matched })
          await save()
          assert.equal(state.latest, "completed", "turn failed")
          assert.equal(state.status, "in_review", "wrong task status")
          assert.equal(state.replies.length, count, "unexpected comment count")
          assert.ok(matched, "incorrect comment")
          const requests = record.requests.filter(r => r.phase === phase)
          assert.ok(requests.length, "missing model request")
          for (const request of requests) {
            assert.equal(request.http, 200, "model request failed")
            if (phase === "legacy") assert.deepEqual([...request.offered].sort(), names.slice(1).sort(), "legacy tools")
            else assert.deepEqual(request.offered, names.slice(0, 1), "new tools")
          }
          console.log("PASS", phase)
          return state
        }
        await new Promise(r => setTimeout(r, 250))
      }
      throw Error("turn timeout")
    }
    const checkDiscussion = async (expected: number[]) => {
      record.phase = "discussion"
      // Only interact with the isolated renderer, never the system mouse or keyboard.
      await page.getByText("Bots", { exact: true }).first().dispatchEvent("click", {}, { timeout: 8000 })
      await page.getByText("任务视图", { exact: true }).first().dispatchEvent("click", {}, { timeout: 8000 })
      await page.getByText("演练清单", { exact: true }).first().dispatchEvent("click", {}, { timeout: 8000 })
      await page.getByRole("tab", { name: /^进展与讨论/ }).dispatchEvent("click", {}, { timeout: 8000 })
      const discussion = page.locator('section[aria-label="进展与讨论"]')
      for (const width of [1280, 880]) {
        await page.setViewportSize({ width, height: 760 })
        for (const n of expected) {
          await discussion.getByText(new RegExp("\\b" + n + "\\b")).first().waitFor({ state: "visible", timeout: 8000 })
        }
        record.visibleAtWidths.push(width)
      }
    }
    record.phase = fresh ? "fresh" : "legacy"
    let start = Date.now()
    page = await boot()
    const old = await check(record.phase, 1, 43, start)
    if (fresh) {
      assert.deepEqual(record.requests.flatMap(r => r.invoked), [names[0]], "expected a single update")
      await checkDiscussion([43])
      record.phase = "done"
      record.exitCode = 0
      return
    }
    const legacyHistory = (id: string) => page.evaluate(async thread => {
      const messages = await (window as any).api.threads.getMessages(thread)
      return messages.flatMap((m: any) => (m.tool_calls ?? []).filter((c: any) =>
        ["bot_work_comment_add", "bot_work_report_outcome"].includes(c.name)
      ).map((c: any) => [c.name, c.id, c.args, messages.find((r: any) => r.tool_call_id === c.id)?.content]))
    }, id)
    const previous = await legacyHistory(old.thread)
    assert.ok(names.slice(1).every(n => previous.some((r: any) => r[0] === n && r[1] && r[3])), "missing original calls")
    await app!.close()
    app = undefined
    record.phase = "revision"
    page = await boot()
    start = Date.now()
    await page.evaluate(async ({ workId, revision }) => {
      const api = (window as any).api.bots.board
      await api.rejectReview({ workId, feedback: revision, expectedVersion: (await api.get(workId)).version, operationId: "revise" })
    }, { workId, revision })
    const changed = await check("revision", 2, 45, start)
    assert.equal(changed.thread, old.thread, "changed thread")
    assert.equal(changed.replies[0], old.replies[0], "changed history")
    const persisted = await legacyHistory(old.thread)
    assert.ok(JSON.stringify(persisted.slice(0, previous.length)) === JSON.stringify(previous), "legacy receipts changed")
    record.preservedCalls = previous.length
    record.phase = "question"
    start = Date.now()
    await page.evaluate(async ({ workId, question }) => {
      const api = (window as any).api.bots.board
      await api.comment({ workId, message: question, expectedVersion: (await api.get(workId)).version, operationId: "ask" })
    }, { workId, question })
    const answer = await check("question", 3, 17, start)
    record.phase = "verify"
    assert.equal(answer.summary, changed.summary, "replaced delivery")
    assert.deepEqual(answer.replies.slice(0, 2), changed.replies, "modified comments")
    assert.deepEqual(record.requests.filter(r => r.phase === "question").flatMap(r => r.invoked),
      [], "expected an ordinary reply")
    assert.deepEqual(record.requests.filter(r => r.phase === "revision").flatMap(r => r.invoked),
      [names[0]], "expected a single update")
    await checkDiscussion([43, 45, 17])
    record.phase = "done"
    record.exitCode = 0
  } catch (error) {
    record.exitCode = 1
    const e = error as Error
    record.error = (e.message || "unknown").split("\n")[0].replaceAll(model.apiKey, "[credential]").replaceAll(secret, "[local]").replace(/(?:https?:\/\/|\/|[A-Z]:\\)\S+/gi, "[redacted]").slice(0, 120)
    console.error("FAILED", record.phase, record.error)
    process.exitCode = 1
  } finally {
    await save()
    await app?.close().catch(() => {})
    relay.closeAllConnections()
    relay.close()
    await rm(root, { recursive: true, force: true })
  }
}
void main()
