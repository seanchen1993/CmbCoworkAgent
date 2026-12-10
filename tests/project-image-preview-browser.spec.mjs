import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import { createRequire } from "node:module"
import { execFileSync } from "node:child_process"
import { _electron } from "playwright"
import { build, preview } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import sharp from "sharp"
import ts from "typescript"

const root = resolve(import.meta.dirname, "..")
const sourcePath = join(root, "src/renderer/src/components/chat/ChatContainer.tsx")
const baselineRef = process.env.PROJECT_IMAGE_PREVIEW_BASELINE_REF
const source = baselineRef
  ? execFileSync(
      "git",
      ["show", baselineRef + ":src/renderer/src/components/chat/ChatContainer.tsx"],
      { cwd: root, encoding: "utf8" }
    )
  : await readFile(sourcePath, "utf8")
const parsed = ts.createSourceFile(
  sourcePath,
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
)
const container = parsed.statements.find(
  (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === "ChatContainer"
)
assert.ok(container?.body, "the production ChatContainer function must be available")
const declarations = new Map()
for (const statement of container.body.statements) {
  if (!ts.isVariableStatement(statement)) continue
  for (const declaration of statement.declarationList.declarations) {
    if (ts.isIdentifier(declaration.name) && declaration.initializer) {
      declarations.set(declaration.name.text, declaration.initializer.getText(parsed))
    }
  }
}
const productionDeclarations = ["desktopImageSurface", "allowWorkspaceImages", "presentUserImages"]
  .filter((name) => name !== "desktopImageSurface" || declarations.has(name))
  .map((name) => {
    assert.ok(declarations.has(name), "missing production image declaration " + name)
    return "const " + name + " = " + declarations.get(name)
  })
  .join("\n")

// Execute the production ChatContainer presentation expressions with the actual
// message bubble, image gallery and dialog. IPC bytes are deterministic here;
// chat-attachment-e2e.spec.mjs covers their persisted Electron ownership.
const fixture = await mkdtemp(join(root, "tests", "project-image-preview-"))
let server
let browser
let page
try {
  const pixels = await sharp({
    create: { width: 12, height: 6, channels: 3, background: "blue" }
  })
    .png()
    .toBuffer()
  const url = "data:image/png;base64," + pixels.toString("base64")
  await writeFile(
    join(fixture, "index.html"),
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><body><main id="root"></main><script type="module" src="./main.tsx"></script></body></html>'
  )
  await writeFile(
    join(fixture, "main.tsx"),
    `
    import React, { useCallback, useState } from "react"
    import { createRoot } from "react-dom/client"
    import "/src/renderer/src/index.css"
    import { MessageImageGallery } from "/src/renderer/src/components/chat/MessageImageGallery.tsx"
    import { AttachmentImagePreview } from "/src/renderer/src/components/chat/AttachmentImagePreview.tsx"
    import { MessageBubble } from "/src/renderer/src/components/chat/MessageBubble.tsx"
    import { ChatUserImagePresentationContext } from "/src/renderer/src/components/chat/chat-presentation-context.ts"
    import type { Message } from "/src/renderer/src/types.ts"
    function Conversation({ surface, readOnly }) {
      const threadId = "project-preview-thread"
      const workspacePath = "C:/fixture/project"
      const imageIncarnation = "uuid:project-preview"
      const managedTurn = surface === "bot" ? {} : undefined
      const managedUpload = Boolean(managedTurn)
      const desktopWorkId = undefined
      const linkedImageHistory = false
      const parentImagePresentation = surface === "bot"
        ? () => <div data-testid="bot-images">Bot-owned images</div> : undefined
      ${productionDeclarations}
      return <div data-surface={surface} data-workspace-images={String(allowWorkspaceImages)}>
        <ChatUserImagePresentationContext.Provider value={presentUserImages}>
          <MessageBubble threadId={threadId} isLoading={false} isStreaming={false}
            message={{ id: "project-image-message", role: "user", content: "请查看项目图片",
              hasChatImages: true, created_at: new Date(0) }} />
        </ChatUserImagePresentationContext.Provider>
      </div>
    }
    function Fixture() {
      const [surface, setSurface] = useState(new URLSearchParams(location.search).get("surface") ?? "default")
      const [readOnly, setReadOnly] = useState(false)
      const [mounted, setMounted] = useState(true)
      return <main className="p-6">
        <select aria-label="会话类型" value={surface} onChange={event => setSurface(event.target.value)}>
          {["default", "harness-project", "harness-feature-session", "bot", "btw", "requirement-session"]
            .map(name => <option key={name}>{name}</option>)}
        </select>
        <label><input type="checkbox" checked={readOnly} onChange={event => setReadOnly(event.target.checked)} />只读历史</label>
        <button onClick={() => setMounted(value => !value)}>切换挂载</button>
        {mounted && <Conversation key={surface + readOnly} surface={surface} readOnly={readOnly} />}
      </main>
    }
    const draftFiles = [
      { filename: "报告.docx", embeddedImages: [{ id: "first" }] },
      { filename: "报告.docx", botInputId: "second", embeddedImageCount: 20 },
      { filename: "photo.png", image: { id: "photo" } }
    ]
    function DraftFixture() {
      return draftFiles.map((file, index) => <section key={index} data-draft={index}>
        <AttachmentImagePreview attachment={file} read={window.readDraftPreview} />
      </section>)
    }
    createRoot(document.querySelector("#root")).render(
      location.search === "?draft" ? <DraftFixture /> : <Fixture />
    )
  `
  )
  // Compile once so Electron reloads exercise the UI without waiting for dev-server transforms.
  const viteOptions = {
    root,
    configFile: false,
    cacheDir: join(fixture, "cache"),
    logLevel: "error",
    plugins: [react({ include: /\.[jt]sx$/ }), tailwindcss()],
    resolve: { alias: { "@": resolve(root, "src/renderer/src") } },
    build: {
      outDir: join(fixture, "compiled"),
      target: "chrome108",
      minify: false,
      reportCompressedSize: false,
      rollupOptions: { input: join(fixture, "index.html") }
    }
  }
  await build(viteOptions)
  server = await preview({ ...viteOptions, preview: { host: "127.0.0.1", port: 0 } })
  const electronMain = join(fixture, "electron-main.cjs")
  await writeFile(
    electronMain,
    `
    const { app, BrowserWindow } = require("electron")
    let window
    app.whenReady().then(() => {
      window = new BrowserWindow({ width: 1100, height: 800, show: true,
        webPreferences: { contextIsolation: true, nodeIntegration: false } })
      window.loadURL("about:blank")
    })
  `
  )
  const electronBin = createRequire(import.meta.url)("electron")
  const env = { ...process.env, CMB_E2E_ELECTRON_BIN: electronBin, CMB_E2E_DISABLE_GPU: "1" }
  delete env.ELECTRON_RUN_AS_NODE
  browser = await _electron.launch({
    executablePath:
      process.platform === "win32"
        ? join(root, "tests/support/electron-launcher.cmd")
        : electronBin,
    args: [electronMain, "--disable-gpu", "--user-data-dir=" + join(fixture, "electron-profile")],
    cwd: root,
    env,
    timeout: 60_000
  })
  page = await browser.firstWindow()
  page.setDefaultTimeout(60_000)
  const pageErrors = []
  page.on("pageerror", (error) => {
    pageErrors.push(String(error))
    console.error("Preview renderer error:", error)
  })
  await page.addInitScript(
    ({ url }) => {
      window.imageReads = []
      window.draftReads = []
      window.readDraftPreview = async file => {
        const id = file.botInputId ?? file.image?.id ?? file.embeddedImages[0].id
        window.draftReads.push(id)
        if (id === "second") return new Promise(resolve => {
          window.finishDraftRead = filename => resolve([{ filename, url }])
        })
        return [{ filename: file.filename, url }]
      }
      window.api = {
        file: {
          readMessageChatImages: async (request) => {
            window.imageReads.push(request)
            return [{ filename: "project.png", url }]
          }
        }
      }
    },
    { url }
  )
  const origin = server.resolvedUrls.local[0]
  const path = relative(root, join(fixture, "index.html")).replaceAll("\\", "/")
  await page.goto(origin + path + "?draft", { waitUntil: "domcontentloaded", timeout: 90_000 })
  const report = page.locator('[data-draft="1"]')
  const toggle = report.getByRole("button", { name: "含 20 张图", exact: true })
  await page.getByRole("button", { name: "预览图片 photo.png", exact: true }).waitFor()
  assert.deepEqual(await page.evaluate(() => window.draftReads), ["photo"])
  await toggle.click()
  await page.waitForFunction(() => window.draftReads.length === 2)
  await toggle.click()
  await toggle.click()
  await page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await page.evaluate(() => window.finishDraftRead("current.png"))
  await report.getByRole("button", { name: "预览图片 current.png", exact: true }).waitFor()
  assert.deepEqual(await page.evaluate(() => window.draftReads), ["photo", "second"])
  await toggle.click()
  assert.equal(await report.locator("img").count(), 0)
  await toggle.click()
  await page.waitForFunction(() => window.draftReads.length === 3)
  await toggle.click()
  await page.evaluate(() => window.finishDraftRead("stale.png"))
  await toggle.click()
  await page.waitForFunction(() => window.draftReads.length === 4)
  await page.evaluate(() => window.finishDraftRead("fresh.png"))
  await report.getByRole("button", { name: "预览图片 fresh.png", exact: true }).waitFor()
  assert.equal(await page.getByRole("button", { name: "预览图片 stale.png" }).count(), 0)
  for (const surface of ["default", "harness-project", "harness-feature-session"]) {
    console.log("Checking image preview for " + surface)
    await page.goto(origin + path + "?surface=" + surface, {
      waitUntil: "domcontentloaded",
      timeout: 90_000
    })
    const conversation = page.locator("[data-surface]")
    await conversation.waitFor()
    await verifyPreview(page)
    assert.equal(await conversation.getAttribute("data-workspace-images"), "true")
    assert.deepEqual(await page.evaluate(() => window.imageReads[0]), {
      threadId: "project-preview-thread",
      messageId: "project-image-message",
      incarnation: "uuid:project-preview",
      workspacePath: "C:/fixture/project"
    })
    await page.getByLabel("只读历史").check()
    assert.equal(await conversation.getAttribute("data-workspace-images"), "false")
    await verifyPreview(page)
    await page.getByRole("button", { name: "切换挂载" }).click()
    assert.equal(await page.getByTestId("message-image-gallery").count(), 0)
    await page.getByRole("button", { name: "切换挂载" }).click()
    await verifyPreview(page)
    await page.reload({ waitUntil: "domcontentloaded", timeout: 90_000 })
    await verifyPreview(page)
  }
  const reads = await page.evaluate(() => window.imageReads.length)
  await page.getByLabel("会话类型").selectOption("bot")
  await page.getByTestId("bot-images").waitFor()
  assert.equal(await page.getByTestId("message-image-gallery").count(), 0)
  assert.equal(await page.evaluate(() => window.imageReads.length), reads)
  for (const surface of ["btw", "requirement-session"]) {
    await page.getByLabel("会话类型").selectOption(surface)
    assert.equal(
      await page.locator("[data-surface]").getAttribute("data-workspace-images"),
      "false"
    )
    assert.equal(await page.getByTestId("message-image-gallery").count(), 0)
  }
  assert.deepEqual(pageErrors, [])
  console.log(
    "Ordinary and both project surfaces displayed message images, opened previews and restored after remount/reload; read-only and Bot ownership passed"
  )
} catch (error) {
  console.error(
    "Preview fixture state:",
    await page
      ?.evaluate(() => ({
        body: document.body.innerText.slice(-3000),
        reads: window.imageReads,
        gallery: document.querySelector('[data-testid="message-image-gallery"]')?.outerHTML
      }))
      .catch((cause) => String(cause))
  )
  throw error
} finally {
  try {
    await browser?.close()
  } finally {
    try {
      await server?.close()
    } finally {
      await rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  }
}

async function verifyPreview(page) {
  const button = page.getByRole("button", { name: "预览图片 project.png", exact: true })
  await button.waitFor({ state: "visible", timeout: 10_000 })
  await page.waitForFunction(() => {
    const image = document.querySelector('[data-testid="message-image-gallery"] img')
    return image?.complete && image.naturalWidth === 12 && image.naturalHeight === 6
  })
  await button.click()
  const dialog = page.getByRole("dialog")
  await dialog.waitFor({ state: "visible" })
  assert.equal(await dialog.getByRole("img", { name: "project.png" }).count(), 1)
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })
}
