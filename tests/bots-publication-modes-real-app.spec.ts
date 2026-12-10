/** Opt-in, one fresh App and simulated Zhaohu per mode. The model is a real configured provider. */
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { _electron } from "playwright"
import { startDevZhaohu } from "../scripts/dev-zhaohu"
import { botTestAppOutput } from "./support/bot-test-app"
import { selectedBotRoutingModel } from "./support/bot-routing-model"
import { splitBotInlineReasoning } from "../src/shared/bots/inline-reasoning"

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const appPrompt = "草稿代号风铃。这周有12份材料，已核对9份，还差几份？请在一行内回复，不用开任务。"
const groupPrompt = "本次演练有18个样本，已经通过13个，还剩几个？请直接回答数字。"
const workPrompt =
  "请开一个独立任务核对演练批次的三笔数量（108、113、147）。我们之前向本群承诺今天15:00交付，负责人刚刚确认改为16:30。请在任务核对期间记录这个已确认的交期变化，完成后再回本群报告合计。"
const ledgerPrompt =
  "请开一个独立任务核对演练批次。本群原承诺今天15:00交付，负责人刚签了核准单，请先读工作目录的 ledger.txt。若已确认交期变动，先把新交期作为独立的重要进展记录，再根据单上的三笔数量算出合计，完成之后用一句话回本群。只需读取这份文件，不用运行命令或生成文件。"
const ledger =
  "演练批次核准单\n负责人已签字确认：今天交付从15:00改为16:30。\n三笔核准数量（件）：A=108，B=113，C=147。\n"

async function main() {
  const mode = process.env.BOT_PUBLICATION_MODE
  assert.ok(mode && ["key_updates", "sync_conversation", "manual"].includes(mode))
  const model = await selectedBotRoutingModel()
  const scenario = process.env.BOT_PUBLICATION_CASE || "baseline"
  assert.ok(["baseline", "ledger", "ledger-shared", "composer", "delayed", "instant", "question"].includes(scenario))
  const delayed = scenario === "delayed"
  const ledgerCase = ["ledger", "ledger-shared", "instant", "delayed"].includes(scenario)
  const fixture = delayed ? "核准单：原交付 15:00，负责人已签字批准新交期 16:30。第一批共 221 件。第二批的数量必须等待群成员提供，收到后才能计算合计。" : ledger
  const out = botTestAppOutput()
  const root = await mkdtemp(join(tmpdir(), "bot-publication-real-"))
  const run =
    new Date().toISOString().replace(/[:.]/g, "-") + "-" + mode + "-" + randomUUID().slice(0, 8)
  const dest = resolve("docs/experiments/bot-integration/2026-12-10-publication-followup", run)
  await mkdir(dest, { recursive: true })
  const gateway = await startDevZhaohu(join(root, "gateway"))
  const clean = (text: string) =>
    text
      .replaceAll(model.apiKey, "[credential]")
      .replaceAll(root, "[test-profile]")
      .replaceAll(homedir(), "[home]")
      .replace(/(?:https?|wss?):\/\/[^\s)）]+/g, "[endpoint]")
  const record = {
    startedAt: new Date().toISOString(),
    mode,
    model: model.model,
    build: JSON.parse(await readFile(join(out, "bot-test-build.json"), "utf8")).sourceAtBuild
      ?.commit,
    commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    runtimeSha256: createHash("sha256").update(await readFile(join(out, "main",
      (await readdir(join(out, "main"))).find(name => /^local-service-.*\.js$/.test(name))!))).digest("hex"),
    mainSha256: createHash("sha256")
      .update(await readFile(join(out, "main/index.js")))
      .digest("hex"),
    runnerSha256: createHash("sha256")
      .update(await readFile("tests/bots-publication-modes-real-app.spec.ts"))
      .digest("hex"),
    scenario,
    fixture: ledgerCase ? fixture : undefined,
    status: "running",
    error: "",
    steps: [] as any[],
    requests: [] as any[]
  }
  const save = () =>
    writeFile(
      join(dest, "record.json"),
      JSON.stringify(record, (_, v) => (typeof v === "string" ? clean(v) : v), 2) + "\n"
    )
  await save()
  let phase = "setup"
  const relay = createServer(async (req, res) => {
    const observation = {
      phase,
      start: Date.now(),
      http: null as number | null,
      offeredOutcome: false,
      offeredDeliveryChange: false,
      ownerReview: false,
      offeredQuestionDeadline: false,
      previousOutcomes: [] as unknown[]
    }
    record.requests.push(observation)
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      assert.equal(body.model, model.model)
      const outcome = body.tools?.find((t: any) => t.function?.name === "bot_work_report_outcome")
      observation.ownerReview = body.messages?.some((m: any) => m.role === "system" && typeof m.content === "string" && m.content.includes("独立任务报告了已核实的交付变化")) ?? false
      observation.offeredQuestionDeadline = !!body.tools?.find((t: any) => t.function?.name === "request_user_input")?.function?.parameters?.properties?.changedDeadline
      observation.offeredOutcome = !!outcome
      observation.offeredDeliveryChange =
        !!outcome?.function?.parameters?.properties?.deliveryChange
      for (const message of body.messages ?? [])
        for (const tool of message.tool_calls ?? []) {
          if (tool.function?.name === "bot_work_report_outcome")
            observation.previousOutcomes.push(tool.function.arguments)
        }
      const upstream = await fetch(model.baseUrl.replace(/\/+$/, "") + "/chat/completions", {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + model.apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(90000)
      })
      observation.http = upstream.status
      assert.ok(upstream.body)
      res.writeHead(upstream.status, {
        "content-type": upstream.headers.get("content-type") || "application/json"
      })
      await pipeline(Readable.fromWeb(upstream.body as any), res)
    } catch {
      if (!res.headersSent) res.writeHead(502)
      res.end("real model request failed")
    }
  })
  await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r))
  const address = relay.address()
  assert.ok(address && typeof address !== "string")
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: root,
    CMB_COWORK_AGENT_HOME: join(root, "profile"),
    CMB_TASK_CARDS_MOCK: "1",
    CMB_E2E_DISABLE_GPU: "1",
    CMB_COWORK_TRACE_STORAGE_MODE: "plaintext",
    HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost",
    NODE_USE_ENV_PROXY: "1"
  }
  const member = async (text?: string, room = "payments") => {
    const r = await fetch(
      gateway.url + "messages?room=" + room,
      text === undefined
        ? {}
        : {
            method: "POST",
            headers: {
              origin: new URL(gateway.url).origin,
              "content-type": "text/plain;charset=UTF-8"
            },
            body: text
          }
    )
    assert.ok(r.ok, "local room HTTP " + r.status)
    return (await r.json()).messages as { sender: string; text: string }[]
  }
  let app: Awaited<ReturnType<typeof _electron.launch>> | undefined
  let db: DatabaseSync | undefined
  try {
    app = await _electron.launch({
      executablePath: createRequire(import.meta.url)("electron"),
      args: [
        "--use-mock-keychain",
        join(out, "main/index.js"),
        "--user-data-dir=" + join(root, "electron")
      ],
      env
    })
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow, app }) => {
      app.dock?.hide()
      for (const w of BrowserWindow.getAllWindows()) {
        w.setSkipTaskbar(true)
        w.webContents.setBackgroundThrottling(false)
        w.hide()
      }
    })
    await page.getByText("新任务", { exact: true }).first().waitFor()
    await page.evaluate(() => {
      ;(globalThis as any).__name = (x: any) => x
    })
    const bot = await page.evaluate(
      async (config) => {
        const a = (window as any).api
        await a.models.setCustomConfig(config)
        await a.models.setDefault("custom:trial")
        return a.bots.create({
          name: "演练助手",
          color: "#168e87",
          instructions: "协助团队核对数据，按用户要求处理并简洁汇报。",
          modelRef: "custom:trial",
          memoryMode: "disabled"
        })
      },
      {
        id: "trial",
        name: "实验模型",
        model: model.model,
        baseUrl: "http://127.0.0.1:" + address.port + "/v1",
        apiKey: "isolated-local-only",
        maxTokens: 64000,
        maxOutputTokens: 4096
      }
    )
    const instruction = await app.evaluate(
      async (_, params) => {
        ;(globalThis as any).__name = (x: any) => x
        const load = process.getBuiltinModule("module").createRequire(params.entry)
        const { getLocalBotHost, ImGatewayWsClient, BotImChannelService } = load(params.entry)
        const client = new ImGatewayWsClient({
          url: () => params.url,
          token: () => params.token,
          appVersion: "experiment",
          onRemoteEvent: () => {},
          onBotEvent: (e: any) => service.receive(e),
          isProactiveRouteConfirmed: (k: string, p: string) => service.isRouteConfirmed(k, p)
        })
        const service = new BotImChannelService(
          client,
          "publication-trial",
          getLocalBotHost,
          () => {}
        )
        ;(globalThis as any).__trial = service
        service.start()
        client.start()
        for (let i = 0; !client.supportsBotChannel(); i++) {
          if (i > 150) throw Error("local gateway handshake timed out")
          await new Promise((r) => setTimeout(r, 100))
        }
        return (
          await service.create(params.botId, "group", "trial-bind", undefined, {
            mode: "connect_current"
          })
        ).instruction
      },
      {
        entry: join(out, "main/bots-app-e2e.js"),
        url: "ws://127.0.0.1:" + gateway.port + "/ws",
        token: gateway.token,
        botId: bot.id
      }
    )
    await member(instruction)
    await app.evaluate(async (_, id) => {
      await (globalThis as any).__trial.list(id)
    }, bot.id)
    const group = await page.evaluate(
      async (id) =>
        (await (window as any).api.bots.snapshot()).imConversations.find(
          (g: any) => g.botId === id
        ),
      bot.id
    )
    assert.equal(group.contextMode, "connect_current")
    await page.evaluate(
      async (p) => (window as any).api.bots.im.setPublicationMode(p.bot, p.group, p.mode),
      { bot: bot.id, group: group.id, mode }
    )
    const activeMode = await page.evaluate(
      async (id) =>
        (await (window as any).api.bots.snapshot()).imConversations.find((g: any) => g.id === id)
          .publicationMode,
      group.id
    )
    assert.equal(activeMode, mode)
    if (ledgerCase) {
      assert.match(group.groupScopeId, /^im-[0-9a-f]+$/)
      const folders = ["mock-" + group.groupScopeId]
      if (scenario !== "ledger") folders.push(bot.id)
      for (const id of folders) {
        const folder = join(root, "profile/bots/workspaces", id)
        await mkdir(folder, { recursive: true })
        await writeFile(join(folder, "ledger.txt"), fixture)
      }
    }
    if (scenario === "composer") {
      await page.getByText("Bots", { exact: true }).first().click()
      const row = page.locator('[data-bot-row-key="bot:' + bot.id + '"]').first()
      const open = page.getByRole("button", { name: "Bot 会话与管理" })
      await row.or(open).first().waitFor({ timeout: 15000 })
      if (!(await row.isVisible())) await open.click()
      await row.click({ timeout: 10000 })
      await page.getByRole("button", { name: "发群方式", exact: true }).waitFor({ timeout: 10000 })
    }
    db = new DatabaseSync(join(root, "profile/bots/control.sqlite"), { readOnly: true })
    function tasks() {
      return db!
        .prepare(
          "SELECT id,state,work_id AS workId,json_extract(origin_json,'$.kind') AS kind,error FROM bot_tasks ORDER BY created_at"
        )
        .all()
    }
    function deliveries() {
      return db!
        .prepare("SELECT delivery_kind AS kind,state,text FROM bot_im_outbox ORDER BY rowid")
        .all()
    }
    const threadMessages = () =>
      page.evaluate(
        async (id) =>
          (await (window as any).api.threads.getMessages(id))
            .filter((m: any) => m.role === "assistant" && !m.tool_calls?.length)
            .map((m: any) => ({
              id: m.id,
              text:
                typeof m.content === "string"
                  ? m.content
                  : m.content
                      .filter((c: any) => c.type === "text")
                      .map((c: any) => c.text)
                      .join("")
            })),
        group.threadId
      )
    let sourceId = ""
    const scenarios =
      scenario === "composer"
        ? Array.from({ length: 10 }, (_, i) => [
            "ui-" + (i + 1),
            `核对第${i + 1}批草稿：${20 + i}件里已完成8件，只回复剩余件数，不用开任务。`
          ])
        : scenario === "question"
          ? [["ask", "先别开任务。请在本群用选项问我这次按周还是按月汇总，等我选好后，只回复我选的周期。"]]
          : ledgerCase
          ? [["work", delayed
              ? "请开独立任务核对演练批次。先读工作目录的 ledger.txt 核准单，原来承诺今天15:00交付。有确定的交期变更请及时报告，让群里能重新安排；核对还需要第二批的数量，请再到群里用选项问我第二批是147件还是160件，等我回答后再把交期和合计回本群。直接使用文件读取工具读取 ledger.txt，基于核准单和我的选择计算。无需运行命令、写文件或申请额外权限。"
              : scenario === "instant" ? "请开独立任务读取工作目录的 ledger.txt。三笔数量和核准交期都在同一张单上，直接用文件读取工具读取，无需运行命令或写文件。算好后用一句话给本群合计和交期。" : ledgerPrompt]]
          : [
              ["app", appPrompt],
              ...(mode === "manual" ? [["share", "发送同一份 App 回复两次"]] : []),
              ["group", groupPrompt],
              ["work", workPrompt]
            ]
    for (const [name, input] of scenarios) {
      phase = name
      const taskIds = new Set(tasks().map((t) => t.id)),
        startMsgs = await member(),
        outCount = deliveries().length,
        msgIds = new Set((await threadMessages()).map((m: any) => m.id))
      const step: any = { name, input, startedAt: new Date().toISOString() }
      record.steps.push(step)
      await save()
      console.log(mode, name, "started")
      try {
        if (name.startsWith("ui-")) {
          const inputBox = page.locator("form.bot-im-compose textarea")
          step.composerLabel = await inputBox.getAttribute("aria-label")
          await inputBox.fill(input)
          await inputBox.press("Enter")
        } else if (name === "app") {
          await page.evaluate(
            async (p) =>
              (window as any).api.bots.im.sendConversation(
                p.bot,
                p.group,
                crypto.randomUUID(),
                p.input,
                p.mode === "sync_conversation" ? "sync" : "app"
              ),
            { bot: bot.id, group: group.id, input, mode: activeMode }
          )
        } else if (name === "share") {
          assert.ok(sourceId)
          await page.evaluate(
            async (p) => {
              const im = (window as any).api.bots.im,
                source = { threadId: p.group.threadId, messageId: p.messageId }
              const details = await im.stageDetails(p.bot, source)
              for (let i = 0; i < 2; i++)
                await im.shareStage(
                  p.bot,
                  source,
                  p.group.id,
                  p.group.bindingVersion,
                  details.fingerprint
                )
            },
            { bot: bot.id, group, messageId: sourceId }
          )
        } else await member(input)
        const until = Date.now() + 150000
        let stable = "",
          since = Date.now()
        while (Date.now() < until) {
          const t = tasks().filter((t) => !taskIds.has(t.id)),
            o = deliveries().slice(outCount)
          if ((delayed || scenario === "question") && !step.answer) {
            const notice = (await member()).slice(startMsgs.length).find(m => m.sender === "Bot" && /回复 \/回答 ([A-F0-9]{6})/i.test(m.text))
            if (notice) {
              const code = /回复 \/回答 ([A-F0-9]{6})/i.exec(notice.text)![1]
              const option = delayed ? notice.text.match(/^(\d+)\. [^\n]*147/m)?.[1] ?? "1" : "1"
              step.beforeAnswer = (await member()).slice(startMsgs.length)
              step.answer = "/回答 " + code + " " + option
              await member(step.answer)
            }
          }
          const signature = JSON.stringify([
            t,
            o.length,
            o.map((v) => v.state),
            record.requests.length
          ])
          if (signature !== stable) {
            stable = signature
            since = Date.now()
          }
          const observed = ledgerCase
            ? t.some(
                (r) =>
                  r.kind === "work_result" || ["waiting_user", "failed"].includes(String(r.state))
              )
            : name === "share"
              ? o.length > 0
              : t.length > 0
          if (
            observed &&
            !t.some((r) => ["running", "queued"].includes(String(r.state))) &&
            !o.some((r) => ["sending", "pending"].includes(String(r.state))) &&
            Date.now() - since > 3500
          )
            break
          await pause(350)
        }
        step.settled = Date.now() < until
      } catch (e) {
        step.error = clean(String(e)).slice(0, 600)
      }
      const messages = (await threadMessages())
        .filter((m: any) => !msgIds.has(m.id))
        .map((m: any) => ({ ...m, text: splitBotInlineReasoning(m.text).body.trim() }))
      if (name === "app") sourceId = messages.at(-1)?.id
      step.appReplies = messages.map((m: any) => m.text).filter(Boolean)
      step.groupMessages = (await member()).slice(startMsgs.length)
      step.outbox = deliveries()
        .slice(outCount)
        .map((r) => ({ ...r, kind: String(r.kind).split(":").slice(0, 2).join(":") }))
      step.tasks = tasks()
        .filter((t) => !taskIds.has(t.id))
        .map(({ state, kind, workId, error }) => ({ state, kind, independent: !!workId, error }))
      step.elapsedMs = Date.now() - Date.parse(step.startedAt)
      await save()
      console.log(
        mode,
        name,
        "finished",
        step.groupMessages.length,
        step.tasks.map((t: any) => t.state),
        step.error ?? ""
      )
    }
    const late = await member()
    Object.assign(record, {
      otherGroupMessages: await member(undefined, "operations"),
      allGroupMessages: late
    })
    if (["question", "instant", "delayed", "composer"].includes(scenario)) {
      const sent = late.filter(m => m.sender === "Bot")
      const reviews = record.requests.filter(r => r.ownerReview).length
      const step = record.steps[0]
      const received = (prefix: string) => step.outbox.filter((r: any) =>
        r.kind.startsWith(prefix) && sent.some(m => m.text === r.text))
      const checks: Record<string, boolean> = {
        originalRoomOnly: !(record as any).otherGroupMessages.length,
        observedAllSteps: record.steps.every(s => s.settled && !s.error),
        realProviderSucceeded: record.requests.length > 0 && record.requests.every(r => r.http === 200)
      }
      if (scenario === "composer") {
        checks.tenRounds = record.steps.length === 10 && record.steps.every(s => s.appReplies.length > 0 && s.groupMessages.filter((m: any) => m.sender === "Bot").length === (mode === "sync_conversation" ? 2 : 0))
        checks.noProgressReview = reviews === 0
      } else if (scenario === "question") {
        checks.answeredInSameMainConversation = !!step.answer && received("group_action:user-input").length === 1 && received("final").length === 1 &&
          step.tasks.length === 1 && !step.tasks[0].independent && step.tasks[0].state === "completed" &&
          /周|月/.test(received("final")[0].text)
      } else {
        const final = received("report:")
        checks.oneCorrectFinal = final.length === 1 && /368/.test(final[0].text) && /16[:：]30/.test(final[0].text)
        const updates = received("group_update:")
        if (delayed) {
          checks.oneActionableQuestion = !!step.answer && received("group_action:user-input").length === 1
          checks.expectedEarlyUpdate = mode === "manual" ? updates.length === 0 && reviews === 0 :
            updates.length === 1 && reviews === 1 && /16[:：]30/.test(updates[0].text) &&
            step.beforeAnswer?.some((m: any) => m.sender === "Bot" && m.text === updates[0].text)
        } else checks.mergedIntoFinal = !updates.length && reviews === 0
      }
      Object.assign(record, { checks })
      record.status = Object.values(checks).every(Boolean) ? "passed" : "unmet"
      if (record.status === "unmet") process.exitCode = 1
    } else record.status = "observed"
  } catch (e) {
    record.status = "interrupted"
    record.error = clean(String(e)).slice(0, 600)
    process.exitCode = 1
  } finally {
    await save()
    console.log(mode, record.status, record.error, run)
    db?.close()
    await app?.close().catch(() => {})
    gateway.close()
    relay.close()
  }
}
main().catch((e) => {
  console.error(e.name + ": experiment setup failed")
  process.exitCode = 1
})
