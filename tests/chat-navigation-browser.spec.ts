/** Real Chromium DOM tests plus a deterministic pre-paint Markdown mount budget.
 * The list's bubble chrome is replaced with the actual StreamingMarkdown renderer.
 * CHAT_NAVIGATION_BASELINE_REF optionally runs the same scenarios against a Git revision.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"
import { _electron, type Locator, type Page } from "playwright"
import { virtuosoResizeAnchor } from "../scripts/vite-virtuoso-resize-anchor"

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const require = createRequire(import.meta.url)
const binary = require("electron") as string
const baseline = process.env.CHAT_NAVIGATION_BASELINE_REF
const artifacts = join(projectRoot, "output/chat-navigation", baseline ? "baseline" : "current")
mkdirSync(artifacts, { recursive: true })

async function activeMatch(page: Page) {
  return page.evaluate(() => {
    const registry = (CSS as unknown as { highlights: Map<string, Set<Range>> }).highlights
    const range = [...(registry.get("chat-search-active") ?? [])][0]
    const rect = range?.getBoundingClientRect()
    const viewport = document.getElementById("viewport")!
    const box = viewport.getBoundingClientRect()
    return {
      status: document.querySelector("[aria-live]")?.textContent,
      scrollTop: viewport.scrollTop,
      visible: Boolean(rect && rect.top >= box.top && rect.bottom <= box.bottom),
      highlightedText: range?.toString() ?? ""
    }
  })
}

async function waitForActiveMatch(page: Page): Promise<void> {
  const deadline = Date.now() + 5_000
  let stableChecks = 0
  while (Date.now() < deadline) {
    stableChecks = (await activeMatch(page)).visible ? stableChecks + 1 : 0
    if (stableChecks >= 3) return
    await page.waitForTimeout(50)
  }
  assert.fail(`No visible search occurrence: ${JSON.stringify(await activeMatch(page))}`)
}

async function main(): Promise<void> {
  const workerBundle = await build({
    entryPoints: [join(projectRoot, "src/renderer/src/lib/chat-search.worker.ts")],
    bundle: true,
    platform: "browser",
    format: "iife",
    write: false,
    alias: { "decode-named-character-reference": require.resolve("decode-named-character-reference") }
  })
  const highlightWorkerBundle = await build({
    entryPoints: [join(projectRoot, "src/renderer/src/components/tabs/code-highlight-worker.ts")],
    bundle: true,
    platform: "browser",
    format: "iife",
    write: false
  })
  writeFileSync(join(artifacts, "search-worker.js"), workerBundle.outputFiles[0].text)
  const bundle = await build({
    entryPoints: [join(projectRoot, "tests/support/chat-navigation-fixture.tsx")],
    bundle: true,
    platform: "browser",
    format: "iife",
    write: false,
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    loader: { ".svg": "dataurl" },
    alias: { "@": join(projectRoot, "src/renderer/src") },
    plugins: [
      {
        name: "navigation-fixture",
        setup(builder) {
          // Vite supplies the constructor in the app. The browser fixture still runs the real worker.
          builder.onResolve({ filter: /code-highlight-worker\?worker$/ }, () => ({
            path: "highlight", namespace: "navigation-worker"
          }))
          builder.onLoad({ filter: /.*/, namespace: "navigation-worker" }, () => ({
            contents: "export default class extends Worker { constructor(options) { super(window.codeHighlightWorkerUrl, options) } }"
          }))
          if (!baseline) {
            const transform = virtuosoResizeAnchor().transform
            if (typeof transform !== "function") throw new Error("Expected a Virtuoso transform")
            builder.onLoad({ filter: /[\\/]react-virtuoso[\\/]dist[\\/]index\.mjs$/ }, async ({ path }) => {
              const patched = await Reflect.apply(transform, undefined, [readFileSync(path, "utf8"), path])
              return { contents: patched.code }
            })
          }
          if (baseline)
            builder.onLoad(
              {
                filter:
                  /(?:ChatSearchOverlay|StreamingMarkdown|ChatMessageVirtualList|chat-search-visible-content)\.tsx?$/
              },
              (args) => ({
                contents: execFileSync(
                  "git",
                  ["show", `${baseline}:${relative(projectRoot, args.path).replace(/\\/g, "/")}`],
                  { cwd: projectRoot, encoding: "utf8" }
                ),
                loader: "tsx"
              })
            )
          builder.onResolve({ filter: /^\.\/MessageBubble$/ }, () => ({
            path: "bubble",
            namespace: "fixture"
          }))
          builder.onResolve({ filter: /^\.\/HookLogViews$/ }, () => ({
            path: "hooks",
            namespace: "fixture"
          }))
          builder.onResolve({ filter: /[\\/]lib[\\/]thread-context(?:\.tsx?)?$/ }, () => ({
            path: "thread-context",
            namespace: "fixture"
          }))
          builder.onLoad({ filter: /.*/, namespace: "fixture" }, (args) => ({
            contents:
              args.path === "thread-context"
                ? `const thread = { workspacePath: "C:/workspace", workspaceFiles: [], messages: [], approvalQueue: [] };
                  export function useThreadStateSelector(_threadId, selector) { return selector(thread); }
                  export function useCurrentThread() { return thread; }
                  export function useThreadStream() { return { isLoading: false, stream: null }; }`
                : args.path === "hooks"
                ? "export const HookLogChip=()=>null"
                : `import {StreamingMarkdown} from ${JSON.stringify(join(projectRoot, "src/renderer/src/components/chat/StreamingMarkdown.tsx"))};
          export function MessageBubble({message}) {
            window.chatNavigationMetrics.renders++;
            return <StreamingMarkdown>{message.content}</StreamingMarkdown>
          }`,
            loader: "tsx",
            resolveDir: projectRoot
          }))
        }
      }
    ]
  })
  const isolated = mkdtempSync(join(tmpdir(), "cmb-chat-navigation-browser-"))
  const html = join(isolated, "index.html")
  writeFileSync(
    html,
    '<style>body{font:16px Arial}p{margin:0;line-height:24px;overflow-wrap:anywhere}[data-chat-search-overlay]{position:fixed;top:10px}button svg{width:18px;height:18px}</style><div id="root"></div>'
  )
  const entry = join(isolated, "main.cjs")
  writeFileSync(
    entry,
    `const {app,BrowserWindow}=require("electron");
    app.whenReady().then(()=>{const w=new BrowserWindow({show:true,width:1000,height:800,
      webPreferences:{backgroundThrottling:false}});w.loadFile(${JSON.stringify(html)})});`
  )
  const env = { ...process.env, CMB_E2E_ELECTRON_BIN: binary, CMB_E2E_DISABLE_GPU: "1" }
  delete env.ELECTRON_RUN_AS_NODE
  const app = await _electron.launch({
    executablePath:
      process.platform === "win32"
        ? join(projectRoot, "tests/support/electron-launcher.cmd")
        : binary,
    args: [entry, `--user-data-dir=${join(isolated, "profile")}`],
    env,
    timeout: 30_000
  })
  const results: Array<{ name: string; passed: boolean; details?: unknown; error?: string }> = []
  const page = await app.firstWindow()
  await page.waitForURL(/index\.html$/)
  await page.bringToFront()
  page.setDefaultTimeout(10_000)
  const errors: string[] = []
  page.on("pageerror", (error) => {
    errors.push(error.message)
    console.error(error.stack)
  })
  const check = async (name: string, run: () => Promise<unknown>): Promise<void> => {
    try {
      results.push({ name, passed: true, details: await run() })
    } catch (error) {
      results.push({ name, passed: false, error: String(error) })
    }
    console.log(JSON.stringify(results.at(-1)))
  }
  try {
    await page.addScriptTag({ content: "window.__name = (value) => value" })
    await page.evaluate(() => {
      Object.defineProperty(window, "electron", {
        configurable: true,
        value: { process: { platform: "win32" } }
      })
      ;(window as unknown as { resourcePreviewEvents: unknown[] }).resourcePreviewEvents = []
      window.addEventListener("resource-preview:open", (event) => {
        ;(window as unknown as { resourcePreviewEvents: unknown[] }).resourcePreviewEvents.push(
          (event as CustomEvent).detail
        )
      })
    })
    await page.evaluate(({ search, highlight }) => {
      window.chatSearchWorkerUrl = URL.createObjectURL(new Blob([search], { type: "text/javascript" }))
      window.codeHighlightWorkerUrl = URL.createObjectURL(new Blob([highlight], { type: "text/javascript" }))
    }, { search: workerBundle.outputFiles[0].text, highlight: highlightWorkerBundle.outputFiles[0].text })
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    await check("file links without code spans emit preview requests", async () => {
      if (baseline) return { skipped: true }
      await page.evaluate(() => window.chatNavigationFixture.mountFileLinks())
      await page.getByTestId("file-link-fixture").waitFor()
      const driveLink = page.getByRole("link", { name: "drive", exact: true })
      const customLink = page.getByRole("link", { name: "custom", exact: true })
      await driveLink.click()
      await customLink.click()
      const events = await page.evaluate(
        () => (window as unknown as { resourcePreviewEvents: Array<Record<string, unknown>> })
          .resourcePreviewEvents
      )
      assert.deepEqual(
        events.map((event) => event.filePath),
        ["C:/workspace/src/index.ts", "C:/workspace/src/data.json"]
      )
      return events
    })
    await check("Escape closes the historical diff from the drawer header and restores focus", async () => {
      if (baseline) return { skipped: true }
      await page.evaluate(() => {
        Object.defineProperty(window, "api", {
          configurable: true,
          value: { turnFiles: { patch: async () => "--- report.txt\n+++ report.txt\n@@ -0,0 +1 @@\n+saved\n" } }
        })
        window.chatNavigationFixture.mountPreviewDrawer(true)
      })
      const trigger = page.getByRole("button", { name: "打开预览" })
      const drawer = page.getByRole("dialog", { name: "文件预览" })
      const close = drawer.getByRole("button", { name: "关闭面板" })
      const preview = drawer.getByRole("region", { name: "本轮差异" })
      await trigger.press("Enter")
      await preview.waitFor()
      assert(await preview.evaluate((node) => document.activeElement === node))
      await page.keyboard.press("Shift+Tab")
      assert(await close.evaluate((node) => document.activeElement === node))
      await page.keyboard.press("Escape")
      await drawer.waitFor({ state: "hidden" })
      assert(await trigger.evaluate((node) => document.activeElement === node))

      await trigger.press("Enter")
      await preview.getByRole("button", { name: "进入完整视图" }).click()
      await preview.getByRole("button", { name: "文件操作 report.txt" }).click()
      await page.getByRole("menuitem", { name: "复制相对路径" }).click()
      await page.getByRole("menu").waitFor({ state: "hidden" })
      await preview.getByRole("button", { name: "退出完整视图" }).click()
      await close.click()
      await drawer.waitFor({ state: "hidden" })

      await page.evaluate(() => window.chatNavigationFixture.mountPreviewDrawer(false))
      await trigger.press("Enter")
      await close.press("Escape")
      assert.equal(await trigger.getAttribute("aria-expanded"), "true")
      await close.press("Enter")
      await drawer.waitFor({ state: "hidden" })
    })
    await check("compact file summary loads on expand, retries a failed read and reuses completed details", async () => {
      if (baseline) return { skipped: true }
      let reads = 0
      let finishRead!: () => void
      const heldRead = new Promise<void>(resolve => { finishRead = resolve })
      await page.exposeFunction("readCompactSummary", async () => {
        reads++
        if (reads === 1) throw new Error("摘要暂时不可用")
        await heldRead
        return ["a.txt", "b.txt"].map((path, i) => ({ id: i + 1, path, added: 1, removed: 0, reviewable: true }))
      })
      await page.evaluate(() => {
        const host = window as typeof window & { readCompactSummary: () => Promise<unknown> }
        Object.defineProperty(window, "api", { configurable: true, value: {
          turnFiles: { files: host.readCompactSummary, patch: async () => "--- a.txt\n+++ a.txt\n@@ -0,0 +1 @@\n+saved\n" }
        } })
        window.chatNavigationFixture.mountTurnTabs(undefined, false, true)
      })
      const open = page.getByRole("button", { name: /2 个文件已更改/, expanded: false })
      const close = page.getByRole("button", { name: /2 个文件已更改/, expanded: true })
      await open.waitFor()
      assert.equal(await open.getAttribute("aria-expanded"), "false")
      assert.equal(reads, 0)
      const review = page.locator("[data-turn-file-card] > header").getByRole("button", { name: "查看变更", exact: true })
      await review.click()
      await page.getByRole("alert").filter({ hasText: "摘要暂时不可用" }).waitFor()
      assert.equal(reads, 1, "A failed review stays visible until the user retries")
      await close.click()
      await open.click()
      await page.getByLabel("正在读取文件列表").waitFor()
      assert.equal(await page.getByRole("alert").count(), 0)
      await close.click()
      await open.click()
      await page.getByLabel("正在读取文件列表").waitFor()
      finishRead()
      await page.getByRole("button", { name: "审查 b.txt" }).waitFor()
      await close.click()
      assert.equal(await page.getByRole("button", { name: "审查 b.txt" }).count(), 0)
      await review.click()
      await page.getByText("saved", { exact: true }).waitFor()
      assert.equal(await open.getAttribute("aria-expanded"), "false")
      assert.equal(reads, 2)
      await page.evaluate(() => window.chatNavigationFixture.mountTurnTabs(undefined, false, true))
      await open.waitFor()
      assert.equal(reads, 2)
      await review.click()
      await page.getByText("saved", { exact: true }).waitFor()
      assert.equal(await open.getAttribute("aria-expanded"), "false")
      assert.equal(reads, 3)
    })
    await check("compact historical code diff uses file line numbers and preserves syntax and changed words", async () => {
      if (baseline) return { skipped: true }
      await page.evaluate(() => {
        Object.defineProperty(window, "api", { configurable: true, value: { turnFiles: {
          files: async () => [{ id: 1, path: "changes.ts", added: 2, removed: 2, reviewable: true }],
          patch: async () => [
            "--- a/changes.ts", "+++ b/changes.ts", "@@ -41,2 +41,2 @@",
            "-/* removed opener", "+const value = 2;", " const kept = 3;",
            "@@ -122 +122 @@", '-const label = "before";\r', '+const label = "after";',
            "@@ -9999,2 +9999,4 @@", " const text = `", "-old", "\\ No newline at end of file", "+new", "+`;", "+", ""
          ].join("\n")
        } } })
      })
      for (const compact of [true, false]) {
        await page.evaluate(mode => window.chatNavigationFixture.mountTurnTabs(undefined, false, mode), compact)
        if (compact) await page.getByRole("button", { name: /2 个文件已更改/, expanded: false }).click()
        await page.getByRole("button", { name: "审查 changes.ts", exact: true }).click()
        const pane = page.getByRole("region", { name: "本轮差异" })
        if (compact) {
          await pane.getByText("新增，修改后第 122 行", { exact: true }).waitFor({ state: "attached" })
          assert.equal(await pane.getByRole("separator", { name: "差异分段" }).count(), 2)
          assert.equal(await pane.getByText("⋯", { exact: true }).count(), 0)
          assert.equal(await pane.getByText("文件末尾无换行符", { exact: true }).count(), 1)
          const bigGutter = pane.getByText("10000", { exact: true }).first()
          assert.equal(await bigGutter.evaluate(el => getComputedStyle(el).getPropertyValue("--turn-patch-line-width").trim()), "5ch")
          const tokens = pane.locator("pre span[style]").filter({ hasText: /^const$/ })
          await tokens.first().waitFor()
          assert.equal(await tokens.count(), 5)
          assert.equal(await pane.locator("pre").last().textContent(), "")
          const previous = pane.locator("pre").filter({ hasText: 'const label = "before"' })
          assert.equal(await previous.textContent(), 'const label = "before";\r')
          assert.match(await pane.locator("pre span[style]").filter({ hasText: /^new$/ }).getAttribute("style") ?? "", /string/)
          assert(!(await tokens.first().getAttribute("style"))?.includes("comment"))
          assert.equal(await pane.locator('pre [class~="bg-status-nominal/30"]').filter({ hasText: /^after$/ }).count(), 1)
          assert.equal(await pane.locator('pre [class~="bg-status-critical/30"]').filter({ hasText: /^before$/ }).count(), 1)
        } else {
          await pane.locator('[aria-label="修改前行号"]').filter({ hasText: /^122$/ }).waitFor()
          assert.equal(await pane.getByText("⋯", { exact: true }).count(), 2)
          assert.equal(await pane.locator("pre span[style]").count(), 0)
        }
      }
    })
    await check("compact preview tab actions supersede a pending turn review", async () => {
      if (baseline) return { skipped: true }
      let pending = Promise.withResolvers<void>()
      await page.exposeFunction("waitForPendingTurnFiles", () => pending.promise)
      await page.evaluate(() => {
        const host = window as typeof window & { waitForPendingTurnFiles: () => Promise<void> }
        Object.defineProperty(window, "api", { configurable: true, value: { turnFiles: {
          files: async (_thread: string, turn: string) => {
            if (turn === "pending-turn") await host.waitForPendingTurnFiles()
            return (turn === "pending-turn" ? ["pending.txt"] : ["a.txt", "b.txt"]).map((path, i) => ({
              id: i + 1, path, added: 1, removed: 0, reviewable: true
            }))
          },
          patch: async () => "--- a.txt\n+++ a.txt\n@@ -0,0 +1 @@\n+saved\n"
        } } })
      })
      const selected: string[] = []
      for (const [action, expected] of [
        ["select", "a.txt · Diff"], ["reopen", "b.txt · Diff"],
        ["close", "a.txt · Diff"], ["new", "新标签页"]
      ]) {
        pending = Promise.withResolvers<void>()
        await page.evaluate(() => window.chatNavigationFixture.mountTurnTabs(undefined, false, true, true))
        await page.getByRole("button", { name: /2 个文件已更改/, expanded: false }).click()
        await page.getByRole("button", { name: "审查 a.txt", exact: true }).click()
        await page.getByRole("button", { name: "审查 b.txt", exact: true }).click()
        const strip = page.getByRole("tablist", { name: "文件预览标签" })
        const active = strip.getByRole("tab", { selected: true })
        const review = page.locator("[data-turn-file-card]").filter({ hasText: "1 个文件已更改" })
          .getByRole("button", { name: "查看变更", exact: true })
        const close = strip.getByRole("button", { name: "关闭 b.txt Diff", exact: true })
        await strip.getByRole("tab", { name: "b.txt · Diff", selected: true }).waitFor()
        if (action === "reopen") await close.click()
        await review.click()
        await review.and(page.locator(":disabled")).waitFor()
        if (action === "select") await strip.getByRole("tab", { name: "a.txt · Diff" }).click()
        if (action === "close") await close.click()
        if (action === "new") await page.getByRole("button", { name: "在新标签页打开文件" }).click()
        if (action === "reopen") {
          await page.getByRole("button", { name: "标签页总览" }).click()
          const search = page.getByRole("combobox", { name: "搜索标签页" })
          await search.fill("b.txt")
          await search.press("Enter")
        }
        await strip.getByRole("tab", { name: expected, selected: true }).waitFor()
        pending.resolve()
        await review.and(page.locator(":enabled")).waitFor()
        selected.push((await active.getAttribute("aria-label"))!)
      }
      assert.deepEqual(selected, ["a.txt · Diff", "b.txt · Diff", "a.txt · Diff", "新标签页"])
    })
    await check("card tabs distinguish saved diffs and current files, survive a panel switch, and retain keyboard focus", async () => {
      if (baseline) return { skipped: true }
      let diskVersion = "REV2"
      await page.exposeFunction("readCurrentTabText", () => diskVersion)
      await page.evaluate(() => {
        Object.defineProperty(window, "api", { configurable: true, value: {
          turnFiles: {
            files: async () => ["a.txt", "b.txt"].map((path, i) => ({
              id: i + 1, path, currentPath: "C:/workspace/" + path, added: 1, removed: 1, reviewable: true, note: ""
            })),
            patch: async () => "--- a.txt\n+++ a.txt\n@@ -1 +1 @@\n-USER_DRAFT\n+REV1\n"
          },
          workspace: {
            readFilePreview: async () => ({
              success: true, content: await (window as typeof window & { readCurrentTabText: () => Promise<string> }).readCurrentTabText(),
              size: 4, contentBytes: 4, offset: 0,
              hasMore: false, hasPrevious: false, truncated: false, modified_at: "2026-01-01", lineCount: 1
            }),
            cancelFilePreview: async () => {}, releaseFilePreview: async () => {}
          }
        } })
        window.chatNavigationFixture.mountTurnTabs()
      })
      await page.getByRole("button", { name: "审查 a.txt", exact: true }).click()
      await page.getByText("USER_DRAFT", { exact: true }).waitFor()
      await page.getByText("REV1", { exact: true }).waitFor()
      const tree = page.getByRole("navigation", { name: "工作区文件" })
      const separator = page.getByRole("separator", { name: "调整文件目录宽度" })
      const treeWidth = () => tree.evaluate(node => node.getBoundingClientRect().width)
      // This isolated fixture does not load Tailwind. Give the two panes a real flex row.
      const splitStyles = await page.addStyleTag({ content: `
        [data-testid="preview-width"] div:has(> nav) { display: flex; height: 200px }
        [data-testid="preview-width"] [role="separator"] { width: 4px; flex-shrink: 0 }
      ` })
      const initialWidth = await treeWidth()
      const edge = await separator.boundingBox()
      assert(edge && edge.width > 0 && edge.height > 0)
      const x = edge.x + edge.width / 2, y = edge.y + edge.height / 2
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 80, y, { steps: 6 })
      await page.mouse.up()
      const draggedWidth = await treeWidth()
      assert(Math.abs(draggedWidth - initialWidth - 80) < 2)
      await separator.press("ArrowLeft")
      assert(await treeWidth() < draggedWidth)
      const savedWidth = await treeWidth()
      const host = page.getByTestId("preview-width")
      await page.getByRole("button", { name: "收起文件导航" }).click()
      await page.getByRole("button", { name: "展开文件导航" }).click()
      const treeButton = tree.getByRole("button", { name: "文件树 b.txt" })
      await treeButton.focus()
      await host.evaluate(node => { node.style.width = "320px" })
      await separator.waitFor({ state: "hidden" })
      assert(await treeButton.evaluate(node => node === document.activeElement))
      await host.evaluate(node => { node.style.width = "680px" })
      await separator.waitFor()
      assert(await treeButton.evaluate(node => node === document.activeElement))
      await host.evaluate(node => { node.style.width = "410px" })
      await page.waitForFunction(() => document.querySelector('[aria-label="调整文件目录宽度"]')?.getAttribute("aria-valuemax") === "246")
      await separator.press("ArrowRight")
      await host.evaluate(node => { node.style.width = "320px" })
      await separator.waitFor({ state: "hidden" })
      await page.keyboard.press("Escape")
      await tree.waitFor({ state: "hidden" })
      await host.evaluate(node => { node.style.width = "680px" })
      await page.getByRole("button", { name: "展开文件导航" }).click()
      assert(Math.abs(await treeWidth() - savedWidth) < 2)
      await page.getByRole("button", { name: "进入完整视图" }).click()
      const fullEdge = await separator.boundingBox()
      assert(fullEdge)
      await page.mouse.move(fullEdge.x + fullEdge.width / 2, fullEdge.y + fullEdge.height / 2)
      await page.mouse.down()
      await page.mouse.move(fullEdge.x + 60, fullEdge.y + fullEdge.height / 2)
      await page.keyboard.press("Escape")
      await page.mouse.move(fullEdge.x + 90, fullEdge.y + fullEdge.height / 2)
      await page.mouse.up()
      assert(Math.abs(await treeWidth() - savedWidth) < 2)
      await page.getByRole("button", { name: "退出完整视图" }).waitFor()
      await page.getByRole("button", { name: "退出完整视图" }).click()
      await page.getByRole("button", { name: "打开当前文件 a.txt", exact: true }).click()
      const tabs = page.getByRole("tablist", { name: "文件预览标签" })
      await page.getByText("REV2", { exact: true }).waitFor()
      assert.equal(await tabs.getByRole("tab").count(), 2)
      await tabs.getByRole("tab", { name: "a.txt · Diff" }).click()
      await page.getByRole("button", { name: "切换文件面板" }).click()
      await tabs.waitFor({ state: "hidden" })
      await page.getByRole("button", { name: "切换文件面板" }).click()
      assert.equal(await tabs.getByRole("tab", { selected: true }).getAttribute("aria-label"), "a.txt · Diff")
      assert.equal(await tabs.getByRole("tab").count(), 2)
      assert(Math.abs(await treeWidth() - savedWidth) < 2)
      await page.getByRole("button", { name: "打开当前文件 b.txt", exact: true }).click()
      await tabs.getByRole("tab", { name: "a.txt · Diff" }).click()
      await page.getByTestId("preview-width").evaluate(node => { node.style.width = "320px" })
      await page.getByRole("button", { name: "展开文件导航" }).click()
      await page.getByRole("button", { name: "文件树 b.txt" }).click()
      assert.equal(await tabs.getByRole("tab").count(), 3)
      assert.equal(await tabs.getByRole("tab", { name: "b.txt", exact: true }).count(), 2)
      assert(await page.getByRole("region", { name: "当前文件" }).evaluate(node => node === document.activeElement))
      await page.getByText("REV2", { exact: true }).waitFor()
      diskVersion = "REV3"
      await page.getByRole("button", { name: "展开文件导航" }).click()
      await page.getByRole("button", { name: "文件树 b.txt" }).click()
      await page.getByText("REV3", { exact: true }).waitFor()
      await page.keyboard.press("Escape")
      await tabs.waitFor({ state: "hidden" })
      await splitStyles.evaluate(node => node.remove())
    })
    await check("folding file navigation preserves the open directory, page, and scroll", async () => {
      if (baseline) return { skipped: true }
      await page.evaluate(() => {
        Object.defineProperty(window, "api", { configurable: true, value: { turnFiles: {
          files: async () => [{ id: 1, path: "a.txt", added: 1, removed: 0, reviewable: true }],
          patch: async () => "--- a.txt\n+++ a.txt\n@@ -0,0 +1 @@\n+saved\n"
        } } })
        window.chatNavigationFixture.mountTurnTabs(undefined, true)
      })
      await page.getByRole("button", { name: "审查 a.txt", exact: true }).click()
      const tree = page.getByRole("navigation", { name: "工作区文件" })
      const folder = tree.getByRole("button", { name: "非活动目录" })
      const viewport = tree.getByTestId("preview-directory-scroll")
      await folder.click()
      await tree.getByRole("button", { name: "下一页" }).click()
      await viewport.evaluate(node => { node.scrollTop = 115 })
      assert.equal(await viewport.evaluate(node => node.scrollTop), 115)

      await page.getByRole("button", { name: "收起文件导航" }).click()
      await tree.waitFor({ state: "hidden" })
      await page.getByRole("button", { name: "展开文件导航" }).click()
      await tree.getByText("第 2 页", { exact: true }).waitFor()
      assert.equal(await folder.getAttribute("aria-expanded"), "true")
      assert.equal(await viewport.evaluate(node => node.scrollTop), 115)
    })
    await check("historical diff tabs can be dragged, closed from their context menu, and reopened", async () => {
      if (baseline) return { skipped: true }
      await page.evaluate(() => {
        Object.defineProperty(window, "api", { configurable: true, value: { turnFiles: {
          files: async () => ["first/a.txt", "second/a.txt"].map((path, index) => ({
            id: index + 1, path, added: 1, removed: 1, reviewable: true
          })),
          patch: async (_thread: string, _turn: string, id: number) =>
            `--- a.txt\n+++ a.txt\n@@ -1 +1 @@\n-old\n+saved revision ${id}\n`
        } } })
        window.chatNavigationFixture.mountTurnTabs()
      })
      const layout = await page.addStyleTag({
        content: '[aria-label="文件预览标签"] { display: flex; gap: 12px; width: 520px; }' +
          '[aria-label="文件预览标签"] > div { display: inline-flex; width: 180px; height: 30px; }'
      })
      try {
        await page.getByRole("button", { name: "审查 first/a.txt" }).click()
        await page.getByText("saved revision 1", { exact: true }).waitFor()
        await page.getByRole("button", { name: "审查 second/a.txt" }).click()
        await page.getByText("saved revision 2", { exact: true }).waitFor()
        const strip = page.getByRole("tablist", { name: "文件预览标签" })
        const first = strip.getByRole("tab", { name: "first/a.txt · Diff", exact: true })
        const second = strip.getByRole("tab", { name: "second/a.txt · Diff", exact: true })
        const target = strip.locator("[data-drop-target]").getByRole("tab")
        const order = () => strip.getByRole("tab").evaluateAll(tabs => tabs.map(tab => tab.getAttribute("aria-label")))
        const dragFrom = async (tab: Locator) => {
          const box = await tab.boundingBox()
          assert(box)
          const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
          await page.mouse.move(point.x, point.y)
          await page.mouse.down()
          return point
        }
        const moveOverStripSpace = async (x: number, y: number) => {
          assert(await strip.evaluate((element, point) => document.elementFromPoint(point.x, point.y) === element, { x, y }))
          await page.mouse.move(x, y)
        }
        const source = page.getByRole("button", { name: "审查 first/a.txt" })
        const closeFirst = strip.getByRole("button", { name: "关闭 first/a.txt Diff", exact: true })

        assert.deepEqual(await order(), ["first/a.txt · Diff", "second/a.txt · Diff"])
        const trailing = await second.locator("..").boundingBox()
        assert(trailing)
        const start = await dragFrom(first)
        await moveOverStripSpace(trailing.x + trailing.width + 12, start.y)
        assert.equal(await target.getAttribute("aria-label"), "second/a.txt · Diff")
        await page.mouse.up()
        assert.deepEqual(await order(), ["second/a.txt · Diff", "first/a.txt · Diff"])
        assert.equal(await target.count(), 0)
        assert.equal(await second.getAttribute("aria-selected"), "true")
        assert(await first.evaluate(tab => tab === document.activeElement))
        await page.getByText("saved revision 2", { exact: true }).waitFor()

        await closeFirst.click()
        await first.waitFor({ state: "hidden" })
        assert(await second.evaluate(tab => tab === document.activeElement))
        await source.click()
        await first.waitFor()
        await second.click()

        const leading = await second.locator("..").boundingBox()
        assert(leading)
        const reverse = await dragFrom(first)
        await moveOverStripSpace(leading.x + leading.width + 2, reverse.y)
        assert.equal(await target.getAttribute("aria-label"), "second/a.txt · Diff")
        await page.mouse.up()
        assert.deepEqual(await order(), ["first/a.txt · Diff", "second/a.txt · Diff"])

        const to = await second.boundingBox()
        const bar = await strip.boundingBox()
        assert(to && bar)
        const otherX = to.x + to.width / 2
        const home = await dragFrom(first)
        await page.mouse.move(otherX, home.y)
        assert.equal(await target.getAttribute("aria-label"), "second/a.txt · Diff")
        await page.mouse.move(home.x, home.y)
        await page.mouse.up()
        assert.deepEqual(await order(), ["first/a.txt · Diff", "second/a.txt · Diff"])
        assert.equal(await target.count(), 0)
        assert.equal(await second.getAttribute("aria-selected"), "true")

        await dragFrom(first)
        await page.mouse.move(otherX, home.y)
        await page.mouse.move(otherX, bar.y + bar.height + 20)
        assert.equal(await target.count(), 0)
        await page.mouse.up()
        assert.deepEqual(await order(), ["first/a.txt · Diff", "second/a.txt · Diff"])
        await closeFirst.click()
        await first.waitFor({ state: "hidden" })
        assert(await second.evaluate(tab => tab === document.activeElement))
        await source.click()
        await first.waitFor()
        await second.click()

        const escapeTarget = await second.boundingBox()
        assert(escapeTarget)
        const escapeStart = await dragFrom(first)
        await page.mouse.move(escapeTarget.x + escapeTarget.width / 2, escapeStart.y)
        assert.equal(await target.getAttribute("aria-label"), "second/a.txt · Diff")
        await page.keyboard.press("Escape")
        await page.mouse.up()
        assert.deepEqual(await order(), ["second/a.txt · Diff", "first/a.txt · Diff"])
        assert.equal(await target.count(), 0)
        assert.equal(await second.getAttribute("aria-selected"), "true")

        await first.click({ button: "right" })
        const menu = page.getByRole("menu")
        await menu.getByRole("menuitem", { name: "关闭其他标签页", exact: true }).click()
        await menu.waitFor({ state: "hidden" })
        assert.deepEqual(await order(), ["first/a.txt · Diff"])
        assert.equal(await first.getAttribute("aria-selected"), "true")
        assert(await first.evaluate(tab => tab === document.activeElement))

        const reopenSecond = async () => {
          await page.getByRole("button", { name: "标签页总览" }).click()
          const search = page.getByRole("combobox", { name: "搜索标签页" })
          await search.fill("second/a.txt")
          await search.press("Enter")
          await second.waitFor()
          await page.getByText("saved revision 2", { exact: true }).waitFor()
        }
        await reopenSecond()
        await second.click({ button: "right" })
        await menu.getByRole("menuitem", { name: "关闭标签页", exact: true }).click()
        await second.waitFor({ state: "hidden" })
        assert.deepEqual(await order(), ["first/a.txt · Diff"])

        await reopenSecond()
        await second.click({ button: "right" })
        await menu.getByRole("menuitem", { name: "关闭所有标签页", exact: true }).click()
        await strip.waitFor({ state: "hidden" })
        await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "审查 first/a.txt")
        await page.getByRole("button", { name: "切换文件面板" }).click()
        await strip.getByRole("tab", { name: "新标签页", exact: true }).waitFor()
        await reopenSecond()
        assert.deepEqual(await order(), ["second/a.txt · Diff"])
        await second.click({ button: "right" })
        await menu.getByRole("menuitem", { name: "关闭标签页", exact: true }).click()
        await strip.waitFor({ state: "hidden" })
        assert(await source.evaluate(button => document.activeElement === button))
      } finally {
        await layout.evaluate(node => node.remove())
      }
    })
    await check("the summary opens current Markdown as a document and its historical edit as a diff", async () => {
      if (baseline) return { skipped: true }
      await page.evaluate(() => {
        Object.defineProperty(window, "api", { configurable: true, value: {
          turnFiles: {
            files: async () => ["note.md", "other.md"].map((path, i) => ({
              id: i + 1, path, currentPath: "C:/workspace/" + path, added: 1, removed: 1, reviewable: true, note: ""
            })),
            patch: async () => "--- note.md\n+++ note.md\n@@ -1 +1 @@\n-# Draft\n+# First revision\n"
          },
          workspace: {
            readFilePreview: async () => ({
              success: true, content: "# Current\n", size: 10, contentBytes: 10, offset: 0, hasMore: false,
              hasPrevious: false, truncated: false, modified_at: "2026-01-01", lineCount: 1
            }),
            cancelFilePreview: async () => {}, releaseFilePreview: async () => {}
          }
        } })
        window.chatNavigationFixture.mountTurnTabs()
      })
      await page.getByRole("button", { name: "打开当前文件 note.md" }).click()
      const file = page.getByRole("region", { name: "当前文件" })
      await file.getByRole("heading", { name: "Current" }).waitFor()
      const mode = file.getByRole("combobox", { name: "Markdown 显示方式" })
      await mode.selectOption("source")
      await file.getByText("# Current", { exact: true }).waitFor()
      assert.deepEqual(await file.locator("[data-source-line-number]").allTextContents(), ["1"])
      await page.getByRole("button", { name: "审查 note.md" }).click()
      await page.getByRole("region", { name: "本轮差异" }).getByText("# First revision", { exact: true }).waitFor()
      await page.getByRole("tab", { name: "note.md", exact: true }).click()
      assert.equal(await mode.inputValue(), "source")
      await file.getByText("# Current", { exact: true }).waitFor()
      await page.getByRole("button", { name: "打开当前文件 other.md" }).click()
      assert.equal(await mode.inputValue(), "preview")
      await file.getByRole("heading", { name: "Current" }).waitFor()
      const overview = page.getByRole("button", { name: "标签页总览" })
      await overview.click()
      const search = page.getByRole("combobox", { name: "搜索标签页" })
      await search.fill("other.md")
      await search.press("Escape")
      await search.waitFor({ state: "hidden" })
      await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "标签页总览")
      assert(await file.isVisible())
      await file.getByRole("button", { name: "关闭 other.md", exact: true }).click()
      await overview.click()
      await search.fill("other.md")
      await search.press("Enter")
      await file.getByRole("tab", { name: "other.md", selected: true }).waitFor()
      await file.getByRole("button", { name: "在新标签页打开文件" }).click()
      await file.getByRole("button", { name: "文件树 b.txt" }).click()
      await file.getByRole("tab", { name: "b.txt", selected: true }).waitFor()
      assert(await file.getByRole("tab", { name: "other.md", exact: true }).isVisible())
      await page.getByRole("button", { name: "打开当前文件 note.md" }).click()
      assert.equal(await mode.inputValue(), "source")
      await mode.selectOption("preview")
      await file.getByRole("heading", { name: "Current" }).waitFor()
    })
    await check("card Markdown reads native POSIX image names and keeps Windows UNC roots", async () => {
      if (baseline) return { skipped: true }
      const content = String.raw`# Image paths

![Legacy](./icons\first.png)

![Literal](./icons%5Cfirst.png)

![Reference][image]

[image]: ./icons\second.png`
      try {
        for (const [platform, workspace, paths] of [
          ["darwin", "/workspace/native\\folder", ["icons/first.png", "icons\\first.png", "icons/second.png"]],
          ["win32", "\\\\server\\share", ["icons/first.png", "icons/first.png", "icons/second.png"]]
        ] as const) {
          await page.evaluate(({ platform, workspace, content }) => {
            Object.defineProperty(window, "electron", { configurable: true, value: { process: { platform } } })
            const imagePaths: string[] = []
            Object.defineProperty(window, "cardImagePaths", { configurable: true, value: imagePaths })
            Object.defineProperty(window, "api", { configurable: true, value: {
              turnFiles: { files: async () => [{
                id: 1, path: "note.md", currentPath: `${workspace}/note.md`, added: 1, removed: 0, reviewable: true, note: ""
              }] },
              workspace: {
                readFilePreview: async () => ({
                  success: true, content, size: content.length, contentBytes: content.length, offset: 0,
                  hasMore: false, hasPrevious: false, truncated: false, modified_at: "2026-01-01", lineCount: 9
                }),
                openMediaPreview: async ({ source }: { source: { filePath: string } }) => {
                  imagePaths.push(source.filePath)
                  return { success: true, inlineAllowed: true, size: 1, previewUrl: "data:image/png;base64,AA==" }
                },
                cancelFilePreview: async () => {}, releaseFilePreview: async () => {}
              }
            } })
            window.chatNavigationFixture.mountTurnTabs(workspace)
          }, { platform, workspace, content })
          await page.getByRole("button", { name: "打开当前文件 note.md" }).click()
          await page.getByRole("heading", { name: "Image paths" }).waitFor()
          await page.waitForFunction(() => Reflect.get(window, "cardImagePaths").length === 3)
          const root = platform === "win32" ? workspace.replace(/\\/g, "/") : workspace
          const requested = await page.evaluate((): string[] => Reflect.get(window, "cardImagePaths"))
          assert.deepEqual(requested.sort(), paths.map(path => `${root}/${path}`).sort())
        }
      } finally {
        await page.evaluate(() => {
          Object.defineProperty(window, "electron", { configurable: true, value: { process: { platform: "win32" } } })
        })
      }
    })
    await check("rapid file tab navigation reads only the remaining selection after a slow patch", async () => {
      if (baseline) return { skipped: true }
      const firstRequest = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const reads: number[] = []
      await page.exposeFunction("readSlowTurnPatch", async (id: number) => {
        reads.push(id)
        firstRequest.resolve()
        await release.promise
        return `--- note.txt\n+++ note.txt\n@@ -1 +1 @@\n-DRAFT\n+REV-${id}\n`
      })
      await page.evaluate(() => {
        const { readSlowTurnPatch } = window as typeof window & {
          readSlowTurnPatch: (id: number) => Promise<string>
        }
        Object.defineProperty(window, "api", { configurable: true, value: {
          turnFiles: {
            files: async () => ["a.txt", "b.txt"].map((path, i) => ({
              id: i + 1, path, currentPath: "C:/workspace/" + path, added: 1, removed: 1, reviewable: true, note: ""
            })),
            patch: (_thread: string, _turn: string, id: number) => readSlowTurnPatch(id)
          }
        } })
        window.chatNavigationFixture.mountTurnTabs()
      })
      try {
        await page.getByRole("button", { name: "审查 a.txt", exact: true }).click()
        await firstRequest.promise
        await page.getByRole("button", { name: "审查 b.txt", exact: true }).click()
        const last = page.getByRole("tab", { name: "b.txt · Diff", selected: true })
        await last.focus()
        for (let index = 0; index < 30; index++) await page.keyboard.press("ArrowRight")
        await last.waitFor()
        assert.deepEqual(reads, [1])
        release.resolve()
        await page.getByText("REV-2", { exact: true }).waitFor()
        assert.deepEqual(reads, [1, 2])
      } finally {
        release.resolve()
      }
    })
    await check("closing after fullscreen restores focus when the original card was unmounted", async () => {
      if (baseline) return { skipped: true }
      await page.evaluate(() => window.chatNavigationFixture.mountTurnTabs())
      const trigger = page.getByRole("button", { name: "审查 a.txt", exact: true })
      const preview = page.getByRole("region", { name: "本轮差异" })
      const fallback = page.getByRole("button", { name: "切换文件面板" })
      await trigger.press("Enter")
      await preview.getByRole("button", { name: "进入完整视图" }).click()
      await trigger.waitFor({ state: "detached" })
      await page.keyboard.press("Escape")
      await trigger.waitFor()
      await page.keyboard.press("Escape")
      await preview.waitFor({ state: "hidden" })
      assert(await fallback.evaluate(node => document.activeElement === node))
    })
    await check("short highlighted source keeps both scroll positions across tabs", async () => {
      if (baseline) return { skipped: true }
      const style = await page.addStyleTag({ content: `
        [data-testid="preview-width"] [data-radix-scroll-area-viewport] { height: 240px; }
        [data-testid="preview-width"] [data-radix-scroll-area-viewport] > div { display: block !important; }
        [data-testid="preview-width"] .shiki-content pre { margin: 0; overflow-x: auto; }
      ` })
      try {
        await page.evaluate(() => {
          const content = Array.from({ length: 90 }, (_, index) =>
            `export const example${index} = "${"a very wide line ".repeat(10)}"`
          ).join("\n")
          Object.defineProperty(window, "api", { configurable: true, value: {
            turnFiles: {
              files: async () => [{ id: 1, path: "a.ts", currentPath: "C:/workspace/a.ts", added: 1, removed: 0, reviewable: true, note: "" }],
              patch: async () => "--- a.ts\n+++ a.ts\n@@ -0,0 +1 @@\n+after\n"
            },
            workspace: {
              readFilePreview: async () => ({ success: true, content, size: content.length,
                contentBytes: content.length, offset: 0, hasMore: false, hasPrevious: false, truncated: false,
                modified_at: "2026-01-01", lineCount: 90 }),
              cancelFilePreview: async () => {}, releaseFilePreview: async () => {}
            }
          } })
          window.chatNavigationFixture.mountTurnTabs()
        })
        await page.getByRole("button", { name: "审查 a.ts", exact: true }).click()
        await page.getByRole("button", { name: "打开当前文件 a.ts", exact: true }).click()
        const pre = page.locator(".shiki-content pre")
        const before = await pre.evaluate((code) => {
          const viewport = code.closest<HTMLElement>("[data-radix-scroll-area-viewport]")!
          code.scrollLeft = 300
          viewport.scrollTop = 600
          return { left: code.scrollLeft, top: viewport.scrollTop }
        })
        assert.deepEqual(before, { left: 300, top: 600 })
        await page.getByRole("tab", { name: "a.ts · Diff", exact: true }).click()
        await pre.waitFor({ state: "detached" })
        await page.getByRole("tab", { name: "a.ts", exact: true }).click()
        const after = await pre.evaluate((code) => ({
          left: code.scrollLeft,
          top: code.closest<HTMLElement>("[data-radix-scroll-area-viewport]")!.scrollTop
        }))
        assert.deepEqual(after, before)
      } finally {
        await style.evaluate((element) => element.remove())
      }
    })
    const open = async (
      kind: "occurrences" | "folded" | "delayed" | "dense" | "tail" | "inline"
    ): Promise<void> => {
      await page.evaluate((value) => window.chatNavigationFixture.mountSearch(value), kind)
      await page.getByPlaceholder("在当前会话中搜索").waitFor()
      // Let the search's initial focus/selection frame finish before entering the query.
      await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => done())))
      await page.getByPlaceholder("在当前会话中搜索").fill("needle")
      await page.waitForFunction(() =>
        document.querySelector("[aria-live]")?.textContent?.includes("1/")
      )
    }
    await check("different occurrences in one tall message", async () => {
      await open("occurrences")
      await waitForActiveMatch(page)
      const first = await activeMatch(page)
      await page.getByRole("button", { name: "下一个匹配" }).click()
      await waitForActiveMatch(page)
      const second = await activeMatch(page)
      assert(first.visible && second.visible, JSON.stringify({ first, second }))
      assert(second.scrollTop - first.scrollTop > 1000)
      await page.getByRole("button", { name: "上一个匹配" }).click()
      await page.waitForFunction(
        (top) => Math.abs(document.getElementById("viewport")!.scrollTop - top) < 4,
        first.scrollTop
      )
      await waitForActiveMatch(page)
      const returned = await activeMatch(page)
      assert.equal(returned.status, first.status)
      assert(Math.abs(returned.scrollTop - first.scrollTop) < 4)
      assert.equal(returned.highlightedText, first.highlightedText)
      return { first, second }
    })
    await check("folded assistant search exposes its middle", async () => {
      await open("folded")
      await waitForActiveMatch(page)
      assert((await activeMatch(page)).visible, "the hit must be inside the viewport")
      assert.equal(await page.getByRole("button", { name: "展开全文", exact: true }).count(), 1)
      assert.equal(await page.locator("[data-chat-search-context-key]").count(), 1)
      assert((await page.locator("[data-chat-search-context-key]").innerText()).length <= 4096)
      assert.equal((await activeMatch(page)).highlightedText, "needle")
      await page.screenshot({ path: join(artifacts, "folded-search.png") })
    })
    await check("tail remains searchable after streaming completes", async () => {
      await open("tail")
      await waitForActiveMatch(page)
      await page.evaluate(() => window.chatNavigationFixture.tick!())
      await page.waitForTimeout(600)
      assert.equal((await activeMatch(page)).highlightedText, "needle")
      assert.equal(await page.getByRole("button", { name: "展开全文", exact: true }).count(), 1)
    })
    await check(
      "manual expansion still renders the original body and close releases its context",
      async () => {
        await open("folded")
        await waitForActiveMatch(page)
        await page.getByRole("button", { name: "展开全文", exact: true }).click()
        const length = await page
          .locator("[data-chat-search-source-start]")
          .evaluateAll((nodes) =>
            nodes.reduce((sum, node) => sum + (node.textContent?.length ?? 0), 0)
          )
        assert(length >= 100_006, "manual expansion preserves the full original answer")
        await page.getByRole("button", { name: "关闭搜索" }).click()
        assert.equal(await page.locator("[data-chat-search-context-key]").count(), 0)
      }
    )
    await check("highlight spans inline Markdown nodes", async () => {
      await open("inline")
      await page.getByPlaceholder("在当前会话中搜索").fill("alpha needle omega")
      await waitForActiveMatch(page)
      assert.equal((await activeMatch(page)).highlightedText, "alpha needle omega")
      assert.equal(await page.locator("[data-chat-search-context-key]").count(), 0)
    })
    await check("dense Markdown search stays bounded across twenty navigations", async () => {
      await open("dense")
      await waitForActiveMatch(page)
      const beforeNodes = await page.locator("#viewport *").count()
      const timings: number[] = []
      const longTasks: number[] = []
      for (let sample = 0; sample < 20; sample += 1) {
        await page.getByPlaceholder("在当前会话中搜索").fill("")
        await page.waitForFunction(() => !document.querySelector("[aria-live]")?.textContent)
        await page.evaluate(() => {
          const metrics = { elapsed: 0, longTasks: [] as number[] }
          ;(window as unknown as { searchPerf: typeof metrics }).searchPerf = metrics
          const observer = new PerformanceObserver((list) => {
            metrics.longTasks.push(...list.getEntries().map((entry) => entry.duration))
          })
          observer.observe({ type: "longtask" })
          document.querySelector("input")!.addEventListener(
            "input",
            () => {
              const start = performance.now()
              const poll = (): void => {
                const registry = (CSS as unknown as { highlights: Map<string, Set<Range>> })
                  .highlights
                const range = [...(registry.get("chat-search-active") ?? [])][0]
                if (range?.toString() === "needle") {
                  metrics.elapsed = performance.now() - start
                  setTimeout(() => observer.disconnect(), 100)
                } else requestAnimationFrame(poll)
              }
              requestAnimationFrame(poll)
            },
            { once: true }
          )
        })
        await page.getByPlaceholder("在当前会话中搜索").fill("needle")
        await page.waitForFunction(
          () => (window as unknown as { searchPerf: { elapsed: number } }).searchPerf.elapsed > 0
        )
        await page.waitForTimeout(120)
        const metrics = await page.evaluate(
          () =>
            (
              window as unknown as {
                searchPerf: { elapsed: number; longTasks: number[] }
              }
            ).searchPerf
        )
        timings.push(metrics.elapsed)
        longTasks.push(...metrics.longTasks)
      }
      assert.equal(await page.getByRole("button", { name: "展开全文", exact: true }).count(), 1)
      assert.equal(
        await page.locator("[data-chat-search-context-key]").count(),
        0,
        "head hit uses existing DOM"
      )
      const afterNodes = await page.locator("#viewport *").count()
      assert(afterNodes <= beforeNodes + 5, `${beforeNodes} -> ${afterNodes}`)
      assert.equal(longTasks.length, 0, `search introduced long tasks: ${longTasks}`)
      const sorted = [...timings].sort((a, b) => a - b)
      await page.screenshot({ path: join(artifacts, "dense-search.png") })
      return { beforeNodes, afterNodes, timings, median: sorted[10], p95: sorted[18], longTasks }
    })
    await check("multi-block cold indexing limits input, IPC and UI work", async () => {
      const samples = []
      for (let index = 0; index < 20; index += 1) {
        const sample = await page.evaluate(() => window.chatNavigationFixture.stressSearch())
        assert(sample.inputUnits <= 256 * 1024)
        assert(sample.maxPacketBytes < 64 * 1024)
        assert(sample.matches > 0)
        samples.push(sample)
      }
      const sorted = samples.map((sample) => sample.preparationMs).sort((a, b) => a - b)
      assert(sorted[18] < 8, `UI preparation exceeds frame budget: ${sorted}`)
      return { samples, preparationP95: sorted[18] }
    })
    await check("stream repaint never remounts an offscreen result", async () => {
      await open("occurrences")
      await waitForActiveMatch(page)
      await page.locator("#viewport").hover()
      await page.mouse.wheel(0, -1000)
      await page.waitForFunction(() => {
        const viewport = document.getElementById("viewport")!
        const row = viewport.querySelector('[data-chat-message-id="message"]')
        return row && row.getBoundingClientRect().top >= viewport.getBoundingClientRect().bottom
      })
      const before = await page.evaluate(() => ({
        reveals: window.chatNavigationMetrics.reveals.length,
        scrollTop: document.getElementById("viewport")!.scrollTop,
        painted: (CSS as unknown as { highlights: Map<string, unknown> }).highlights.has("chat-search-active")
      }))
      assert(before.painted)
      await page.evaluate(() => {
        // The fixture removes the scrolled-out row at the point the real list virtualizes it.
        window.chatNavigationFixture.hideRow!()
        window.chatNavigationFixture.tick!()
      })
      await page.waitForFunction(() =>
        !document.querySelector('[data-chat-message-id="message"]') &&
        !(CSS as unknown as { highlights: Map<string, unknown> }).highlights.has("chat-search-active")
      )
      assert.equal(await page.evaluate(() => window.chatNavigationMetrics.reveals.length), before.reveals)
      assert.equal((await activeMatch(page)).scrollTop, before.scrollTop)
    })
    await check("durable hydration uses committed callbacks despite local repaint", async () => {
      await open("delayed")
      await page.waitForFunction(() => Boolean(window.chatNavigationFixture.finishHydration))
      await page.evaluate(() => {
        window.chatNavigationFixture.tick!()
        window.chatNavigationFixture.finishHydration!()
      })
      await waitForActiveMatch(page)
      const reveals = await page.evaluate(() => window.chatNavigationMetrics.reveals)
      assert.deepEqual(reveals, [true])
      assert((await activeMatch(page)).visible)
    })
    await check("closing search invalidates an outstanding durable reveal", async () => {
      await open("delayed")
      await page.waitForFunction(() => Boolean(window.chatNavigationFixture.finishHydration))
      await page.getByRole("button", { name: "关闭搜索" }).click()
      await page.evaluate(() => window.chatNavigationFixture.finishHydration!())
      await page.waitForTimeout(200)
      assert.deepEqual(await page.evaluate(() => window.chatNavigationMetrics.reveals), [])
      assert.equal((await activeMatch(page)).highlightedText, "")
    })
    await check("manual scroll supersedes a pending durable navigation", async () => {
      await open("delayed")
      await page.waitForFunction(() => Boolean(window.chatNavigationFixture.finishHydration))
      await page.evaluate(() => {
        document.getElementById("viewport")!.dispatchEvent(new WheelEvent("wheel", { deltaY: -50 }))
        window.chatNavigationFixture.finishHydration!()
      })
      await page.waitForTimeout(300)
      assert.deepEqual(await page.evaluate(() => window.chatNavigationMetrics.reveals), [])
      assert.equal((await activeMatch(page)).scrollTop, 0)
    })
    await check("new query supersedes a pending durable navigation", async () => {
      await open("delayed")
      await page.waitForFunction(() => Boolean(window.chatNavigationFixture.finishHydration))
      await page.getByPlaceholder("在当前会话中搜索").fill("")
      await page.evaluate(() => window.chatNavigationFixture.finishHydration!())
      await page.waitForTimeout(300)
      assert.deepEqual(await page.evaluate(() => window.chatNavigationMetrics.reveals), [])
      assert.equal((await activeMatch(page)).highlightedText, "")
    })
    for (const count of [1, 80, 100, 101, 128]) {
      await check(`cached switch pre-paint budget: ${count} rows`, async () => {
        await page.evaluate((value) => window.chatNavigationFixture.mountList(value), count)
        await page.waitForFunction(() => Boolean(window.chatNavigationMetrics.beforeParent))
        const metrics = await page.evaluate(() => window.chatNavigationMetrics.beforeParent!)
        console.log(JSON.stringify({ count, ...metrics }))
        assert.equal(metrics.renders, 0, `pre-paint Markdown renders: ${JSON.stringify(metrics)}`)
        await page.waitForFunction(
          () => document.querySelectorAll("[data-chat-message-id]").length > 0
        )
        return metrics
      })
    }
    await check("history opens at the tail before viewport resize notifications", async () => {
      if (baseline) return { skipped: true }
      const restore = await page.evaluateHandle(() => {
        const Original = window.ResizeObserver
        window.ResizeObserver = class extends Original {
          constructor(callback: ResizeObserverCallback) {
            super((entries, observer) => {
              // Model a missing initial viewport observation while keeping item sizing active.
              if (entries.some(({ target }) => target.matches(
                "[data-viewport-type], [data-chat-navigation-viewport]"
              ))) return
              callback(entries, observer)
            })
          }
        }
        return () => { window.ResizeObserver = Original }
      })
      try {
        await page.evaluate(() => window.chatNavigationFixture.mountList(128))
        await page.getByTestId("virtuoso-item-list")
          .locator('[data-chat-message-id="message-127"]').waitFor({ state: "visible" })
        assert.equal(await page.locator('[data-chat-message-id="message-0"]').count(), 0)
        const viewport = page.locator("[data-chat-navigation-viewport]")
        const bottom = await viewport.evaluate((node) => node.scrollTop)
        assert(bottom > 1000)
        await viewport.hover()
        await page.mouse.wheel(0, -180)
        await page.waitForFunction((top) =>
          document.querySelector("[data-chat-navigation-viewport]")!.scrollTop < top, bottom)
        await page.waitForFunction(() =>
          getComputedStyle(document.querySelector('[data-testid="virtuoso-item-list"]')!).visibility === "visible")
        return { initialScrollTop: bottom }
      } finally {
        await restore.evaluate((reset) => reset())
        await restore.dispose()
      }
    })
    await check("an initially zero-height viewport preserves the history tail on reveal", async () => {
      if (baseline) return { skipped: true }
      await page.evaluate(() => window.chatNavigationFixture.mountList(128, 0))
      await page.getByTestId("virtuoso-item-list").waitFor({ state: "attached" })
      await page.waitForTimeout(200)
      const viewport = page.locator("[data-chat-navigation-viewport]")
      await viewport.evaluate((node) => { (node as HTMLElement).style.height = "400px" })
      await page.getByTestId("virtuoso-item-list")
        .locator('[data-chat-message-id="message-127"]').waitFor({ state: "visible" })
      const top = await viewport.evaluate((node) => node.scrollTop)
      assert(top > 1000)
      return { initialScrollTop: top }
    })
    for (const reveal of ["window return", "chat tab switch"] as const) {
      await check(`a zero-height history opens when its resize is missed on ${reveal}`, async () => {
        if (baseline) return { skipped: true }
        const switchTab = reveal === "chat tab switch"
        const restore = await page.evaluateHandle((switchTab) => {
          const Original = window.ResizeObserver
          const missed = new WeakSet<Element>()
          window.ResizeObserver = class extends Original {
            constructor(callback: ResizeObserverCallback) {
              super((entries, observer) => {
                const delivered = entries.filter(({ target }) => {
                  if (!target.matches("[data-viewport-type], [data-chat-navigation-viewport]")) return true
                  if (switchTab) return false
                  const viewport = document.querySelector("[data-chat-navigation-viewport]")
                  if (!viewport?.clientHeight || missed.has(target)) return true
                  missed.add(target)
                  return false
                })
                if (delivered.length) callback(delivered, observer)
              })
            }
          }
          return () => { window.ResizeObserver = Original }
        }, switchTab)
        try {
          await page.evaluate((switchTab) => {
            window.chatNavigationFixture.mountList(128, switchTab ? 400 : 0, !switchTab)
          }, switchTab)
          await page.getByTestId("virtuoso-item-list").waitFor({ state: "attached" })
          const viewport = page.locator("[data-chat-navigation-viewport]")
          assert.equal(await viewport.evaluate((node) => node.clientHeight), 0)
          await page.evaluate((switchTab) => {
            if (switchTab) {
              window.chatNavigationFixture.setListVisible?.(true)
              return
            }
            document.querySelector<HTMLElement>("[data-chat-navigation-viewport]")!.style.height = "400px"
            document.dispatchEvent(new Event("visibilitychange"))
            window.dispatchEvent(new Event("focus"))
          }, switchTab)
          await page.getByTestId("virtuoso-item-list")
            .locator('[data-chat-message-id="message-127"]').waitFor({ state: "visible" })
          const bottom = await viewport.evaluate((node) => node.scrollTop)
          assert(bottom > 1000)
          await viewport.hover()
          await page.mouse.wheel(0, -180)
          await page.waitForFunction((bottom) =>
            document.querySelector("[data-chat-navigation-viewport]")!.scrollTop < bottom, bottom)
          const beforeReturn = await viewport.evaluate((node) => node.scrollTop)
          await page.evaluate(() => {
            window.dispatchEvent(new Event("focus"))
            return new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
          })
          assert.equal(await viewport.evaluate((node) => node.scrollTop), beforeReturn)
          return { initialScrollTop: bottom }
        } finally {
          await restore.evaluate((reset) => reset())
          await restore.dispose()
        }
      })
    }
    assert.deepEqual(errors, [], "no unhandled browser errors")
  } finally {
    writeFileSync(
      join(artifacts, "browser-results.json"),
      JSON.stringify({ baseline, results, errors }, null, 2)
    )
    await app.close()
  }
  assert(
    results.every((result) => result.passed),
    "Some navigation regressions failed"
  )
}
void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
