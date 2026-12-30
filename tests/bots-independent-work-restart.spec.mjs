// Run after npm run build. Uses isolated Electron processes and a local deterministic model.
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
const root = process.cwd(),
  req = createRequire(join(root, "package.json")),
  { _electron } = req("playwright")
const profile = await mkdtemp(join(tmpdir(), "bot-quit-profile-")),
  env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        /^(path|systemroot|windir|comspec|pathext)$/i.test(key)
      )
    ),
    CMB_E2E_DISABLE_GPU: "1",
    CMB_COWORK_TRACE_STORAGE_MODE: "off"
  }
for (const key of [
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "CMB_COWORK_AGENT_HOME",
  "TEMP"
]) {
  env[key] = join(profile, key)
  await mkdir(env[key])
}
Object.assign(env, {
  TMP: env.TEMP,
  HTTPS_PROXY: "http://127.0.0.1:9",
  HTTP_PROXY: "http://127.0.0.1:9",
  NO_PROXY: "127.0.0.1,localhost"
})
let releaseResult = false,
  writeRequests = 0,
  seenReceipts = 0,
  held = false,
  app,
  page,
  work,
  tid,
  db
const srv = createServer(async (req, res) => {
  let raw = ""
  for await (const c of req) raw += c
  const b = JSON.parse(raw),
    child = b.messages?.some(
      (m) =>
        m.role === "system" &&
        JSON.stringify(m.content).includes("You are ALREADY inside independent task")
    )
  let call = null
  if (child) {
    const result = b.messages.find((m) => m.role === "tool" && m.tool_call_id === "only-once")
    if (!result) {
      writeRequests++
      call = {
        id: "only-once",
        type: "function",
        function: {
          name: "write_file",
          arguments: JSON.stringify({ file_path: join(workDir, "proof.txt"), content: "once" })
        }
      }
    } else {
      seenReceipts++
      if (!releaseResult) {
        held = true
        return
      }
    }
  }
  const common = { id: "fixture", model: b.model, created: 1 },
    content = "已完成。"
  if (b.stream) {
    res.writeHead(200, { "content-type": "text/event-stream" })
    for (const [i, d] of [
      call
        ? { role: "assistant", tool_calls: [{ index: 0, ...call }] }
        : { role: "assistant", content },
      {}
    ].entries())
      res.write(
        "data: " +
          JSON.stringify({
            ...common,
            object: "chat.completion.chunk",
            choices: [
              { index: 0, delta: d, finish_reason: i ? (call ? "tool_calls" : "stop") : null }
            ]
          }) +
          "\n\n"
      )
    res.end("data: [DONE]\n\n")
  } else
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(
        JSON.stringify({
          ...common,
          object: "chat.completion",
          choices: [
            {
              index: 0,
              finish_reason: call ? "tool_calls" : "stop",
              message: {
                role: "assistant",
                content: call ? null : content,
                ...(call ? { tool_calls: [call] } : {})
              }
            }
          ]
        })
      )
})
const workDir = join(profile, "work")
await mkdir(workDir)
await new Promise((r) => srv.listen(0, "127.0.0.1", r))
async function boot() {
  app = await _electron.launch({
    executablePath: req("electron"),
    args: [
      ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
      join(root, "out/main/index.js"),
      "--disable-gpu",
      "--proxy-server=http://127.0.0.1:9",
      "--user-data-dir=" + join(profile, "electron")
    ],
    cwd: root,
    env,
    timeout: 45000
  })
  page = await app.firstWindow()
  await page.waitForFunction(() => !!window.api?.bots?.works)
  if (process.platform === "darwin") {
    const isolated = await app.evaluate(
      ({ app }) =>
        app.commandLine.hasSwitch("use-mock-keychain") &&
        process.env.CMB_COWORK_TRACE_STORAGE_MODE === "off"
    )
    assert.ok(isolated)
    console.log("macOS test keychain enabled; local trace off")
  }
}
async function until(fn) {
  for (let i = 0; i < 220; i++) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 240))
  }
  throw Error("timeout " + JSON.stringify(state()))
}
const state = () =>
  db
    ?.prepare(
      "select state,error,claimed_board_epoch,continuation_checkpoint_id,work_restart_checkpoint from bot_tasks where id=?"
    )
    .get(tid)
try {
  await boot()
  const baseUrl = "http://127.0.0.1:" + srv.address().port + "/v1"
  const bot = await page.evaluate(async (baseUrl) => {
    const a = window.api
    await a.models.setCustomConfig({
      id: "fixture",
      name: "fixture",
      baseUrl,
      model: "fixture",
      apiKey: "fixture",
      maxTokens: 64000,
      maxOutputTokens: 1000
    })
    await a.models.setDefault("custom:fixture")
    await a.routing.setMode("pinned")
    return a.bots.create({
      name: "Restart",
      instructions: "",
      color: "#168bea",
      memoryMode: "disabled",
      modelRef: "custom:fixture"
    })
  }, baseUrl)
  const r = await page.evaluate(
    ({ botId, path }) =>
      window.api.bots.works.create({
        botId,
        operationId: "restart-smoke",
        title: "Restart smoke",
        goal: "写入一次测试文件后汇报",
        workspace: { kind: "directory", path }
      }),
    { botId: bot.id, path: workDir }
  )
  work = r.work
  tid = r.task.id
  db = new DatabaseSync(join(env.CMB_COWORK_AGENT_HOME, "bots/control.sqlite"), { readOnly: true })
  await until(async () => {
    if (held) return true
    await page.evaluate(
      async ({ threadId, path }) => {
        const a = window.api.sandbox
        for (const r of await a.getPendingApprovals(threadId)) {
          if (JSON.stringify(r).includes(path))
            a.sendApprovalDecision({
              requestId: r.id,
              type: "approve",
              tool_call_id: r.tool_call.id
            })
        }
      },
      { threadId: work.threadId, path: join(workDir, "proof.txt") }
    )
    return false
  })
  assert.ok(state().work_restart_checkpoint)
  assert.equal(await readFile(join(workDir, "proof.txt"), "utf8"), "once")
  await page.evaluate(() => window.electron.setWindowCloseBehavior("minimize-to-tray"))
  const mainWindow = await app.browserWindow(page)
  await mainWindow.evaluate(window => window.close())
  await until(() => mainWindow.evaluate(window => !window.isDestroyed() && !window.isVisible()))
  assert.equal(state().state, "running", "closing to tray must leave the same work running")
  assert.ok(state().work_restart_checkpoint)
  console.log("PASS closing the window keeps its process and independent work alive")

  await app.close()
  app = null
  assert.equal(state().state, "queued")
  await boot()
  await page.evaluate(() => window.api.bots.snapshot())
  await until(() => seenReceipts >= 2 && state().state === "running" && state().work_restart_checkpoint)
  assert.equal(writeRequests, 1)
  const crashed = app.waitForEvent("close")
  assert.ok(app.process().kill("SIGKILL"))
  await crashed
  app = null

  releaseResult = true
  await boot()
  await page.evaluate(() => window.api.bots.snapshot())
  await until(() => ["completed", "failed", "interrupted"].includes(state().state))
  assert.equal(state().state, "completed")
  assert.equal(writeRequests, 1)
  assert.ok(seenReceipts >= 3)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM bot_tasks WHERE work_id=?").get(work.id).n, 1)
  assert.equal(await readFile(join(workDir, "proof.txt"), "utf8"), "once")
  console.log("PASS original task after graceful exit and a second process crash, one write request")
} finally {
  await app?.close().catch(() => {})
  db?.close()
  srv.closeAllConnections()
  await new Promise((r) => srv.close(r))
  await rm(profile, { recursive: true, force: true })
}
