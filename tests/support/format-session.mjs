import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import {createServer as httpsServer} from "node:https"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { _electron } from "playwright"
import { openBotChats } from "./open-bot-chats.cjs"
import { newProject } from "./deferred-attachment-e2e.mjs"
import { setupChatFiles } from "./large-attachment-e2e.mjs"

const root = resolve(import.meta.dirname, "../..")

export async function withFormatSession({ route, direct = false, defaultTools = false, respond, onError, tls, preparePlugins }, run) {
  const room = route === "group"
  const profile = await mkdtemp(join(tmpdir(), "matrix-"))
  const models = room ? ["image-history", "qa-text"] : ["image-history"]
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      (process.platform === "linux" && (k === "DISPLAY" || k === "XAUTHORITY")) ||
      /^(path|systemroot|windir|comspec|pathext|os|processor_architecture|number_of_processors|programfiles.*)$/i.test(
        k
      )
    )
  )
  let app, page, chat, editor
  let server
  const handle = async (request, response) => {
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      await respond(JSON.parse(Buffer.concat(chunks)), response)
    } catch (error) {
      onError(error)
      response.writeHead(400).end()
      process.exitCode = 1
    }
  }
  async function start() {
    if (tls === undefined && !direct) tls = await loopbackTls(profile)
    server = tls ? httpsServer({ key: tls.key, cert: tls.cert }, handle) : createServer(handle)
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
    if(tls) env.NODE_EXTRA_CA_CERTS=tls.caPath
    const packaged = process.env.CHAT_ATTACHMENT_PACKAGED_EXECUTABLE
    env.HOME = env.USERPROFILE
    env.TMP = env.TEMP
    env.CMB_E2E_ELECTRON_BIN = process.platform === "linux" && packaged
      ? packaged
      : createRequire(import.meta.url)("electron")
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
    await preparePlugins?.({ profile, plugin, home: env.CMB_COWORK_AGENT_HOME })
    app = await _electron.launch({
      executablePath: packaged || (process.platform === "win32"
        ? join(root, "tests/support/electron-launcher.cmd")
        : env.CMB_E2E_ELECTRON_BIN),
      args: [
        ...(packaged ? [] : [resolve(root, process.env.CMB_E2E_OUT, "main/index.js")]),
        "--disable-gpu",
        "--proxy-server=http://127.0.0.1:9",
        "--user-data-dir=" + join(profile, "electron")
      ],
      cwd: root,
      env,
      timeout: 60000
    })
    page = await app.firstWindow()
    if (packaged) {
      // Match the stream harness. Isolate the empty test profile from corporate SSO.
      // The model, attachment, permission and file-runtime IPC handlers stay intact.
      await app.evaluate(async ({ app, BrowserWindow, ipcMain }) => {
        if (!app.isPackaged) throw Error("Expected packaged app")
        ipcMain.removeHandler("open-login-page")
        ipcMain.handle("open-login-page", () => undefined)
        await BrowserWindow.getAllWindows()[0].loadFile(app.getAppPath() + "/out/renderer/index.html")
      })
    }
    await page.setViewportSize({ width: 1280, height: 780 })
    await page.waitForFunction(() => Boolean(window.api?.file?.parseBytes))
    if (!(await page.evaluate(() => window.api.attachmentOnDemand)))
      throw Error("Desktop attachment processing must be enabled by default")
    await page.evaluate(
      async ({ baseUrl, direct, defaultTools, models }) => {
        const api = window.api
        for (const id of models) {
          const visual = id === "image-history"
          await api.models.setCustomConfig({
            id,
            name: id,
            baseUrl,
            model: id,
            apiKey: "fixture",
            ...(defaultTools ? {} : { documentTools: direct ? "none" : visual ? "image" : "text" }),
            maxTokens: 64000,
            maxOutputTokens: 2048,
            inputModalities: visual ? ["text", "image"] : ["text"],
            ...(visual ? { imageInputLimits: { estimatedTokensPerImage: 128 } } : {})
          })
        }
        await api.models.setDefault("custom:image-history")
        await api.routing.setMode("pinned")
      },
      { baseUrl: (tls ? "https" : "http") + "://127.0.0.1:" + server.address().port + "/v1", direct, defaultTools, models }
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
      const chats = await openBotChats(page)
      await chats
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
        route === "ordinary" || route === "direct"
          ? await setupChatFiles({ app, page, workspacePath: profile }, "Matrix")
          : await newProject(page, profile, route === "feature")
      chat = ctx.chat
      editor = ctx.editor
    }
  }

  try {
    await start()
    page.setDefaultTimeout(10000)
    await run({ app, page, chat, editor, models, home: env.CMB_COWORK_AGENT_HOME })
  } finally {
    server?.close()
    try {
      await app?.close()
    } finally {
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  }
}

// Only for isolated loopback responders that issue fixed fixture programs.
export async function approveGroupPrograms(app) {
  await app.evaluate(({dialog}) => {
    const original = dialog.showMessageBox
    dialog.showMessageBox = async (win, options) => {
      if (!options?.message?.startsWith("群聊 Bot ")) return original(win, options)
      if (!options.detail.includes("整件") || !options.detail.includes("127.0.0.1")) return { response: 0 }
      globalThis.groupApprovals = (globalThis.groupApprovals || 0) + 1
      return { response: 1 }
    }
  })
}

export async function pickFile(app, chat, path, room = false) {
  await app.evaluate(({ dialog }, path) => {
    const original = dialog.showOpenDialog
    dialog.showOpenDialog = async () => {
      dialog.showOpenDialog = original
      return { canceled: false, filePaths: [path] }
    }
  }, path)
  const start = Date.now()
  await chat.getByRole("button", { name: room ? "添加群附件" : "添加文件", exact: true }).click()
  return start
}

export function reply(body, response, content, calls = []) {
  const base = { id: randomUUID(), model: body.model, created: 1 }
  const message = calls.length
    ? {
        role: "assistant",
        tool_calls: calls.map(({ name, args, id }, index) => ({
          ...(body.stream ? { index } : {}),
          id: id ?? randomUUID(),
          type: "function",
          function: { name, arguments: JSON.stringify(args) }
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

export async function loopbackTls(dir) {
  const caPath = join(dir, "local.pem"),
    privatePath = join(dir, "private.pem")
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      privatePath,
      "-out",
      caPath,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1"
    ],
    { stdio: "ignore" }
  )
  return { caPath, cert: await readFile(caPath), key: await readFile(privatePath) }
}
