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
    import "/src/renderer/src/components/bots/bots.css"
    import { THREAD_ATTACHMENT_SURFACES } from "/src/renderer/src/lib/composer-file-jobs.ts"
    import { AttachmentReceipt, MessageImageGallery } from "/src/renderer/src/components/chat/MessageImageGallery.tsx"
    import { DocumentPreviewSlot } from "/src/renderer/src/components/panels/DocumentPreviewSlot.tsx"
    import { useDocumentPanel, closeDocumentPanel } from "/src/renderer/src/lib/document-preview-panel"
    import { OverlayDrawer } from "/src/renderer/src/components/panels/OverlayDrawer.tsx"
    import { rememberDraftDocument, useDraftDocumentLifetime } from "/src/renderer/src/lib/draft-document-tickets.ts"
    import { DraftAttachmentCard } from "/src/renderer/src/components/chat/AttachmentCard.tsx"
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
        ? () => ({ gallery: <div data-testid="bot-images">Bot-owned images</div>, receipt: (
            <AttachmentReceipt scope={{version: 1, mode: "text", capability: "text", modelId: "test", omittedImages: 2}}
              status="rejected" />
          ) }) : undefined
      ${productionDeclarations}
      return <div data-chat-surface={surface} data-surface={surface} data-workspace-images={String(allowWorkspaceImages)}>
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
      const open = useDocumentPanel(surface, false, "work", showPanel)
      return <main className="relative flex h-screen"><div className="min-w-0 flex-1 overflow-auto p-6">
        <select aria-label="会话类型" value={surface} onChange={event => setSurface(event.target.value)}>
          {["default", "harness-project", "harness-feature-session", "bot", "btw", "requirement-session"]
            .map(name => <option key={name}>{name}</option>)}
        </select>
        <label><input type="checkbox" checked={readOnly} onChange={event => setReadOnly(event.target.checked)} />只读历史</label>
        <button onClick={() => setMounted(value => !value)}>切换挂载</button>
        {mounted && <Conversation key={surface + readOnly} surface={surface} readOnly={readOnly} />}
      </div>
        {open && <OverlayDrawer open title="文件预览" nonModal dockedSidebarWidth={0} onClose={closeDocumentPanel}>
          <DocumentPreviewSlot />
        </OverlayDrawer>}
      </main>
    }
    const prefix = 'Original file retained at "/private".\\n\\n第二份报告'
    const showPanel = () => {}
    const draftFiles = [
      { filename: "报告.docx", content: "第一份报告", embeddedImages: [{ id: "first" }] },
      { filename: "报告.docx", botInputId: "second", embeddedImageCount: 20, filePath: "/private",
        content: prefix + "【图 1】原文【图 1】" + "正文".repeat(20000), truncated: true,
        figureAnchors: [{ start: prefix.length, end: prefix.length + 5, index: 0 }] },
      { filename: "photo.png", content: "", image: { id: "photo" } },
      { filename: "notes.txt", content: "<img src=x>原样文本" },
      { filename: "legacy.DOC", fileInfoOnly: true, size: 238, content: "hidden" },
      { filename: "scan.pdf", botInputId: "scan", content: "", embeddedImageCount: 1 },
      { filename: "short.txt", content: "", attachmentId: "a", draftTextToken: "t", truncated: true }
    ]
    const scoped = ["left", "right"].map(id => ({
      filename: "same.txt", attachmentId: id, draftTextToken: "proof-" + id,
      content: "excerpt-" + id, size: 2048
    }))
    if (location.search === "?draft") for (const file of scoped) {
      rememberDraftDocument(file, { token: file.attachmentId, attachmentId: file.attachmentId, attempt: 1 })
    }
    import { beginOpenResourcePreviewIntent, emitOpenResourcePreview } from "/src/renderer/src/lib/resource-preview-events"
    import { useResourcePreviewRequest } from "/src/renderer/src/lib/use-resource-preview-request"
    function DraftFixture() {
      const resource = useResourcePreviewRequest("fixture")
      window.activeWorkspaceFile = resource.request?.filePath
      window.delayWorkspace = () => {
        const intentId = beginOpenResourcePreviewIntent("fixture")
        window.returnWorkspace = () => emitOpenResourcePreview({ threadId: "fixture",
          filePath: "old.md", workspacePathKind: "relative", intentId })
      }
      window.requestFile = threadId => emitOpenResourcePreview({ threadId, filePath: "new.md",
        workspacePathKind: "relative" })
      const [live, setLive] = useState(scoped)
      window.removeScoped = () => setLive([scoped[0]])
      useDraftDocumentLifetime("fixture", live)
      const [projection, setProjection] = useState()
      window.project = setProjection
      const open = useDocumentPanel("bots", false, "work", showPanel)
      return <main className="relative flex h-screen">
        <div className="flex-1 min-w-0 overflow-auto">
        <textarea aria-label="输入草稿" />
        {[...draftFiles, ...live].map((file, index) => <section key={index} data-draft={index}>
        <DraftAttachmentCard file={file} textPreview={index === 6 ? projection : undefined} onRemove={() => {}} read={window.readDraftPreview} />
      </section>)}
        </div>
        {open && <OverlayDrawer open title="文件预览" nonModal dockedSidebarWidth={0} onClose={() => {}}>
          <DocumentPreviewSlot />
        </OverlayDrawer>}
      </main>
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
      window.previewQueries = []
      window.readDraftPreview = async (file, query) => {
        const id = file.botInputId ?? file.image?.id ?? file.embeddedImages[0].id
        window.draftReads.push(id)
        if (id === "second" && query.kind === "thumbnail" && !window.autoRead) return new Promise(resolve => {
          window.finishDraftRead = () => resolve(query.ids.map(id => ({ id, url })))
        })
        return query.ids.map(id => ({ id, url }))
      }
      window.api = {
        file: {
          readDraftDocument: async ({ token }) => token === "left"
            ? new Promise(resolve => { window.finishSnapshot = () => resolve({ content: "late snapshot" }) })
            : { content: "full snapshot" },
          releaseDraftDocument: async ({ token }) => { window.released = token },
          previewMessageDocument: async (request, query) => {
            window.sentReads = (window.sentReads ?? 0) + 1
            if (window.failDocument) throw new Error("offline")
            if (window.legacyDocument) return null
            const first = query.parentAttachmentId === "first"
            const content = first ? "第一份报告【图 1】" : "第二份报告【图 1】尾段"
            return { file: { filename: query.filename, content, truncated: false,
              selectionLocation: first ? "第 1 段" : "首轮按额度附上正文，后续可按需读取",
              figureAnchors: [{ start: 5, end: 10, index: 0 }] } }
          },
          previewMessageFigures: async (request, query) => {
            window.imageReads.push(request)
            window.previewQueries.push(query)
            const doc = (parent, count) => Array.from({ length: count }, (_, i) => ({
              parentAttachmentId: parent, group: "报告.docx", id: parent + "-" + i, figureIndex: i,
              filename: "报告.docx · 图 " + (i + 1), available: i !== 2
            }))
            const manifest = [...doc("first", 1), { id: "photo", filename: "project.png", available: true },
              ...doc("second", 20)]
            if (location.search === "?dense" && query.kind === "manifest") return Array.from({ length: 256 },
              (_, i) => ({ id: "single-" + i, filename: "photo-" + i, available: true }))
            return query.kind === "manifest" ? manifest :
              query.ids.map(id => ({ ...manifest.find(row => row.id === id), id, url }))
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
  const toggle = report.getByRole("button", { name: "预览文档 报告.docx", exact: true })
  const dialog = page.getByRole("region", { name: "报告.docx", exact: true })
  const close = async () => {
    await page.keyboard.press("Escape")
    await page.locator("[data-attachment-preview]").waitFor({ state: "hidden" })
  }
  await page.getByRole("button", { name: "预览图片 photo.png", exact: true }).waitFor()
  assert.deepEqual(await page.evaluate(() => window.draftReads), ["photo"])
  await toggle.click()
  await dialog.getByText("仅预览部分正文").waitFor()
  assert.match(await dialog.innerText(), /第二份报告/)
  assert.doesNotMatch(await dialog.innerText(), /第一份报告|private/)
  await page.waitForFunction(() => window.draftReads.length === 2)
  await close()
  await toggle.click()
  await page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await page.evaluate(() => window.finishDraftRead("current.png"))
  await dialog.getByRole("button", { name: "预览图片 报告.docx · 图片 1", exact: true }).waitFor()
  assert.deepEqual(await page.evaluate(() => window.draftReads), ["photo", "second"])
  await close()
  assert.equal(await report.locator("img").count(), 0)
  await toggle.click()
  await page.waitForFunction(() => window.draftReads.length === 3)
  await close()
  await page.evaluate(() => window.finishDraftRead("stale.png"))
  await toggle.click()
  await page.waitForFunction(() => window.draftReads.length === 4)
  await page.evaluate(() => window.finishDraftRead("fresh.png"))
  await dialog.getByRole("button", { name: "预览图片 报告.docx · 图片 1", exact: true }).waitFor()
  assert.equal(await dialog.locator("img").count(), 1)
  assert.equal(await page.getByRole("dialog").count(), 0)
  const text = await dialog.locator("article").textContent()
  assert.match(text, /第二份报告图 1原文【图 1】正文/)
  await page.evaluate(() => { window.autoRead = true })
  await dialog.locator('[data-draft-figure="4"]').scrollIntoViewIfNeeded()
  await dialog.getByRole("button", { name: "预览图片 报告.docx · 图片 5" }).click()
  await page.getByRole("dialog", { name: "报告.docx · 图片 5" }).getByRole("img", { name: "报告.docx · 图片 5" }).waitFor()
  await page.keyboard.press("Escape")
  await dialog.getByText("仅预览部分正文").waitFor()
  await close()
  await page.locator('[data-draft="0"] [data-file-card]').click()
  await dialog.getByText("第一份报告").waitFor()
  await close()
  await page.getByRole("button", { name: "预览文档 notes.txt" }).press("Enter")
  const plain = page.getByRole("region", { name: "notes.txt" })
  await plain.getByText("<img src=x>原样文本").waitFor()
  assert.equal(await plain.locator("img").count(), 0)
  await close()
  await page.getByText("仅发文件名和大小", { exact: true }).click()
  const info = page.getByRole("region", { name: "legacy.DOC" })
  await info.getByText("暂不支持预览此格式").waitFor()
  assert.doesNotMatch(await info.innerText(), /模型|发送|额度/)
  await info.getByText(/另存为 .docx/).waitFor()
  assert.doesNotMatch(await info.innerText(), /hidden/)
  await close()
  await page.getByRole("button", { name: "预览文档 scan.pdf" }).click()
  await page.getByRole("region", { name: "scan.pdf" }).getByRole("button", { name: /预览图片/ }).waitFor()
  await close()
  assert.deepEqual(await page.evaluate(() => window.draftReads.filter(id => id !== "second")), ["photo", "first", "scan"])
  await page.getByRole("button", { name: "预览文档 short.txt" }).click()
  const short = page.getByRole("region", { name: "short.txt" })
  await short.getByText("这份文档的正文预览受限。").waitFor()
  for (const [attachmentId, draftTextToken] of [["b", "t"], ["a", "other"], ["a", "t"]]) {
    await page.evaluate(async ([attachmentId, draftTextToken]) => {
      window.project({ attachmentId, draftTextToken, filename: "short.txt", content: "短文完整正文" })
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    }, [attachmentId, draftTextToken])
    assert.equal((await short.innerText()).includes("短文完整正文"), attachmentId === "a" && draftTextToken === "t")
  }
  await close()
  await page.evaluate(() => window.delayWorkspace())
  const duplicates = page.getByRole("button", { name: "预览文档 same.txt" })
  await duplicates.first().click()
  await page.waitForFunction(() => !!window.finishSnapshot)
  await duplicates.last().click()
  const current = page.getByRole("region", { name: "same.txt" })
  await current.getByText("full snapshot").waitFor()
  await page.evaluate(() => {
    window.finishSnapshot()
    window.returnWorkspace()
    window.requestFile("other-thread")
  })
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.doesNotMatch(await current.innerText(), /late snapshot|excerpt-/)
  assert.equal(await page.evaluate(() => window.activeWorkspaceFile), undefined)
  await page.evaluate(() => window.requestFile("fixture"))
  await current.waitFor({ state: "hidden" })
  assert.equal(await page.evaluate(() => window.activeWorkspaceFile), "new.md")
  await duplicates.last().click()
  await current.getByText("full snapshot").waitFor()
  await page.evaluate(() => window.removeScoped())
  await current.waitFor({ state: "hidden" })
  await page.waitForFunction(() => window.released === "right")
  const samples = await page.evaluate(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
    const durations = []
    for (let i = 0; i < 21; i++) {
      const start = performance.now()
      const draft = document.querySelector('[data-draft="1"] [data-file-card]')
      draft.click()
      while (!document.querySelector("[data-attachment-preview] article")) {
        if (performance.now() - start > 5000) throw new Error("preview did not open")
        await frame()
      }
      await frame()
      durations.push(Math.round(performance.now() - start))
      draft.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
      await frame()
      if (document.querySelector("[data-attachment-preview]")) throw new Error("preview did not close")
    }
    return durations
  })
  console.log("40k text + 20 images reopen ms (warm, 20 runs)", JSON.stringify(samples.slice(1)))
  await page.goto(origin + path + "?dense", { waitUntil: "domcontentloaded" })
  await page.getByRole("button", { name: "预览图片 photo-0", exact: true }).waitFor()
  const denseReads = () => page.evaluate(() => window.previewQueries.flatMap(query => query.ids ?? []))
  assert.ok((await denseReads()).length < 128)
  assert.equal((await denseReads()).includes("single-255"), false)
  await page.getByTestId("message-image-gallery").locator(":scope > span").last().scrollIntoViewIfNeeded()
  await page.getByRole("button", { name: "预览图片 photo-255", exact: true }).waitFor()
  for (const surface of ["default", "harness-project", "harness-feature-session"]) {
    console.log("Checking image preview for " + surface)
    await page.goto(origin + path + "?surface=" + surface, {
      waitUntil: "domcontentloaded",
      timeout: 90_000
    })
    const conversation = page.locator("[data-surface]")
    await conversation.waitFor()
    await verifyPreview(page)
    const queries = () => page.evaluate(() => window.previewQueries)
    assert.deepEqual(await queries(), [{ kind: "manifest" }, { kind: "thumbnail", ids: ["photo"] }, { kind: "full", ids: ["photo"] }])
    assert.equal(await page.evaluate(() => window.sentReads), undefined)
    const panel = page.locator("[data-sent-document]")
    const first = page.getByRole("button", { name: /报告.docx.*含 1 张图/ })
    const second = page.getByRole("button", { name: /报告.docx.*含 20 张图/ })
    await second.click()
    await panel.getByText("尾段", { exact: true }).waitFor()
    assert.doesNotMatch(await panel.innerText(), /所选范围|首轮|额度|按需读取|模型|追问/)
    assert.match(await panel.innerText(), /第二份报告[\s\S]*图 1[\s\S]*尾段/)
    assert.equal(await conversation.getByText("下一页").count(), 0)
    await panel.locator('[data-draft-figure="4"]').scrollIntoViewIfNeeded()
    await panel.getByText("报告.docx · 图 3（图片不可用）", { exact: true }).waitFor()
    await panel.getByRole("button", { name: "预览图片 报告.docx · 图 5" }).click()
    await page.getByRole("dialog").getByRole("img", { name: "报告.docx · 图 5" }).waitFor()
    const reads = await queries()
    assert.ok(reads.filter(q => q.kind === "thumbnail").every(q =>
      q.ids.length <= 4 && !q.ids.includes("second-2") && !q.ids.includes("second-19")))
    assert.ok(reads.some(q => q.kind === "full" && q.ids.join() === "second-4"))
    await page.keyboard.press("Escape")
    await page.evaluate(() => { window.failDocument = true })
    await first.click()
    await panel.getByText("重新读取").waitFor()
    await page.evaluate(() => { window.failDocument = false })
    await panel.getByText("重新读取").click()
    await panel.getByText("第一份报告", { exact: true }).waitFor()
    await panel.getByRole("button", { name: "预览图片 报告.docx · 图 1", exact: true }).waitFor()
    assert.deepEqual((await queries()).at(-1), { kind: "thumbnail", ids: ["first-0"] })
    await page.evaluate(() => { window.legacyDocument = true })
    await second.click()
    await panel.getByText("正文不可用，仅预览图片。").waitFor()
    await panel.getByRole("button", { name: "预览图片 报告.docx · 图 1", exact: true }).waitFor()
    await page.keyboard.press("Escape")
    await panel.waitFor({ state: "hidden" })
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
  await page.mouse.move(0, 0)
  const warning = page.getByText(/发送被拒绝.*省略 2 张图/)
  await warning.waitFor()
  assert.ok(await warning.evaluate(node => {
    const bubble = node.closest("[data-message-bubble]")
    return !bubble.matches(":hover, :focus-within") &&
      node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
      node.getBoundingClientRect().bottom <= bubble.getBoundingClientRect().bottom
  }), "Bot delivery warnings must remain visible and in flow without hover or focus")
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
