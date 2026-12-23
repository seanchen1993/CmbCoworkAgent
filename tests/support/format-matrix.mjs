/**
 * 1. On an isolated Windows desktop, run tests/support/format-native.ps1 TEMP_DIR.
 * 2. python tests/support/format-fixtures.py TEMP_DIR
 * 3. Set CMB_E2E_OUT to a test build and run
 *    node tests/support/format-matrix.mjs TEMP_DIR ordinary [optional filename regex]
 * Repeat with project, feature, private, group. Prefix each with direct- to disable tools. Reports remain in TEMP_DIR.
 * No credentials, remote models or persistent profiles.
 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { _electron } from "playwright"
import sharp from "sharp"
import { newProject } from "./deferred-attachment-e2e.mjs"
import { croppedWord } from "./document-attachment-fixtures.mjs"
import { setupChatFiles } from "./large-attachment-e2e.mjs"

const root = resolve(import.meta.dirname, "../..")
const [directory, mode, pattern = ""] = process.argv.slice(2)
const route = mode.replace(/^direct-/, "")
assert.ok(["ordinary", "project", "feature", "private", "group", "direct"].includes(route))
assert.ok(process.env.CMB_E2E_OUT, "Set CMB_E2E_OUT to a test build")
const fixtures = JSON.parse(await readFile(join(directory, "expected.json"), "utf8"))
const emfCase = "cropped-text.docx"
const rank = (name) =>
  name === ".env"
    ? 3
    : /^(long\.|many|GBK|charts|word\.doc|slides\.ppt|native)/.test(name)
      ? 0
      : /^data\./.test(name)
        ? 2
        : 1
const files = Object.keys(fixtures)
  .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, "en"))
  .filter((name) => new RegExp(pattern).test(name))
assert.ok(files.length)
const folder = await mkdtemp(join(directory, mode + "-"))
console.log("Results", folder)
const room = route === "group"
const direct = mode === "direct" || mode.startsWith("direct-")
const profile = await mkdtemp(join(tmpdir(), "matrix-"))
const models = room ? ["image-history", "qa-text"] : ["image-history"]
const env = Object.fromEntries(
  Object.entries(process.env).filter(([k]) =>
    /^(path|systemroot|windir|comspec|pathext|os|processor_architecture|number_of_processors|programfiles.*)$/i.test(
      k
    )
  )
)
let app, page, chat, editor, current
const server = createServer(async (request, response) => {
  try {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    await respond(JSON.parse(Buffer.concat(chunks)), response)
  } catch (error) {
    console.error(error)
    response.writeHead(400).end()
    process.exitCode = 1
  }
})
async function start() {
  for (const key of [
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
  env.CMB_ATTACHMENT_ON_DEMAND = "1"
  env.HOME = env.USERPROFILE
  env.TMP = env.TEMP
  env.CMB_E2E_ELECTRON_BIN = createRequire(import.meta.url)("electron")
  env.CMB_E2E_DISABLE_GPU = "1"
  env.HTTPS_PROXY = env.HTTP_PROXY = "http://127.0.0.1:9"
  env.NO_PROXY = "localhost,127.0.0.1"
  const adapter = { id: "image-e2e", name: "Image fixture", version: "1.0.0", type: "plugin" }
  const plugin = join(profile, "adapter")
  await mkdir(join(plugin, "board_core"), { recursive: true })
  await writeFile(
    join(plugin, "board_core/board_config.json"),
    JSON.stringify({
      apiVersion: 1,
      inspectCommands: { [process.platform]: { system_prompt_inject: "Test." } }
    })
  )
  const config = (name, value) =>
    writeFile(join(env.CMB_COWORK_AGENT_HOME, name), JSON.stringify(value))
  await config("plugins.json", [
    { ...adapter, path: plugin, enabled: true, skillCount: 0, mcpServerCount: 0 }
  ])
  const projects = ["image-regression", "feature-image-regression"].map((projectId) => ({
    projectId,
    name: projectId,
    projectCode: projectId,
    projectDir: projectId,
    workspacePath: profile,
    lifecycle: { status: "active", createAt: new Date().toISOString() },
    "harness-adapter": adapter
  }))
  for (const project of projects) await mkdir(join(profile, project.projectDir))
  await config("harness-board-projects.json", { version: 1, projects })
  await config("harness-board-features.v2.json", {
    version: 2,
    bindings: [
      {
        projectId: "feature-image-regression",
        featureId: "image-feature",
        selectedDeployUnitMappings: [],
        sessionContextInjectionSource: "cmbdevclaw",
        sessionWorkspace: { source: "directory", path: profile }
      }
    ]
  })
  await new Promise((done) => server.listen(0, "127.0.0.1", done))
  app = await _electron.launch({
    executablePath:
      process.platform === "win32"
        ? join(root, "tests/support/electron-launcher.cmd")
        : env.CMB_E2E_ELECTRON_BIN,
    args: [
      resolve(root, process.env.CMB_E2E_OUT, "main/index.js"),
      "--disable-gpu",
      "--proxy-server=http://127.0.0.1:9",
      "--user-data-dir=" + join(profile, "electron")
    ],
    cwd: root,
    env,
    timeout: 60000
  })
  page = await app.firstWindow()
  await page.setViewportSize({ width: 1280, height: 780 })
  await page.waitForFunction(() => Boolean(window.api?.file?.parseBytes))
  await page.evaluate(
    async ({ baseUrl, direct, models }) => {
      const api = window.api
      for (const id of models) {
        const visual = id === "image-history"
        await api.models.setCustomConfig({
          id,
          name: id,
          baseUrl,
          model: id,
          apiKey: "fixture",
          documentTools: direct ? "none" : visual ? "image" : "text",
          maxTokens: 64000,
          maxOutputTokens: 2048,
          inputModalities: visual ? ["text", "image"] : ["text"],
          ...(visual ? { imageInputLimits: { estimatedTokensPerImage: 128 } } : {})
        })
      }
      await api.models.setDefault("custom:image-history")
      await api.routing.setMode("pinned")
    },
    { baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", direct, models }
  )
  if (room || route === "private") {
    const first = await page.evaluate(async (models) => {
      const bots = []
      for (const model of models) {
        bots.push(
          await window.api.bots.create({
            name: "Probe " + model,
            modelRef: "custom:" + model,
            instructions: "Review file",
            color: "#336699",
            memoryMode: "disabled"
          })
        )
      }
      if (bots.length > 1)
        await window.api.bots.saveGroup({ name: "Probe Room", memberIds: bots.map((b) => b.id) })
      return bots[0].threadId
    }, models)
    await page.reload({ waitUntil: "domcontentloaded" })
    await page.getByText("Bots", { exact: true }).first().click()
    await page
      .getByRole("button", { name: room ? "Probe Room" : "Probe image-history", exact: true })
      .filter({ visible: true })
      .first()
      .click()
    chat = page.locator(
      room
        ? ".bot-group-composer"
        : '[data-chat-surface="bot"][data-chat-thread-id="' + first + '"]'
    )
    editor = chat.getByRole("textbox")
    await editor.waitFor()
    if (!room) await chat.getByText("Fixture ready", { exact: true }).first().waitFor()
  } else {
    const ctx =
      route === "ordinary" || direct
        ? await setupChatFiles({ app, page, workspacePath: profile }, "Matrix")
        : await newProject(page, profile, route === "feature")
    chat = ctx.chat
    editor = ctx.editor
  }
}

// Keep only exact synthetic check values and record numbers, never arbitrary prompt text.
function checks(raw, keys) {
  return Object.values(keys)
    .filter((key) => raw.includes(key))
    .map((key) => {
      const before = raw.slice(Math.max(0, raw.indexOf(key) - 45), raw.indexOf(key))
      return [before.match(/REC_\d{3}\s*$/)?.[0], key].filter(Boolean).join("")
    })
}
async function respond(body, response) {
  const turn = current
  const at = turn
    ? body.messages.findLastIndex(
        (m) => m.role === "user" && JSON.stringify(m.content).includes(turn.tag)
      )
    : -1
  const latest = body.messages.findLast(
    (m) => m.role === "user" && !String(m.content).startsWith("<bot_reply_reminder>")
  )
  let calls = []
  let content = room ? "(pass)" : "Fixture ready"
  if (at >= 0 && turn.results[body.model] && !turn.results[body.model].done) {
    const result = turn.results[body.model]
    const available = (name) => !!body.tools?.some((t) => t.function.name === name)
    const text = available("read_attachment_text")
    const image = available("view_attachment_image")
    const request = body.messages.slice(at).filter((m) => ["user", "tool"].includes(m.role))
    const raw = JSON.stringify(request)
    const snippets = checks(raw, turn.keys)
    const urls = request.flatMap((m) =>
      Array.isArray(m.content)
        ? m.content.filter((p) => p.type === "image_url").map((p) => p.image_url.url)
        : []
    )
    const colors = []
    for (const url of urls) {
      assert.match(url, /^data:image\//)
      const { channels } = await sharp(Buffer.from(url.split(",")[1], "base64")).stats()
      colors.push(channels.slice(0, 3).map((c) => Math.round(c.mean)))
    }
    const searched = raw.includes("仅提供本地检索")
    const leak =
      /MATRIX_HIDDEN_VALUE|MATRIX_SCRIPT_SECRET/.test(raw) ||
      (turn.name === emfCase && raw.includes("PRIVATE"))
    result.http.push({
      text,
      image,
      snippets,
      colors,
      leak,
      searched,
      named: raw.includes(turn.name)
    })
    if (turn.hold) await turn.hold.promise
    if (result.http.length === 1) {
      if (turn.figure && image)
        calls = [{ name: "view_attachment_image", args: { figureId: turn.figure } }]
      else if (
        text &&
        !turn.figure &&
        !turn.info &&
        snippets.length < 3 &&
        !/^sample\./.test(turn.name)
      ) {
        calls = (turn.follow ? ["TAIL_"] : ["HEAD_", "MID_"]).map((query) => ({
          name: "read_attachment_text",
          args: { op: "search", query }
        }))
      }
    }
    if (!calls.length) {
      result.done = true
      content = room ? "(pass)" : turn.reply
    }
  } else if (turn && JSON.stringify(latest)?.includes(turn.tag) && !room) {
    content = turn.reply
  }
  const base = { id: randomUUID(), model: body.model, created: 1 }
  const message = calls.length
    ? {
        role: "assistant",
        tool_calls: calls.map(({ name, args }, index) => ({
          ...(body.stream ? { index } : {}),
          id: randomUUID(),
          type: "function",
          function: { name, arguments: JSON.stringify({ position: 1, ...args }) }
        }))
      }
    : { role: "assistant", content }
  const finish = calls.length ? "tool_calls" : "stop"
  if (body.stream) {
    response.writeHead(200, { "Content-Type": "text/event-stream" })
    for (const [delta, finish_reason] of [
      [message, null],
      [{}, finish]
    ]) {
      response.write(
        "data: " +
          JSON.stringify({
            ...base,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta, finish_reason }]
          }) +
          "\n\n"
      )
    }
    response.end("data: [DONE]\n\n")
  } else {
    response.writeHead(200, { "Content-Type": "application/json" })
    response.end(
      JSON.stringify({
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, message, finish_reason: finish }]
      })
    )
  }
}

async function checkSentSheet(turn, stage) {
  const card = page.locator('button[data-file-card][aria-label^="预览文档 sheets.xlsx"]').last()
  await card.click({ timeout: 4000 })
  const panel = page.locator("[data-sent-document]")
  await panel.getByText(turn.keys.head, { exact: false }).first().waitFor({ timeout: 5000 })
  const tabs = panel.getByRole("tab")
  assert.equal(await tabs.count(), 3)
  await tabs.last().click()
  await panel.getByText(turn.keys.tail, { exact: false }).first().waitFor({ timeout: 3000 })
  assert.doesNotMatch(await panel.innerText(), /重新添加|找不到原文件|MATRIX_HIDDEN_VALUE/)
  await page.screenshot({ path: join(folder, stage + ".png") })
  await panel.press("Escape")
  await panel.waitFor({ state: "hidden", timeout: 3000 })
  results[turn.name][stage] = true
}

async function submit(name, info, follow, figure) {
  const tag = "CHECK" + randomUUID().replaceAll("-", "")
  const turn = (current = {
    tag,
    reply: "OK" + tag.slice(5),
    name,
    info,
    follow,
    figure,
    keys: fixtures[name],
    results: Object.fromEntries(models.map((model) => [model, { done: false, http: [] }]))
  })
  const verifyPreview = name === "sheets.xlsx" && !follow && !direct
  if (verifyPreview) turn.hold = Promise.withResolvers()
  const prompt = figure
    ? "查看文档第 " + figure + " 张图片"
    : follow
      ? "查 TAIL_ 结尾"
      : direct
        ? "查找所有 HEAD_、MID_ 和 TAIL_ 对应的值和记录编号"
        : "查 HEAD_ 和 MID_"
  await editor.fill(tag + " " + prompt)
  if (direct)
    await page
      .getByText("正文超出当前可用额度", { exact: false })
      .first()
      .waitFor({ state: "hidden", timeout: 2500 })
  if (route === "private") {
    if (!direct)
      await chat.locator('button[type="submit"][aria-label="发送消息"]:enabled').waitFor()
    await page.waitForTimeout(150)
  }
  await editor.press("Enter")
  const confirm = page.getByRole("button", { name: "确认发送", exact: true }).first()
  const deadline = Date.now() + 18000
  while (Object.values(turn.results).some((r) => !r.done)) {
    if (await confirm.isVisible()) await confirm.click()
    // Hold the loopback response so a green result cannot come from a fast reply.
    if (turn.hold && turn.results["image-history"].http.length) {
      try {
        await checkSentSheet(turn, "beforeReply")
        assert.equal(turn.results["image-history"].done, false)
      } finally {
        turn.hold.resolve()
        delete turn.hold
      }
    }
    const status = direct ? await page.locator("body").innerText() : ""
    const stale = "附件选区与原始版本不一致"
    const budget = "正文超出当前可用额度"
    const reason = [
      stale,
      budget,
      "只有图片，没有可发送的正文",
      "无法读取正文",
      "无法完整发送正文",
      "没有可发送的正文",
      "正文较长，请在问题中指定关键词或页码"
    ].find((label) => status.includes(label))
    if (reason && (reason === stale || reason === budget || status.includes("「" + name + "」"))) {
      results[name].blockReason = reason
      assert.ok(models.every((id) => turn.results[id].http.length === 0))
      const dismiss = page.getByRole("button", { name: "Dismiss error" }).first()
      if (await dismiss.isVisible()) await dismiss.click()
      await chat.getByRole("button", { name: "移除附件 " + name, exact: true }).click()
      await editor.fill("")
      await chat.locator("[data-draft-attachment]").waitFor({ state: "detached" })
      current = undefined
      return reason === stale ? "invalid-selection" : null
    }
    if (Date.now() > deadline) {
      throw new Error("Timeout " + JSON.stringify(turn.results))
    }
    await page.waitForTimeout(70)
  }
  if (!room) await chat.getByText(turn.reply, { exact: true }).first().waitFor({ timeout: 6000 })
  await page.waitForTimeout(room ? 240 : route === "private" ? 440 : 70)
  if (verifyPreview) {
    assert.equal(results[name].beforeReply, true)
    await checkSentSheet(turn, "afterReply")
  }
  current = undefined
  return turn.results
}

async function run(name, row) {
  assert.equal(basename(name), name)
  if (name === emfCase) await writeFile(join(folder, name), croppedWord(Object.values(fixtures[name])))
  await app.evaluate(
    ({ dialog }, path) => {
      const original = dialog.showOpenDialog
      dialog.showOpenDialog = async () => {
        dialog.showOpenDialog = original
        return { canceled: false, filePaths: [path] }
      }
    },
    name === emfCase ? join(folder, name) : resolve(directory, "files", name)
  )
  const start = Date.now()
  await chat.getByRole("button", { name: room ? "添加群附件" : "添加文件", exact: true }).click()
  const card = chat.locator("[data-draft-attachment]").first()
  if (name === ".env") {
    for (let i = 0; i < 60 && !(await card.count()); i++) {
      if (/受保护|敏感文件/.test(await page.locator("body").innerText())) {
        row.protected = true
        return
      }
      await page.waitForTimeout(75)
    }
  }
  await card
    .getByRole("button", { name: "移除附件 " + name, exact: true })
    .waitFor({ timeout: 10000 })
  row.cardMs = Date.now() - start
  const preview = card.locator("[data-file-card]")
  const info = !!(await card.locator('[aria-label^="查看文件信息 "]').count())
  row.info = info
  if (await preview.count()) {
    await preview.click()
    const panel = page.locator("[data-attachment-preview]")
    await panel.waitFor()
    if (name === emfCase) {
      await panel.getByText(fixtures[name].tail, { exact: false }).last().waitFor({ timeout: 15000 })
      assert.doesNotMatch(await panel.innerText(), /MATRIX_HIDDEN_VALUE|PRIVATE/)
    }
    for (let i = 0; i < 30; i++) {
      const data = await panel.innerText()
      const media = await panel.locator("img,object,canvas").count()
      const snippets = checks(data, fixtures[name])
      row.preview = { media, snippets, info: data.includes("暂不支持预览") }
      if (/^GBK\./.test(name)) row.preview.chinese = data.includes("数据核对")
      if (snippets.length || media || /暂不支持预览|失败|重新添加|无法/.test(data)) break
      await page.waitForTimeout(65)
    }
    await panel.press("Escape")
    await panel.waitFor({ state: "hidden", timeout: 3000 })
  } else {
    await card.locator("img").first().waitFor({ timeout: 1500 })
    row.image = true
  }
  row.previewMs = Date.now() - start - row.cardMs
  const onlyImages = ["images.pptx", "scanned.pdf"].includes(name)
  row.first = await submit(name, info, false, onlyImages ? 1 : 0)
  if (name === emfCase) {
    assert.deepEqual(row.preview.snippets, Object.values(fixtures[name]))
    assert.ok(row.first && row.first !== "invalid-selection")
  }
  if (!row.first || row.first === "invalid-selection") {
    row.blocked = true
    return
  }
  const requests = row.first["image-history"].http
  if (requests.length > 1) row.follow = await submit(name, info, true, onlyImages ? 3 : 0)
  if (name === emfCase && direct) {
    for (const id of models) {
      const http = row.first[id].http
      assert.equal(http.length, 1)
      assert.deepEqual(http[0].snippets, [])
      assert.ok(!http[0].leak && !http[0].colors.length)
    }
  }
  if (name === emfCase && !direct) {
    for (const id of models) {
      for (const turn of [row.first, row.follow]) {
        const http = turn[id].http
        assert.equal(http.length, 2)
        assert.deepEqual(http[0].snippets, [])
        assert.ok(http.every(request => !request.leak && !request.colors.length))
        const keys = fixtures[name]
        for (const key of turn === row.first ? [keys.head, keys.mid] : [keys.tail])
          assert.ok(http[1].snippets.includes(key), "Missing Word text from a cropped drawing")
      }
    }
  }
  if (name === "many.pptx" && !direct) row.forty = await submit(name, info, true, 40)
  row.totalMs = Date.now() - start
}

const results = {}
try {
  await start()
  page.setDefaultTimeout(10000)
  for (const name of files) {
    const row = (results[name] = {})
    try {
      await run(name, row)
    } catch (e) {
      row.error = String(e).slice(0, 400)
      await page.screenshot({ path: join(folder, name + ".png") }).catch(() => {})
      process.exitCode = 1
    }
    console.log(name, JSON.stringify(row))
    await writeFile(join(folder, "results.json"), JSON.stringify(results, null, 2))
    if (row.error) break
  }
} finally {
  current?.hold?.resolve()
  server.close()
  try {
    await app?.close()
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
