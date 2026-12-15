import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { compile } from "@tailwindcss/node"
import { Scanner } from "@tailwindcss/oxide"
import { build } from "esbuild"
import { _electron, chromium, type Page } from "playwright"
import type { WorkspaceFilePreviewSource } from "../src/shared/workspace-file-preview"

async function addWorkflowSplitStyles(page: Page, root: string) {
  const source = join(root, "src/renderer/src")
  const cssPath = join(source, "index.css")
  const css = await compile(readFileSync(cssPath, "utf8").replace(/^@import "@fontsource\/inter\/\d+\.css";$/gm, ""), {
    base: source,
    from: cssPath,
    onDependency: () => undefined
  })
  const scanner = new Scanner({ sources: [{ base: source, pattern: "**/*", negated: false }, ...css.sources] })
  return page.addStyleTag({ content: css.build(scanner.scan()) })
}

async function assertFullViewReturnFocus(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { renderWorkflowCardSplitFixture: (expanded: boolean) => void })
      .renderWorkflowCardSplitFixture(false)
  })
  const card = page.getByRole("region", { name: "已完成的 worktree 工作流", exact: true })
  const details = card.getByRole("button", { name: "查看实例详情", exact: true })
  const agent = card.getByRole("button", { name: /^交付阶段代理 1\D/ })
  const tabs = page.getByRole("tablist", { name: "工作流标签页" })
  const fullView = page.getByRole("button", { name: "全视图", exact: true })
  const back = page.getByRole("button", { name: "返回", exact: true })

  await agent.press("Enter")
  await tabs.getByRole("tab", { name: "交付阶段代理 1 #1", exact: true }).waitFor()
  const restoredFocus: boolean[] = []
  for (const trigger of [details, agent]) {
    await trigger.press("Enter")
    await fullView.click()
    await card.waitFor({ state: "hidden" })
    await back.press("Enter")
    await tabs.waitFor({ state: "hidden" })
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    restoredFocus.push(await trigger.evaluate(button => button.matches(":focus")))
  }
  assert.deepEqual(restoredFocus, [true, true], "both full-view Back buttons should focus their original card control")

  await details.press("Enter")
  await tabs.getByRole("tab", { name: "已完成的 worktree 工作流", exact: true }).waitFor()
  assert.deepEqual(await tabs.getByRole("tab").allTextContents(), ["交付阶段代理 1 #1", "已完成的 worktree 工作流"])

  await fullView.click()
  await card.waitFor({ state: "hidden" })
  const restore = await back.evaluateHandle((button: HTMLButtonElement) => {
    const scheduled: FrameRequestCallback[] = []
    const requestFrame = window.requestAnimationFrame
    window.requestAnimationFrame = (callback) => scheduled.push(callback)
    try {
      button.click()
    } finally {
      window.requestAnimationFrame = requestFrame
    }
    return () => scheduled.forEach(callback => callback(performance.now()))
  })
  await tabs.waitFor({ state: "hidden" })
  await agent.focus()
  await restore.evaluate(resume => resume())
  await restore.dispose()
  assert(await agent.evaluate(button => button.matches(":focus")), "restoring focus must yield to a newly focused control")
}

async function assertCompactWorkflowCardVisibleInSplit(page: Page, root: string): Promise<void> {
  await addWorkflowSplitStyles(page, root)
  await assertFullViewReturnFocus(page)
  const card = page.getByRole("region", { name: "已完成的 worktree 工作流", exact: true })
  const secondAgent = card.getByRole("button", { name: /^交付阶段代理 2\D/ })
  const firstAgent = card.getByRole("button", { name: /^交付阶段代理 1\D/ })
  const summary = card.getByText("6 个阶段 · 100 个子代理", { exact: true })
  const tabs = page.getByRole("tablist", { name: "工作流标签页" })
  const splitView = page.locator("[data-workflow-inspector-split]")
  const fileCard = page.getByRole("region", { name: "本轮文件变更", exact: true })
  const fileTitle = fileCard.getByRole("heading", { name: "已编辑 1 个文件", exact: true })

  for (const status of ["running", "error"] as const) {
    await page.evaluate(status => {
      (window as unknown as { renderWorkflowPhaseFixture: (running: number, total: number, status: string) => void })
        .renderWorkflowPhaseFixture(status === "running" ? 12 : 0, 100, status)
    }, status)
    await card.getByRole("button", { name: status === "running" ? "取消" : "复制续跑指引", exact: true }).waitFor()
    await card.evaluate(node => { node.style.width = "196px" })
    const header = card.locator(":scope > div").first()
    assert(await header.evaluate(node => {
      const bounds = node.getBoundingClientRect()
      return [...node.querySelectorAll("button")].every(button => {
        const rect = button.getBoundingClientRect()
        return rect.width > 0 && rect.left >= bounds.left && rect.right <= bounds.right + 1
      })
    }), `all ${status} controls should fit in a narrow header`)
  }

  for (const sideFull of [false, true]) {
    await page.evaluate((expanded) => {
      (window as unknown as { renderWorkflowCardSplitFixture: (expanded: boolean) => void })
        .renderWorkflowCardSplitFixture(expanded)
    }, sideFull)
    await summary.waitFor()
    await fileTitle.waitFor()
    const workflowNode = await card.elementHandle()
    const fileNode = await fileCard.elementHandle()
    assert(workflowNode && fileNode)
    if (sideFull) {
      const toggleMain = page.getByRole("button", { name: "切换侧聊全屏标签", exact: true })
      await toggleMain.click()
      await card.waitFor({ state: "hidden" })
      await fileCard.waitFor({ state: "hidden" })
      await toggleMain.click()
      await summary.waitFor()
      await fileTitle.waitFor()
    }
    const initial = await card.boundingBox()
    await secondAgent.click()
    await tabs.getByRole("tab", { name: "交付阶段代理 2 #2", exact: true }).waitFor()
    const split = await card.boundingBox()
    assert(initial && split && split.width < initial.width && split.height > 40)
    assert(await summary.isVisible(), "splitting the chat should preserve the known workflow counts")
    assert(await summary.evaluate(node => node.scrollWidth <= node.clientWidth + 1),
      "the full count should fit at this split width")
    await fileTitle.waitFor()

    const column = splitView.locator(":scope > section").first()
    const cardTitle = card.locator("button[aria-expanded]")
    const icon = cardTitle.locator("svg").first()
    const phase = await card.locator("ol > li").first().elementHandle()
    assert(phase)
    await column.evaluate((element) => { element.style.width = "230px" })
    await icon.waitFor({ state: "hidden" })
    await page.waitForFunction((element) => element.getBoundingClientRect().width === 128, phase)
    assert(await summary.evaluate(node => node.clientWidth > 0), "narrow cards should keep a visible count")
    const details = await card.getByRole("button", { name: "查看实例详情", exact: true }).boundingBox()
    const narrow = await card.boundingBox()
    assert(details && narrow && details.x >= narrow.x && details.x + details.width <= narrow.x + narrow.width)
    await fileTitle.waitFor()
    const review = fileCard.getByRole("button", { name: "查看变更", exact: true })
    assert.equal(await review.locator("svg").isVisible(), true)
    await column.evaluate((element) => { element.style.width = "50%" })
    await icon.waitFor()
    await page.waitForFunction((element) => element.getBoundingClientRect().width === 168, phase)
    assert.equal(await review.locator("svg").isVisible(), false)

    await cardTitle.click()
    assert.equal(await cardTitle.getAttribute("aria-expanded"), "false")
    const fullView = page.getByRole("button", { name: "全视图", exact: true })
    const readConversationSize = () => column.evaluate(node => {
      const { width, height } = node.getBoundingClientRect()
      return { width, height }
    })
    const conversationSize = await readConversationSize()
    await fullView.click()
    await card.waitFor({ state: "hidden" })
    await fileCard.waitFor({ state: "hidden" })
    assert.deepEqual(await readConversationSize(), conversationSize)
    await fullView.click()
    await fileTitle.waitFor()
    assert.equal(await cardTitle.getAttribute("aria-expanded"), "false")
    await cardTitle.click()
    await firstAgent.click()
    await tabs.getByRole("tab", { name: "交付阶段代理 1 #1", exact: true }).waitFor()
    await page.getByRole("button", { name: "收起侧边面板", exact: true }).click()
    await splitView.waitFor({ state: "detached" })
    const closed = await card.boundingBox()
    assert(closed && closed.width === initial.width && closed.height > 40)
    await summary.waitFor()
    await fileTitle.waitFor()
    assert(await card.evaluate((node, original) => node === original, workflowNode))
    assert(await fileCard.evaluate((node, original) => node === original, fileNode))
  }

  await page.evaluate(() => {
    (window as unknown as { renderWorkflowCardSplitFixture: (expanded: boolean, reviewHistory: boolean) => void })
      .renderWorkflowCardSplitFixture(false, true)
  })
  const cards = page.getByRole("region", { name: "本轮文件变更", exact: true })
  const firstTurn = cards.filter({ has: page.getByRole("heading", { name: "已编辑 2 个文件", exact: true }) })
  const secondTurn = cards.filter({ has: page.getByRole("heading", { name: "已编辑 1 个文件", exact: true }) })
  const inspector = splitView.locator(":scope > section").last()
  const patch = inspector.getByRole("region", { name: "本轮差异", exact: true })
  const agent = tabs.getByRole("tab", { name: "交付阶段代理 2 #2", exact: true })
  await secondAgent.click()
  await agent.waitFor()
  await firstTurn.getByRole("button", { name: "查看变更", exact: true }).click()
  await patch.getByText("patch for history-thread/review-first-turn/1", { exact: true }).waitFor()
  await patch.getByRole("button", { name: "查看源码", exact: true }).press("Escape")
  await agent.and(page.locator(":focus")).waitFor()
  await firstTurn.getByRole("button", { name: "查看变更", exact: true }).click()
  await patch.getByText("patch for history-thread/review-first-turn/1", { exact: true }).waitFor()
  assert.equal(await page.getByRole("dialog", { name: "文件预览", exact: true }).count(), 0)
  const patchViewport = patch.getByRole("list", { includeHidden: true })
  const readingTop = await patchViewport.evaluate(async element => {
    element.scrollTop = 420
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    return element.scrollTop
  })
  assert(readingTop > 0)
  const expandTree = inspector.getByRole("button", { name: "展开文件导航", exact: true })
  if (await expandTree.isVisible()) await expandTree.click()
  await inspector.getByRole("button", { name: "收起文件导航", exact: true }).click()
  await patch.getByRole("combobox", { name: "选择要审查的文件", exact: true }).selectOption("2")
  await patch.getByText("patch for history-thread/review-first-turn/2", { exact: true }).waitFor()
  await tabs.getByRole("tab", { name: "test/review.ts · 差异", exact: true, selected: true }).waitFor()
  await tabs.getByRole("button", { name: "关闭 test/review.ts · 差异", exact: true }).waitFor({ state: "attached" })

  await secondTurn.getByRole("button", { name: "审查 src/review.ts", exact: true }).click()
  await patch.getByText("patch for history-thread/review-second-turn/1", { exact: true }).waitFor()
  await inspector.getByRole("button", { name: "收起文件导航", exact: true }).waitFor()
  await page.evaluate(() => (window as unknown as { prepareWorkflowEditReview: () => () => void }).prepareWorkflowEditReview()())
  await patch.getByText("exact saved edit", { exact: true }).waitFor()
  await tabs.getByRole("tab", { name: "review.ts · 差异 3", exact: true, selected: true }).waitFor()
  await tabs.getByRole("tab", { name: "src/review.ts · 差异 1", exact: true }).click()
  await expandTree.waitFor()
  assert.equal(await patchViewport.evaluate(element => element.scrollTop), readingTop)
  await tabs.getByRole("button", { name: "关闭 src/review.ts · 差异 1", exact: true }).click()
  await firstTurn.getByRole("button", { name: "查看变更", exact: true }).click()
  await tabs.getByRole("tab", { name: "src/review.ts · 差异 1", exact: true }).waitFor()
  await expandTree.waitFor()
  assert.equal(await patchViewport.evaluate(element => element.scrollTop), readingTop)

  const openSource = patch.getByRole("button", { name: "查看源码", exact: true })
  const sourceTab = tabs.getByRole("tab", { name: "review.ts", exact: true })
  const sourceViewer = inspector.getByRole("region", { name: "当前文件", exact: true })
  const firstSourceLine = sourceViewer.locator("[data-source-line-number='1']")
  const sourceViewport = sourceViewer.locator("[data-radix-scroll-area-viewport]")
  const openCurrent = secondTurn.getByRole("button", { name: "打开当前文件 src/review.ts", exact: true })
  await tabs.getByRole("tab", { name: "src/review.ts · 差异 2", exact: true }).click()
  await patch.getByText("patch for history-thread/review-second-turn/1", { exact: true }).waitFor()
  await openCurrent.click()
  await sourceTab.waitFor()
  await firstSourceLine.waitFor()
  assert.equal(await page.getByRole("dialog", { name: "文件预览", exact: true }).count(), 0)
  const sourceTop = await sourceViewport.evaluate(async element => {
    element.scrollTop = 420
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    return element.scrollTop
  })
  assert(sourceTop > 0)

  await tabs.getByRole("tab", { name: "src/review.ts · 差异 1", exact: true }).click()
  await patchViewport.waitFor()
  assert.equal(await patchViewport.evaluate(element => element.scrollTop), readingTop)
  await openSource.click()
  await firstSourceLine.waitFor()
  assert.equal(await sourceTab.count(), 1)
  assert.equal(await sourceTab.getAttribute("aria-selected"), "true")
  assert.equal(await sourceViewport.evaluate(element => element.scrollTop), sourceTop)
  await tabs.getByRole("button", { name: "关闭 review.ts", exact: true }).click()
  await openCurrent.click()
  await firstSourceLine.waitFor()
  assert.equal(await sourceTab.count(), 1)
  assert.equal(await sourceViewport.evaluate(element => element.scrollTop), sourceTop)

  type WorkspaceEditFixture = Window & {
    startWorkspaceFixtureEdit: () => void
    finishWorkspaceFixtureEdit: (path: string, content: string) => void
    getWorkflowPreviewReads: () => WorkspaceFilePreviewSource[]
  }
  const countSourceReads = () => page.evaluate(() => (window as WorkspaceEditFixture).getWorkflowPreviewReads()
    .filter(source => source.filePath === "/workflow-fixture/src/review.ts").length)
  const finishEdit = (path: string, content: string) => page.evaluate(async ({ path, content }) => {
    const fixture = window as WorkspaceEditFixture
    fixture.startWorkspaceFixtureEdit()
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    fixture.finishWorkspaceFixtureEdit(path, content)
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  }, { path, content })
  const initialReads = await countSourceReads()
  await finishEdit("docs/source.ts", "export const unrelatedEdit = true")
  assert.equal(await countSourceReads(), initialReads)
  await finishEdit("src/review.ts", "export const reviewSourceAfterCompletion = true")
  await sourceViewer.getByText(/reviewSourceAfterCompletion/).first().waitFor()
  assert.equal(await countSourceReads(), initialReads + 1)
  assert.equal(await sourceTab.getAttribute("aria-selected"), "true")
  await tabs.getByRole("tab", { name: "src/review.ts · 差异 2", exact: true }).click()
  await patch.getByText("patch for history-thread/review-second-turn/1", { exact: true }).waitFor()

  await agent.click()
  assert.equal(await agent.getAttribute("aria-selected"), "true")
  await patch.waitFor({ state: "detached" })

  await page.evaluate(() => (window as unknown as { renderProjectWorkflowReviewFixture: () => void }).renderProjectWorkflowReviewFixture())
  await secondAgent.click()
  await agent.waitFor()
  const drawer = page.getByRole("dialog", { name: "文件预览", exact: true })
  const reviewTab = tabs.getByRole("tab", { name: "src/review.ts · 差异", exact: true })
  await firstTurn.getByRole("button", { name: "查看变更", exact: true }).click()
  await reviewTab.or(drawer).waitFor()
  assert.equal(await drawer.count(), 0, "Project session review should use a workflow tab")
  await patch.getByText("patch for history-thread/review-first-turn/1", { exact: true }).waitFor()
  await openCurrent.click()
  await sourceTab.or(drawer).waitFor()
  assert.equal(await drawer.count(), 0, "Project session source should use a workflow tab")
  await firstSourceLine.waitFor()
  await reviewTab.click({ button: "right" })
  const reviewElement = await reviewTab.elementHandle()
  assert(reviewElement)
  await page.getByRole("menuitem", { name: "关闭其他标签页", exact: true }).evaluate(async (item, tab) => {
    // Let the menu commit without allowing its queued focus callback to run before Escape.
    const menuItem = item as HTMLElement
    const reviewTab = tab as HTMLElement
    menuItem.click()
    await Promise.resolve()
    reviewTab.focus()
    reviewTab.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
  }, reviewElement)
  await tabs.waitFor({ state: "hidden" })
  await firstTurn.getByRole("button", { name: "查看变更", exact: true }).and(page.locator(":focus")).waitFor()
  await secondAgent.click()
  await agent.waitFor()
  await page.evaluate(async () => {
    (window as unknown as { leaveProjectWhileReviewArrives: () => void }).leaveProjectWhileReviewArrives()
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })
  assert.equal(await drawer.count(), 0, "A late project review must not open over the newly selected view")

  await assertManualTabSelectionSupersedesColdReview(page)
}

async function assertManualTabSelectionSupersedesColdReview(page: Page): Promise<void> {
  for (const action of ["select-open-tab", "select-active-tab", "open-new-tab", "reopen-tab"] as const) {
    await page.evaluate(() => {
      (window as unknown as { renderWorkflowCardSplitFixture: (sideFull: boolean) => void })
        .renderWorkflowCardSplitFixture(false)
    })
    await page.getByText("2 个文件已更改", { exact: true }).waitFor({ state: "detached" })
    await assertTabNavigationSupersedesColdReview(page, action)
  }
  await assertCloseDuringWorkflowReview(page)
}

async function assertCloseDuringWorkflowReview(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { renderWorkflowCardSplitFixture: (sideFull: boolean, reviewHistory: boolean) => void })
      .renderWorkflowCardSplitFixture(false, true)
  })
  const card = page.getByRole("region", { name: "已完成的 worktree 工作流", exact: true })
  const tabs = page.getByRole("tablist", { name: "工作流标签页" })
  const agentTab = tabs.getByRole("tab", { name: "交付阶段代理 2 #2", exact: true })
  const editTab = tabs.getByRole("tab", { name: "review.ts · 差异", exact: true })
  const prepareReview = () => page.evaluateHandle(() =>
    (window as unknown as { prepareWorkflowEditReview: () => () => void }).prepareWorkflowEditReview())
  await card.getByRole("button", { name: /^交付阶段代理 1\D/ }).click()
  await card.getByRole("button", { name: /^交付阶段代理 2\D/ }).click()
  const firstReview = await prepareReview()
  await tabs.getByRole("tab", { name: "交付阶段代理 1 #1", exact: true }).click({ button: "middle" })
  await firstReview.evaluate(finish => finish())
  await firstReview.dispose()
  await editTab.and(tabs.locator('[aria-selected="true"]')).waitFor()

  const sameFileReview = await prepareReview()
  await tabs.getByRole("button", { name: "关闭 review.ts · 差异", exact: true }).click()
  await agentTab.and(tabs.locator('[aria-selected="true"]')).waitFor()
  await sameFileReview.evaluate(async finish => {
    finish()
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })
  await sameFileReview.dispose()
  assert.equal(await editTab.count(), 0, "closing the selected file keeps a pending request for it from reopening it")
  assert.equal(await agentTab.getAttribute("aria-selected"), "true")
}

async function assertTabNavigationSupersedesColdReview(
  page: Page,
  action: "select-open-tab" | "select-active-tab" | "open-new-tab" | "reopen-tab"
): Promise<void> {
  const finishRead = await page.evaluateHandle(() => {
    const fixture = window as unknown as { renderWorkflowCardSplitFixture: (sideFull: boolean, reviewHistory: "compact") => void }
    const { files } = window.api.turnFiles
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    window.api.turnFiles.files = async (thread, turn) => {
      await held
      return files(thread, turn)
    }
    fixture.renderWorkflowCardSplitFixture(false, "compact")
    return () => {
      window.api.turnFiles.files = files
      release()
    }
  })
  const card = page.getByRole("region", { name: "已完成的 worktree 工作流", exact: true })
  const tabs = page.getByRole("tablist", { name: "工作流标签页" })
  const expectedTab = action === "open-new-tab" ? "新标签页" :
    action === "select-active-tab" ? "交付阶段代理 2 #2" : "交付阶段代理 1 #1"
  const selectedTab = tabs.getByRole("tab", { name: expectedTab, exact: true, selected: true })
  const summary = page.getByRole("region", { name: "本轮文件变更", exact: true }).filter({ hasText: "2 个文件已更改" })
  const review = summary.getByRole("button", { name: "查看变更", exact: true })
  try {
    await card.getByRole("button", { name: /^交付阶段代理 1\D/ }).click()
    await card.getByRole("button", { name: /^交付阶段代理 2\D/ }).click()
    await tabs.getByRole("tab", { name: "交付阶段代理 2 #2", exact: true, selected: true }).waitFor()
    if (action === "reopen-tab") {
      const tab = tabs.getByRole("tab", { name: expectedTab, exact: true })
      await tab.click({ button: "middle" })
      await tab.waitFor({ state: "detached" })
    }
    await review.click()
    await review.and(page.locator(":disabled")).waitFor()
    if (action === "open-new-tab") await page.getByRole("button", { name: "新增标签", exact: true }).click()
    else if (action === "reopen-tab") {
      await page.getByRole("button", { name: "标签页总览", exact: true }).click()
      await page.getByRole("rowgroup", { name: "最近关闭的标签页", exact: true })
        .getByRole("button", { name: expectedTab, exact: true }).click()
    }
    else await tabs.getByRole("tab", { name: expectedTab, exact: true }).click()
    await selectedTab.waitFor()
  } finally {
    await finishRead.evaluate(release => release())
    await finishRead.dispose()
  }
  await review.and(page.locator(":enabled")).waitFor()
  assert.equal(await tabs.getByRole("tab", { selected: true }).textContent(), expectedTab,
    `the late summary should yield to ${action}`)
  assert.equal(await tabs.getByRole("tab").count(), action === "open-new-tab" ? 3 : 2)

  await review.click()
  await tabs.getByRole("tab", { name: "src/review.ts · 差异", exact: true, selected: true }).waitFor()
}

async function assertPhaseOverflow(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { renderWorkflowPhaseFixture: () => void }).renderWorkflowPhaseFixture()
  })
  const panel = page.getByRole("complementary", { name: "工作流运行详情", exact: true })
  const list = panel.getByRole("region", { name: "工作流阶段", exact: true })
  const cardList = page.getByRole("main").getByRole("list", { name: "交付阶段的子代理", exact: true })
  const more = cardList.getByRole("button", { name: /^还有 95 个子代理 · / })
  const phaseButton = (name: string) => list.getByTitle(name, { exact: true }).and(list.getByRole("button"))
  const launch = page.getByRole("button", { name: "查看工作流：已完成的 worktree 工作流", exact: true })
  const prep = page.getByRole("main").getByTitle("准备阶段", { exact: true })
  await prep.getByRole("img", { name: "已完成", exact: true }).waitFor({ state: "attached" })
  await launch.press("Enter")
  await panel.waitFor()
  assert.equal(await page.getByText("RAW ARGUMENTS", { exact: true }).count(), 0)
  await panel.getByRole("button", { name: "返回", exact: true }).click()
  await panel.waitFor({ state: "hidden" })
  assert.equal(await launch.evaluate((element) => document.activeElement === element), true)
  await more.waitFor()
  assert.equal(await cardList.getByRole("listitem").count(), 6)
  assert.match(await cardList.getByRole("listitem").nth(4).innerText(), /^交付阶段代理 5\D/)
  await more.press("Enter")
  await panel.waitFor()
  const title = await panel.getByRole("heading", { name: "已完成的 worktree 工作流", exact: true }).boundingBox()
  const status = await panel.locator("header").getByRole("status").filter({ hasText: "运行中" }).boundingBox()
  const summary = panel.locator("[data-workflow-run-summary]")
  const stats = await summary.boundingBox()
  assert(title && status && stats && title.y < status.y && status.y < stats.y)
  assert.match(await summary.innerText(), /^0\/200 个子代理运行中 · 6 个阶段 · 已完成 200\/200 · 已运行 /)
  assert.equal(await phaseButton("交付阶段").getAttribute("aria-expanded"), "true")
  await list.getByRole("heading", { name: "95 个已完成", exact: true }).waitFor()
  await list.getByRole("button", { name: /^交付阶段代理 1\D/ }).getByText("1 个任务", { exact: true }).waitFor()
  assert.equal(await cardList.getByText("1 个任务", { exact: true }).count(), 0)
  assert((await list.getByRole("button").count()) < 100)
  assert.equal(await panel.getByText("结果", { exact: true }).count(), 0)
  assert.equal(await page.getByRole("dialog").count(), 0)
  const composer = page.getByRole("textbox", { name: "主会话输入" })
  await composer.click()
  await page.keyboard.type("仍可输入")
  assert.equal(await composer.inputValue(), "仍可输入")
  assert.equal(await panel.isVisible(), true)

  await list.focus()
  await page.keyboard.press("Escape")
  await panel.waitFor({ state: "hidden" })
  await page.locator("button:focus").filter({ hasText: "还有 95 个" }).waitFor()

  await more.click()
  await panel.getByRole("button", { name: "返回", exact: true }).click()
  await panel.waitFor({ state: "hidden" })
  await page.locator("button:focus").filter({ hasText: "还有 95 个" }).waitFor()

  await more.press("Space")
  await list.getByRole("heading", { name: "95 个已完成", exact: true }).waitFor()
  await phaseButton("交付阶段").press("Enter")
  await list.getByRole("heading", { name: "95 个已完成", exact: true }).waitFor({ state: "hidden" })
  for (const phase of ["准备阶段", "交付阶段", "自检阶段", "走查阶段", "汇总阶段", "归档阶段"]) {
    await phaseButton(phase).waitFor()
    assert.equal(await phaseButton(phase).getAttribute("aria-expanded"), "false")
  }
  assert.equal(await phaseButton("准备阶段").getAttribute("aria-description"), "已完成")
  assert.equal(await phaseButton("自检阶段").getAttribute("aria-description"), "没有阶段执行记录")
  const collapsedArchive = list.getByRole("button", { name: "展开阶段 归档阶段", exact: true })
  assert.equal(await collapsedArchive.getAttribute("aria-description"), "已完成，100 个成功（含复用），0 个失败，0 个运行中")
  assert.equal(await collapsedArchive.locator("[data-workflow-roster-meter] > span").count(), 1)
  await collapsedArchive.press("Enter")
  await list.getByRole("button", { name: "收起阶段 归档阶段", exact: true }).waitFor()
  await phaseButton("归档阶段").and(list.locator('[aria-expanded="true"]')).waitFor()
  await list.evaluate((node) => { node.scrollTop = node.scrollHeight })
  const archiveMore = list.locator('[data-workflow-phase="归档阶段"]').getByRole("button", { name: /^还有 95 个子代理 · / })
  await archiveMore.waitFor()
  await archiveMore.getByText("还有 95 个", { exact: true }).waitFor()
  await archiveMore.getByTitle("95 个已完成").waitFor()
  assert.equal(await archiveMore.getAttribute("aria-expanded"), "false")
  await archiveMore.press("Enter")
  assert.equal(await archiveMore.getAttribute("aria-expanded"), "true")
  assert.equal(await archiveMore.getByTitle("95 个已完成").count(), 0)
  await list.getByRole("heading", { name: "95 个已完成", exact: true }).waitFor()
  await archiveMore.press("Enter")
  await list.getByRole("heading", { name: "95 个已完成", exact: true }).waitFor({ state: "hidden" })
  await list.press("Escape")
  await panel.waitFor({ state: "hidden" })

  await more.press("Enter")
  await list.getByRole("heading", { name: "95 个已完成", exact: true }).waitFor()
  assert(await list.evaluate((node) => {
    node.scrollTop = node.scrollHeight
    return node.scrollTop > 0
  }))
  const left = await list.getByRole("button", { name: /^交付阶段代理 98\D/ }).boundingBox()
  const right = await list.getByRole("button", { name: /^交付阶段代理 99\D/ }).boundingBox()
  assert(left && right && left.y === right.y && left.x < right.x)
  await panel.getByRole("button", { name: /^交付阶段代理 100\D/ }).press("Enter")
  await panel.waitFor({ state: "hidden" })
  await page.getByText("交付阶段代理 100", { exact: true }).waitFor()
  assert.deepEqual(await page.evaluate(() => {
    return (window as unknown as { getWorkflowAgentFocus: () => unknown }).getWorkflowAgentFocus()
  }), {
    threadId: "history-thread",
    runId: "wf_browserhistory",
    agentIndex: 100,
    label: "交付阶段代理 100",
    status: "completed"
  })
  assert.deepEqual(await page.evaluate(() => (
    window as unknown as { getWorkflowAgentReads: () => unknown }
  ).getWorkflowAgentReads()), [{ threadId: "history-thread", runId: "wf_browserhistory", agentIndex: 100 }])
  await page.getByRole("button", { name: "返回工作流", exact: true }).click()
  await panel.waitFor()
  await panel.getByRole("button", { name: "返回", exact: true }).click()
  await page.getByText("交付阶段代理 100", { exact: true }).waitFor({ state: "hidden" })

  await more.click()
  await panel.waitFor()
  const switchThread = page.getByRole("button", { name: "切换会话", exact: true })
  await switchThread.click()
  await panel.waitFor({ state: "hidden" })
  await switchThread.click()
  await more.waitFor()
  assert.equal(await panel.count(), 0)

  await page.getByRole("button", { name: "查看实例详情", exact: true }).press("Enter")
  await panel.waitFor()
  const overviewMore = list.locator('[data-workflow-phase="交付阶段"]').getByRole("button", { name: /^还有 95 个子代理 · / })
  await overviewMore.waitFor()
  assert.equal(await overviewMore.getAttribute("aria-expanded"), "false")
  await panel.getByRole("button", { name: "完整实例详情", exact: true }).press("Enter")
  await panel.getByRole("button", { name: "返回", exact: true }).click()
  await page.getByRole("button", { name: "运行历史", exact: true }).press("Enter")
  assert.deepEqual(await page.evaluate(() => (
    window as unknown as { workflowPhaseOpenRequests: Array<string | null> }
  ).workflowPhaseOpenRequests), ["wf_browserhistory", null])

  await more.click()
  await panel.waitFor()
  await page.getByRole("button", { name: "新增标签", exact: true }).click()
  await page.getByRole("tab", { name: "新标签页", exact: true }).waitFor()
  await page.getByRole("button", { name: "切换展示", exact: true }).click()
  await panel.waitFor({ state: "hidden" })
  await more.waitFor({ state: "hidden" })
  assert.deepEqual(await page.evaluate(() => (
    window as unknown as { workflowPhaseOpenRequests: Array<string | null> }
  ).workflowPhaseOpenRequests), ["wf_browserhistory", null, "wf_browserhistory"],
  "switching from the workflow launcher reopens the same run in classic details")
  await page.getByRole("button", { name: "查看该子代理的实时工具流", exact: true }).first().click()
  await page.getByText("子代理工具流", { exact: false }).waitFor()
  await page.getByRole("button", { name: "返回", exact: true }).click()
  await page.getByText("子代理工具流", { exact: false }).waitFor({ state: "hidden" })
}

async function assertWorkflowFallbackUsesMostRecentOpenTab(page: Page): Promise<void> {
  type PhaseFixture = {
    renderWorkflowPhaseFixture: () => void
    openWorkflowAgentWithoutStart: () => void
    openWorkflowPhaseTab: (runId: string, runName: string) => void
    workflowPhaseOpenRequests: Array<string | null>
  }
  const launchFirst = page.getByRole("button", { name: "查看工作流：已完成的 worktree 工作流", exact: true })
  const tabs = page.getByRole("tablist", { name: "工作流标签页" })
  const toggleMode = page.getByRole("button", { name: "切换展示", exact: true })
  await page.evaluate(() => (window as unknown as PhaseFixture).renderWorkflowPhaseFixture())
  await launchFirst.waitFor()
  await toggleMode.click()
  await launchFirst.waitFor({ state: "detached" })
  await page.evaluate(() => (window as unknown as PhaseFixture).openWorkflowAgentWithoutStart())
  const classicAgent = page.getByText("无开始时间的子代理", { exact: true })
  await classicAgent.waitFor()
  await toggleMode.click()
  await tabs.getByRole("tab", { name: "无开始时间的子代理 #1", selected: true }).waitFor()
  await page.getByRole("button", { name: "新增标签", exact: true }).click()
  await tabs.getByRole("tab", { name: "新标签页", selected: true }).waitFor()
  await toggleMode.click()
  await tabs.waitFor({ state: "detached" })
  await classicAgent.waitFor()

  for (const scenario of ["keep", "close", "remount-and-close"] as const) {
    await page.evaluate(() => (window as unknown as PhaseFixture).renderWorkflowPhaseFixture())
    await launchFirst.click()
    const first = page.getByRole("tab", { name: "已完成的 worktree 工作流", exact: true })
    await first.waitFor()

    await page.evaluate(() => (window as unknown as PhaseFixture).openWorkflowPhaseTab("wf_earlier", "历史实例"))
    const earlier = page.getByRole("tab", { name: "历史实例", exact: true })
    await earlier.waitFor()
    if (scenario === "close") {
      await page.evaluate(() => (window as unknown as PhaseFixture).openWorkflowPhaseTab("wf_other", "另一实例"))
      await page.getByRole("tab", { name: "另一实例", exact: true }).waitFor()
      await earlier.click()
    }

    await first.click()
    if (scenario === "remount-and-close") {
      await page.getByRole("button", { name: "收起侧边面板", exact: true }).click()
      await tabs.waitFor({ state: "detached" })
      await launchFirst.click()
      await earlier.waitFor()
    }
    const newTab = page.getByRole("button", { name: "新增标签", exact: true })
    await newTab.click()
    await page.getByRole("tab", { name: "新标签页", exact: true }).waitFor()
    if (scenario !== "keep") {
      await first.click({ button: "middle" })
      await first.waitFor({ state: "detached" })
      await earlier.waitFor()
    }
    await page.getByRole("button", { name: "切换展示", exact: true }).click()
    await tabs.waitFor({ state: "hidden" })
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as PhaseFixture).workflowPhaseOpenRequests),
      [scenario === "keep" ? "wf_browserhistory" : "wf_earlier"],
      `classic details should reopen the remaining workflow after ${scenario}`
    )
  }

  await page.evaluate(() => (window as unknown as PhaseFixture).renderWorkflowPhaseFixture())
  const openPhase = async (name: string) => {
    await page.evaluate(name => (window as unknown as PhaseFixture).openWorkflowPhaseTab(`wf_${name}`, `工作流 ${name}`), name)
    await tabs.getByRole("tab", { name: `工作流 ${name}`, exact: true, selected: true }).waitFor()
  }
  await openPhase("B")
  await openPhase("A")
  await tabs.getByRole("tab", { name: "工作流 B", exact: true }).click()
  await page.getByRole("button", { name: "收起侧边面板", exact: true }).click()
  await tabs.waitFor({ state: "detached" })
  await openPhase("C")
  await page.getByRole("button", { name: "新增标签", exact: true }).click()
  await tabs.getByRole("tab", { name: "新标签页", selected: true }).waitFor()
  const reopened = tabs.getByRole("tab", { name: "工作流 C", exact: true })
  await reopened.click({ button: "middle" })
  await reopened.waitFor({ state: "detached" })
  await page.getByRole("button", { name: "切换展示", exact: true }).click()
  await tabs.waitFor({ state: "hidden" })
  assert.deepEqual(await page.evaluate(() => (window as unknown as PhaseFixture).workflowPhaseOpenRequests), ["wf_B"],
    "classic details should restore B after revisiting B, collapsing, and closing C from the launcher")
}

async function assertScrollablePhasesAreReachable(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as {
      renderWorkflowPhaseFixture: (running: number, visible: number) => void
    }).renderWorkflowPhaseFixture(0, 3)
  })
  const card = page.getByRole("main")
  const rail = card.getByRole("list", { name: "工作流阶段", exact: true })
  const archiveAgents = rail.getByRole("list", { name: "归档阶段的子代理" })
  await rail.evaluate(node => {
    Object.assign(node.style, { display: "grid", gridAutoColumns: "168px", columnGap: "24px", width: "500px", overflowX: "auto" })
    node.scrollLeft = 0
  })
  const archiveLamp = card.getByRole("button", { name: "定位阶段：归档阶段 · 已完成", exact: true })
  assert.equal(await archiveLamp.getAttribute("title"), "归档阶段 · 已完成")
  await archiveLamp.locator("span.bg-status-nominal").waitFor({ state: "attached" })
  await archiveLamp.click()
  await page.waitForFunction(node => node.scrollLeft > 0, await rail.elementHandle())
  await rail.getByTitle("归档阶段", { exact: true }).locator("span.bg-status-nominal").waitFor({ state: "attached" })
  const more = archiveAgents.getByRole("button", { name: "还有 95 个子代理" })
  await more.press("Enter")

  const panel = page.getByRole("complementary", { name: "工作流运行详情", exact: true })
  const list = panel.getByRole("region", { name: "工作流阶段", exact: true })
  const archive = list.getByTitle("归档阶段", { exact: true }).and(list.getByRole("button"))
  await archive.waitFor()
  await archive.locator("span.bg-status-nominal").waitFor({ state: "attached" })
  assert.equal(await archive.getAttribute("aria-expanded"), "true")
  const archiveRect = await archive.boundingBox()
  const listRect = await list.boundingBox()
  assert(archiveRect && listRect && archiveRect.y >= listRect.y && archiveRect.y < listRect.y + listRect.height)
  await list.getByRole("heading", { name: "95 个已完成", exact: true }).waitFor()
  await list.evaluate((node) => { node.scrollTop = node.scrollHeight })
  await list.getByRole("button", { name: /^归档阶段代理 100\D/ }).press("Enter")
  await page.getByText("归档阶段代理 100", { exact: true }).waitFor()
  assert.deepEqual(await page.evaluate(() => (
    window as unknown as { getWorkflowAgentReads: () => unknown }
  ).getWorkflowAgentReads()), [{ threadId: "history-thread", runId: "wf_browserhistory", agentIndex: 200 }])
  await page.getByRole("button", { name: "返回工作流", exact: true }).click()
  await panel.getByRole("button", { name: "返回", exact: true }).click()

  await page.evaluate(() => {
    const fixture = window as unknown as { workflowPhaseRun: import("../src/renderer/src/lib/workflow-run-view").WorkflowRunView }
    const phases = Array.from({ length: 1000 }, (_, index) => `阶段 ${index + 1}`)
    const sample = fixture.workflowPhaseRun.agents[0]
    fixture.workflowPhaseRun = { ...fixture.workflowPhaseRun, phases, currentPhase: phases[0], agents:
      phases.map((phase, index) => ({ ...sample, phase, label: phase, agentIndex: index + 1 })) }
    window.dispatchEvent(new Event("workflow-phase-fixture-run"))
  })
  const last = rail.getByRole("list", { name: "阶段 1000的子代理", exact: true })
  await rail.getByText("阶段 1", { exact: true }).first().waitFor()
  const height = await rail.evaluate(node => node.clientHeight)
  await rail.evaluate(node => { node.scrollLeft = node.scrollWidth })
  await last.waitFor()
  assert(await rail.locator(":scope > li").count() <= 9)
  assert.equal(await rail.evaluate(node => node.clientHeight), height)

}

async function assertHistoricalPhaseLanding(page: Page): Promise<void> {
  type HistoricalPhaseFixture = Window & {
    renderHistoricalWorkflowPhaseFixture: () => void
    getWorkflowRunReads: () => number
    deferNextWorkflowRunRead: () => void
    finishDeferredWorkflowRunRead: () => void
    setWorkflowHistoryResponse: (mode: "error" | "historical-phase") => void
  }
  const panel = page.getByRole("complementary", { name: "工作流运行详情", exact: true })
  await panel.waitFor({ state: "hidden" })
  await page.evaluate(() => (window as HistoricalPhaseFixture).renderHistoricalWorkflowPhaseFixture())
  const card = page.getByRole("main").getByRole("region", { name: "已保存的多阶段工作流", exact: true })
  await card.waitFor()
  const rail = card.getByRole("list", { name: "工作流阶段", exact: true })
  await rail.evaluate(node => {
    Object.assign(node.style, { display: "grid", gridAutoColumns: "168px", columnGap: "24px", width: "500px", overflowX: "auto" })
    node.scrollLeft = node.scrollWidth
  })
  const openRoster = rail.getByRole("list", { name: "最后归档阶段的子代理", exact: true })
    .getByRole("button", { name: /^还有 4 个子代理 · / })
  await openRoster.press("Enter")

  const list = panel.getByRole("region", { name: "工作流阶段", exact: true })
  const target = "收起阶段 最后归档阶段"
  await list.getByRole("button", { name: target, exact: true }).waitFor()
  await page.waitForFunction(() => (window as HistoricalPhaseFixture).getWorkflowRunReads() === 1)
  await page.evaluate(() => (window as HistoricalPhaseFixture).finishDeferredWorkflowRunRead())
  await panel.getByText("25 个阶段", { exact: false }).waitFor()
  await page.waitForFunction(({ scroller, target }) => {
    const phase = scroller.querySelector(`[aria-label="${target}"]`)
    const top = phase?.getBoundingClientRect().top
    const viewport = scroller.getBoundingClientRect()
    return scroller.scrollTop > 0 && top !== undefined && top >= viewport.top && top < viewport.bottom
  }, { scroller: await list.elementHandle(), target })
  await list.getByRole("heading", { name: "4 个已完成", exact: true }).waitFor()

  const savedTop = await list.evaluate((node) => {
    node.scrollTop -= 38
    return node.scrollTop
  })
  assert(savedTop > 0)
  const collapsePanel = page.getByRole("button", { name: "收起侧边面板", exact: true })
  await collapsePanel.click()
  await panel.waitFor({ state: "hidden" })
  await page.evaluate(() => (window as HistoricalPhaseFixture).deferNextWorkflowRunRead())
  await openRoster.press("Enter")
  await page.waitForFunction(() => (window as HistoricalPhaseFixture).getWorkflowRunReads() === 2)
  const loadingStages = panel.getByRole("status").filter({ hasText: "正在加载阶段…" })
  await loadingStages.waitFor()
  await page.evaluate(async () => {
    const fixture = window as HistoricalPhaseFixture
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    fixture.finishDeferredWorkflowRunRead()
  })
  await panel.getByText("25 个阶段", { exact: false }).waitFor()
  await loadingStages.waitFor({ state: "hidden" })
  await page.waitForFunction(({ scroller, savedTop }) => scroller.scrollTop === savedTop,
    { scroller: await list.elementHandle(), savedTop })
  await list.getByRole("button", { name: target, exact: true }).waitFor()

  await collapsePanel.click()
  await panel.waitFor({ state: "hidden" })
  await page.evaluate(() => (window as HistoricalPhaseFixture).setWorkflowHistoryResponse("error"))
  await openRoster.press("Enter")
  await panel.getByText("运行详情暂不可用", { exact: true }).waitFor()
  await list.getByRole("button", { name: target, exact: true }).waitFor()

  await collapsePanel.click()
  await panel.waitFor({ state: "hidden" })
  await page.evaluate(() => (window as HistoricalPhaseFixture).setWorkflowHistoryResponse("historical-phase"))
  await openRoster.press("Enter")
  await panel.getByText("25 个阶段", { exact: false }).waitFor()
  await page.waitForFunction(({ scroller, savedTop }) => scroller.scrollTop === savedTop,
    { scroller: await list.elementHandle(), savedTop })

  await panel.getByRole("button", { name: "返回", exact: true }).click()
  await panel.waitFor({ state: "hidden" })
}

async function assertPhaseFocusOnStatusChange(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { renderWorkflowPhaseFixture: (running: number) => void }).renderWorkflowPhaseFixture(12)
  })
  const more = page.getByRole("main").getByRole("list", { name: "交付阶段的子代理", exact: true })
    .getByRole("button", { name: /^还有 95 个子代理 · / })
  const panel = page.getByRole("complementary", { name: "工作流运行详情", exact: true })
  const list = panel.getByRole("region", { name: "工作流阶段", exact: true })
  const agent = panel.getByRole("button", { name: /^交付阶段代理 9\b/ })
  const focusAgent = async (): Promise<void> => {
    await list.getByRole("heading", { name: /^[67] 个运行中$/ }).waitFor()
    await list.evaluate((node) => { node.scrollTop += 4 * 38 })
    await agent.focus()
  }
  const completeAgent = (agentIndex: number) => page.evaluate((index) => {
    (window as unknown as { completeWorkflowPhaseFixtureAgent: (id: number) => void }).completeWorkflowPhaseFixtureAgent(index)
  }, agentIndex)
  await more.press("Enter")
  await focusAgent()
  const original = await agent.elementHandle()
  assert(original)
  await completeAgent(6)
  await panel.getByRole("heading", { name: "6 个运行中", exact: true }).waitFor()
  await panel.locator('button[data-workflow-agent-index="9"]:focus').waitFor()
  assert.equal(await original.evaluate((node) => node.isConnected), false)
  await page.keyboard.press("Escape")
  await panel.waitFor({ state: "hidden" })
  await page.locator("button:focus").filter({ hasText: "还有 95 个" }).waitFor()

  await more.press("Enter")
  await focusAgent()
  const composer = page.getByRole("textbox", { name: "主会话输入" })
  await composer.focus()
  await completeAgent(7)
  await panel.getByRole("heading", { name: "5 个运行中", exact: true }).waitFor()
  assert(await composer.evaluate((node) => node === document.activeElement))
  await panel.getByRole("button", { name: "返回", exact: true }).click()

  await more.press("Enter")
  await panel.waitFor()
  const title = page.locator("[data-workflow-card-run-id]").getByRole("button", { name: /已完成的 worktree 工作流/ })
  await title.click()
  await more.waitFor({ state: "detached" })
  await panel.getByRole("button", { name: "返回", exact: true }).press("Escape")
  await panel.waitFor({ state: "hidden" })
  await title.and(page.locator(":focus")).waitFor()
  await title.press("Enter")
}

async function assertAgentReturnsToWorkflow(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { renderWorkflowPhaseFixture: (running: number) => void }).renderWorkflowPhaseFixture(12)
  })
  const card = page.getByRole("main")
  const panel = page.getByRole("complementary", { name: "工作流运行详情", exact: true })
  const list = panel.getByRole("region", { name: "工作流阶段", exact: true })
  await card.getByRole("list", { name: "交付阶段的子代理", exact: true })
    .getByRole("button", { name: /^还有 95 个子代理 · / }).press("Enter")

  const archive = list.getByTitle("归档阶段", { exact: true }).and(list.getByRole("button"))
  const scrollToEnd = () => list.evaluate(async (node) => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    node.scrollTop = node.scrollHeight
  })
  await list.getByRole("heading", { name: "7 个运行中", exact: true }).waitFor()
  await scrollToEnd()
  await archive.press("Enter")
  await archive.and(page.locator('[aria-expanded="true"]')).waitFor()
  await scrollToEnd()
  const moreArchive = list.locator('[data-workflow-phase="归档阶段"]')
    .getByRole("button", { name: /^还有 95 个子代理 · / })
  await moreArchive.press("Enter")
  await moreArchive.and(page.locator('[aria-expanded="true"]')).waitFor()
  const label = "归档阶段代理 100"
  // The measured height grows after the virtual list mounts the newly expanded rows.
  await page.waitForFunction(({ scroller, label }) => {
    scroller.scrollTop = scroller.scrollHeight
    return scroller.textContent?.includes(label)
  }, { scroller: await list.elementHandle(), label })
  const agent = list.getByRole("button", { name: /^归档阶段代理 100\D/ })
  await agent.waitFor()
  await agent.focus()
  await agent.evaluate(button => button.closest("[data-item-index]")?.scrollIntoView({ block: "end" }))
  const top = await list.evaluate((node) => node.scrollTop)
  assert(top > 0)
  await page.keyboard.press("Enter")
  await panel.waitFor({ state: "hidden" })

  const agentHeading = page.getByRole("heading", { name: label, exact: true })
  await agentHeading.waitFor()
  const agentBack = page.getByRole("button", { name: "返回工作流", exact: true })
  await agentBack.and(page.locator(":focus")).waitFor()
  await page.getByRole("button", { name: "导出", exact: true }).waitFor()
  await page.getByRole("banner").getByText("已完成", { exact: true }).waitFor()
  assert.deepEqual(await page.evaluate(() => (
    window as unknown as { getWorkflowAgentReads: () => unknown }
  ).getWorkflowAgentReads()), [{ threadId: "history-thread", runId: "wf_browserhistory", agentIndex: 200 }])
  await card.getByRole("button", { name: "查看实例详情", exact: true }).press("Enter")
  await list.getByTitle("交付阶段", { exact: true }).and(list.getByRole("button")).waitFor()
  await scrollToEnd()
  await archive.and(page.locator('[aria-expanded="false"]')).waitFor()
  await page.getByRole("tab", { name: `${label} #200`, exact: true }).click()
  await agentHeading.waitFor()
  await agentBack.click()
  await agentHeading.waitFor({ state: "hidden" })
  await agent.and(page.locator(":focus")).waitFor()
  assert.equal(await list.evaluate((node) => node.scrollTop), top)

  await agent.press("Enter")
  await agentBack.and(page.locator(":focus")).waitFor()
  await page.keyboard.press("Escape")
  await agent.and(page.locator(":focus")).waitFor()
  await page.keyboard.press("Escape")
  await panel.waitFor({ state: "hidden" })

  const directAgent = card.getByRole("button", { name: /^交付阶段代理 1\D/ })
  await directAgent.press("Enter")
  await page.getByRole("heading", { name: "交付阶段代理 1", exact: true }).waitFor()
  await page.waitForFunction(() => {
    const active = (window as unknown as { getActiveWorkflowAgentStreams: () => number[] }).getActiveWorkflowAgentStreams()
    return active.length === 1 && active[0] === 1
  })
  await page.getByRole("button", { name: "返回", exact: true }).and(page.locator(":focus")).waitFor()
  await page.keyboard.press("Escape")
  await page.getByRole("heading", { name: "交付阶段代理 1", exact: true }).waitFor({ state: "hidden" })
  await page.waitForFunction(() => (
    window as unknown as { getActiveWorkflowAgentStreams: () => number[] }
  ).getActiveWorkflowAgentStreams().length === 0)
  assert.equal(await panel.count(), 0)
  await directAgent.and(page.locator(":focus")).waitFor()
}

async function assertWorkflowSidePaneOutcomes(page: Page): Promise<void> {
  const render = (outcome: "completed" | "structured" | "missing" | "error") => page.evaluate((next) => {
    (window as unknown as { renderWorkflowPhaseFixture: (running: number, total: number, outcome: string) => void })
      .renderWorkflowPhaseFixture(0, 100, next)
  }, outcome)
  const panel = page.getByRole("complementary", { name: "工作流运行详情", exact: true })
  const card = page.getByRole("main").getByRole("region", { name: "已完成的 worktree 工作流", exact: true })
  const openDetails = async () => {
    await card.waitFor()
    await card.getByRole("button", { name: "查看实例详情", exact: true }).press("Enter")
  }
  const resultHint = panel.getByText("本实例已完成。可在会话中查看后台结果消息，也可打开运行历史。", { exact: true })
  await page.evaluate(() => {
    (window as unknown as { renderWorkflowPhaseFixture: (running: number, total: number) => void })
      .renderWorkflowPhaseFixture(0, 2)
  })
  await openDetails()
  const phaseHeader = (name: string) => panel.getByTitle(name, { exact: true }).and(panel.getByRole("button"))
  await phaseHeader("交付阶段").and(panel.locator('[aria-expanded="true"]')).waitFor()
  await panel.getByRole("button", { name: /^交付阶段代理 1，/ }).press("Enter")
  await page.getByRole("button", { name: "返回工作流", exact: true }).click()
  await phaseHeader("交付阶段").and(panel.locator('[aria-expanded="true"]')).waitFor()
  await page.evaluate(() => {
    const fixture = window as unknown as { workflowPhaseRun: import("../src/renderer/src/lib/workflow-run-view").WorkflowRunView }
    fixture.workflowPhaseRun = { ...fixture.workflowPhaseRun, currentPhase: "自检阶段" }
    window.dispatchEvent(new Event("workflow-phase-fixture-run"))
  })
  await phaseHeader("自检阶段").and(panel.locator('[aria-expanded="true"]')).waitFor()
  assert.equal(await phaseHeader("交付阶段").getAttribute("aria-expanded"), "true", "Advancing the workflow must preserve the open phase")
  await phaseHeader("自检阶段").click()
  await page.evaluate(() => {
    const fixture = window as unknown as { workflowPhaseRun: import("../src/renderer/src/lib/workflow-run-view").WorkflowRunView }
    fixture.workflowPhaseRun = { ...fixture.workflowPhaseRun, status: "completed" }
    window.dispatchEvent(new Event("workflow-phase-fixture-run"))
  })
  await resultHint.waitFor()
  assert.equal(await phaseHeader("交付阶段").getAttribute("aria-expanded"), "true")
  assert.equal(await phaseHeader("自检阶段").getAttribute("aria-expanded"), "false")
  await page.evaluate(() => {
    const fixture = window as unknown as { workflowPhaseRun: import("../src/renderer/src/lib/workflow-run-view").WorkflowRunView }
    const previous = fixture.workflowPhaseRun
    fixture.workflowPhaseRun = { ...previous, startedAtMs: previous.startedAtMs + 10_000, resumed: true, status: "running", currentPhase: "准备阶段" }
    window.dispatchEvent(new Event("workflow-phase-fixture-run"))
  })
  await phaseHeader("准备阶段").and(panel.locator('[aria-expanded="true"]')).waitFor()
  assert.equal(await phaseHeader("自检阶段").getAttribute("aria-expanded"), "false")
  assert.equal(await phaseHeader("交付阶段").getAttribute("aria-expanded"), "false")
  await panel.getByRole("button", { name: "返回", exact: true }).click()

  await page.evaluate(() => {
    (window as unknown as { renderWorkflowPhaseFixture: (running: number, total: number) => void })
      .renderWorkflowPhaseFixture(0, 2)
  })
  await openDetails()
  await panel.getByRole("button", { name: /^交付阶段代理 1，/ }).press("Enter")
  await page.evaluate(() => {
    (window as unknown as { resumeWorkflowPhaseFixtureWithNewAgent: (label: string) => void })
      .resumeWorkflowPhaseFixtureWithNewAgent("续跑后的另一名代理")
  })
  await page.getByRole("button", { name: "返回工作流", exact: true }).click()
  const resumedAgent = panel.getByRole("button", { name: /^续跑后的另一名代理，/ })
  await resumedAgent.waitFor()
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))))
  assert.equal(await panel.locator('[data-workflow-agent-index="1"]:focus').count(), 0, "Returning from a previous attempt must not focus a different agent with the same index")
  await resumedAgent.press("Enter")
  await page.getByRole("button", { name: "返回工作流", exact: true }).click()
  await resumedAgent.and(panel.locator(":focus")).waitFor()
  await page.evaluate(() => {
    (window as unknown as { resumeWorkflowPhaseFixtureWithNewAgent: (label: string) => void })
      .resumeWorkflowPhaseFixtureWithNewAgent("第三次运行的代理")
  })
  const thirdAgent = panel.getByRole("button", { name: /^第三次运行的代理，/ })
  await thirdAgent.waitFor()
  assert.equal(await thirdAgent.and(panel.locator(":focus")).count(), 0, "A resume must release focus from the previous attempt’s agent")
  await panel.getByRole("button", { name: "返回", exact: true }).click()

  await render("completed")
  await openDetails()
  await panel.getByRole("heading", { name: "已完成的 worktree 工作流", exact: true }).waitFor()
  assert.equal(await panel.getByRole("button", { name: "展开阶段 交付阶段", exact: true }).getAttribute("aria-expanded"), "false")
  await resultHint.waitFor()
  await panel.getByText("200 个子代理 · 6 个阶段 · 输出 42 tokens · 耗时 1s · 1 个 Worktree 交付物", { exact: true }).waitFor()
  assert.equal(await panel.getByText("已保存的工作流结果", { exact: true }).count(), 0)
  await panel.getByRole("button", { name: "返回", exact: true }).click()

  for (const total of [6, 7]) {
    await page.evaluate(count => {
      (window as unknown as { renderWorkflowPhaseFixture: (running: number, total: number, outcome: string) => void })
        .renderWorkflowPhaseFixture(0, count, "completed")
    }, total)
    await openDetails()
    const stage = panel.getByRole("button", { name: "展开阶段 交付阶段", exact: true })
    await stage.waitFor()
    assert.equal(await stage.locator("[data-workflow-roster-meter]").count(), total === 7 ? 1 : 0)
    if (total === 6) {
      assert.equal(await stage.getByText("+3", { exact: true }).count(), 1)
      assert.equal(await stage.locator("span[title]").count(), 3)
    }
    await panel.getByRole("button", { name: "返回", exact: true }).click()
  }

  await render("structured")
  await openDetails()
  await resultHint.waitFor()
  assert.equal(await panel.locator("pre").count(), 0)
  await panel.getByRole("button", { name: "返回", exact: true }).click()

  await render("error")
  await page.evaluate(() => {
    const fixture = window as unknown as { workflowPhaseRun: import("../src/renderer/src/lib/workflow-run-view").WorkflowRunView }
    fixture.workflowPhaseRun = { ...fixture.workflowPhaseRun, worktreeReadError: "Worktree 交付物读取失败" }
    window.dispatchEvent(new Event("workflow-phase-fixture-run"))
  })
  await card.getByText("工作流执行失败：交付阶段发生错误", { exact: true }).waitFor()
  await card.getByRole("alert").filter({ hasText: "Worktree 交付物读取失败" }).waitFor()
  const copyId = card.locator(":scope > div").first().getByRole("button", { name: "复制 runId", exact: true })
  await copyId.waitFor()
  await page.evaluate(() => {
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard")
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        async writeText(text: string) {
          document.body.dataset.copiedRunId = text
          if (original) Object.defineProperty(navigator, "clipboard", original)
          else Reflect.deleteProperty(navigator, "clipboard")
        }
      }
    })
  })
  await copyId.click()
  assert.equal(await page.locator("body").getAttribute("data-copied-run-id"), "wf_browserhistory")
  assert.equal(await panel.isVisible(), false)
  await openDetails()
  await panel.getByText("工作流执行失败：交付阶段发生错误", { exact: true }).waitFor()
  assert.equal(await resultHint.count(), 0)
  await panel.getByRole("button", { name: "展开阶段 交付阶段", exact: true }).click()
  const failedAgent = panel.getByRole("button", { name: "交付阶段代理 1，1 个任务，失败", exact: true })
  await failedAgent.getByText("失败：结构化结果未通过校验", { exact: true }).waitFor()
  await failedAgent.press("Enter")
  await page.getByText("失败原因：结构化结果未通过校验", { exact: true }).waitFor()
  await page.getByRole("button", { name: "返回工作流", exact: true }).click()
  await panel.getByRole("button", { name: "返回", exact: true }).click()

  await render("missing")
  await page.locator("[data-workflow-card-run-id]").getByRole("button", { name: /已完成的 worktree 工作流/ })
    .and(page.getByTitle("查看实例详情", { exact: true })).press("Enter")
  await panel.getByText("运行详情暂不可用", { exact: true }).waitFor()
  assert.equal(await panel.getByText("结果", { exact: true }).count(), 0)
  await panel.getByRole("button", { name: "完整实例详情", exact: true }).waitFor()
  await panel.getByRole("button", { name: "返回", exact: true }).click()

  await page.evaluate(() => {
    (window as unknown as { renderWorkflowHistoryFixture: (mode: string, panel: boolean, compact: boolean) => void })
      .renderWorkflowHistoryFixture("large-result", false, true)
  })
  const history = page.getByRole("dialog", { name: "工作流运行历史" })
  await history.getByRole("button", { name: /已完成的 worktree 工作流/ }).click()
  const fullResult = history.locator("pre").filter({ hasText: "结构化工作流结果" })
  await fullResult.waitFor()
  assert.match(await fullResult.innerText(), /预览上限之外/)
  const suspendHistory = (hidden: boolean) => page.evaluate(hidden => {
    (window as unknown as { renderWorkflowHistoryFixture: (mode: string, panel: boolean, compact: boolean, suspended: boolean) => void })
      .renderWorkflowHistoryFixture("large-result", false, false, hidden)
  }, hidden)
  await suspendHistory(true)
  await history.waitFor({ state: "hidden" })
  await suspendHistory(false)
  await fullResult.waitFor()
}

async function assertSuspendedWorkflowHistoryRequests(page: Page): Promise<void> {
  type HistoryFixture = Window & {
    renderSuspendedWorkflowHistoryFixture: (suspended: boolean) => void
    workflowHistoryRequestCursors: () => Array<string | null>
    settleWorkflowHistoryRequest: (index: number, workflowName?: string) => void
  }
  const suspend = (suspended: boolean) => page.evaluate(value => {
    (window as unknown as HistoryFixture).renderSuspendedWorkflowHistoryFixture(value)
  }, suspended)
  const expectRequests = (cursors: Array<string | null>) => page.waitForFunction(value => {
    const requests = (window as unknown as HistoryFixture).workflowHistoryRequestCursors()
    return JSON.stringify(requests) === JSON.stringify(value)
  }, cursors)
  const settle = (index: number, workflowName?: string) => page.evaluate(async ({ index, workflowName }) => {
    (window as unknown as HistoryFixture).settleWorkflowHistoryRequest(index, workflowName)
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  }, { index, workflowName })
  const history = page.getByRole("dialog", { name: "工作流运行历史", exact: true })

  await suspend(false)
  const details = page.getByRole("dialog", { name: "工作流实例详情", exact: true })
  const back = details.getByRole("button", { name: "返回列表", exact: true })
  await back.waitFor()
  await suspend(true)
  await details.waitFor({ state: "hidden" })
  await suspend(false)
  await back.waitFor()
  await expectRequests([])
  await back.click()
  await expectRequests([null])
  await suspend(true)
  await history.waitFor({ state: "hidden" })
  await settle(0)
  assert.equal(await page.getByText("加载工作流历史失败", { exact: true }).count(), 0)

  await suspend(false)
  await expectRequests([null, null])
  await settle(1, "第一页")
  await history.getByRole("button", { name: /^第一页/ }).waitFor()
  await history.getByRole("button", { name: "加载更多", exact: true }).click()
  await expectRequests([null, null, "next"])
  await suspend(true)
  await history.waitFor({ state: "hidden" })
  await suspend(false)
  await expectRequests([null, null, "next", "next"])
  await settle(3, "第二页")
  await history.getByRole("button", { name: /^第二页/ }).waitFor()
  await settle(2, "过期的第二页")
  assert.equal(await history.getByRole("button", { name: /^过期的第二页/ }).count(), 0)

  await suspend(true)
  await history.waitFor({ state: "hidden" })
  await suspend(false)
  await history.getByRole("button", { name: /^第二页/ }).waitFor()
  await expectRequests([null, null, "next", "next"])
  await history.getByRole("button", { name: "上一页", exact: true }).click()
  await expectRequests([null, null, "next", "next", null])
  await settle(4, "第一页")
  await history.getByRole("button", { name: /^第一页/ }).waitFor()
}

async function assertWorkflowOverviewReads(page: Page): Promise<void> {
  type OverviewFixture = Window & {
    renderWorkflowPhaseFixture: () => void
    getWorkflowRunReads: () => number
    finishWorkflowPhaseFixtureWithDeferredRead: () => void
    deferNextWorkflowRunRead: () => void
    finishDeferredWorkflowRunRead: () => void
    setWorkflowHistoryResponse: (mode: "healthy" | "error" | "phases") => void
    workflowPhaseRun?: unknown
    showWorkflowAgentPlainReply: () => void
  }
  const readCount = () => page.evaluate(() => (window as OverviewFixture).getWorkflowRunReads())
  const card = page.getByRole("main")
  const openOverview = card.getByRole("button", { name: "查看实例详情", exact: true })
  const panel = page.getByRole("complementary", { name: "工作流运行详情", exact: true })
  const overviewTab = page.getByRole("tab", { name: "已完成的 worktree 工作流", exact: true })
  const newTab = page.getByRole("button", { name: "新增标签", exact: true })
  const result = panel.getByText("本实例已完成。可在会话中查看后台结果消息，也可打开运行历史。", { exact: true })

  await page.evaluate(() => (window as OverviewFixture).renderWorkflowPhaseFixture())
  await openOverview.press("Enter")
  await panel.waitFor()
  assert.equal(await readCount(), 0)
  assert.doesNotMatch(await panel.locator("[data-workflow-run-summary]").innerText(), /Worktree 交付物/)

  await page.evaluate(() => (window as OverviewFixture).finishWorkflowPhaseFixtureWithDeferredRead())
  await page.waitForFunction(() => (window as OverviewFixture).getWorkflowRunReads() === 1)
  await newTab.click()
  await panel.waitFor({ state: "hidden" })
  await overviewTab.click()
  await panel.waitFor()
  await page.evaluate(() => (window as OverviewFixture).finishDeferredWorkflowRunRead())
  await result.waitFor()
  assert.equal(await readCount(), 1)

  await newTab.click()
  await panel.waitFor({ state: "hidden" })
  await overviewTab.click()
  await result.waitFor()
  assert.equal(await readCount(), 1)

  await panel.getByRole("button", { name: "返回", exact: true }).click()
  await panel.waitFor({ state: "hidden" })
  await page.evaluate(() => (window as OverviewFixture).setWorkflowHistoryResponse("error"))
  await openOverview.press("Enter")
  await panel.getByText("运行详情暂不可用", { exact: true }).waitFor()
  assert.equal(await readCount(), 2)

  await newTab.click()
  await panel.waitFor({ state: "hidden" })
  await page.evaluate(() => {
    const fixture = window as OverviewFixture
    fixture.workflowPhaseRun = undefined
    window.dispatchEvent(new Event("workflow-phase-fixture-run"))
    fixture.setWorkflowHistoryResponse("phases")
    fixture.deferNextWorkflowRunRead()
  })
  await overviewTab.click()
  await page.waitForFunction(() => (window as OverviewFixture).getWorkflowRunReads() === 3)
  await panel.getByText("正在加载阶段…", { exact: true }).waitFor()
  assert.equal(await panel.getByTitle("交付阶段", { exact: true }).count(), 0)
  const fullDetails = panel.getByRole("button", { name: "完整实例详情", exact: true })
  await fullDetails.focus()
  await page.evaluate(() => (window as OverviewFixture).finishDeferredWorkflowRunRead())
  await result.waitFor()
  assert(await fullDetails.evaluate(button => button === button.ownerDocument.activeElement))
  assert.equal(await readCount(), 3)
  const archivedSummary = await panel.locator("[data-workflow-run-summary]").innerText()
  assert.match(archivedSummary, /3 个阶段/)
  assert.match(archivedSummary, /1 个 Worktree 交付物/)
  assert.equal(await panel.getByTitle("交付阶段", { exact: true }).count(), 0)
  await panel.getByRole("button", { name: "展开阶段 第一阶段", exact: true }).click()
  await panel.getByRole("button", { name: "子代理 1，1 个任务，已完成", exact: true }).click()
  await page.getByRole("heading", { name: "子代理 1", exact: true }).waitFor()
  await page.evaluate(() => (window as OverviewFixture).showWorkflowAgentPlainReply())
  await page.getByText("已工作 2 秒", { exact: true }).waitFor()
  assert.equal(await readCount(), 3)
  await page.getByRole("button", { name: "返回工作流", exact: true }).click()
  // The same run id can finish a second time while its overview tab is in the background.
  await newTab.click()
  await page.evaluate(() => {
    const fixture = window as OverviewFixture
    fixture.workflowPhaseRun = { runId: "wf_browserhistory", resumed: true, startedAtMs: Date.parse("2026-10-21T00:00:00.000Z"), status: "completed", agents: [], phases: [], worktrees: [] }
    fixture.setWorkflowHistoryResponse("phases")
    window.dispatchEvent(new Event("workflow-phase-fixture-run"))
  })
  await page.evaluate(() => {
    const fixture = window as OverviewFixture
    fixture.workflowPhaseRun = undefined
    window.dispatchEvent(new Event("workflow-phase-fixture-run"))
  })
  await overviewTab.click()
  await panel.getByText("运行详情暂不可用", { exact: true }).waitFor()
  assert.equal(await readCount(), 4)
  assert.equal(await panel.getByRole("region", { name: "工作流阶段" }).count(), 0)
  await newTab.click()
  await page.evaluate(() => (window as OverviewFixture).setWorkflowHistoryResponse("healthy"))
  await overviewTab.click()
  await result.waitFor()
  assert.equal(await readCount(), 5)
  assert.equal(await panel.getByTitle("第一阶段", { exact: true }).and(panel.getByRole("button")).count(), 0)
  await panel.getByRole("button", { name: "返回", exact: true }).click()
}

async function assertWorkflowAgentTabsAcrossResume(page: Page): Promise<void> {
  type ResumeFixture = Window & {
    renderWorkflowPhaseFixture: (running: number, total: number, status: "completed") => void
    prepareWorkflowAgentSidecar: (reply: string) => void
    resumeWorkflowPhaseFixtureWithNewAgent: (label: string) => void
    showWorkflowAgentFileTools: () => void
    workflowPhaseRun?: unknown
  }
  const originalLabel = "交付阶段代理 1"
  const resumedLabel = "续跑实现代理"
  const originalReply = "第一轮子代理会话内容"
  const resumedReply = "续跑后子代理会话内容"
  const card = page.getByRole("main")
  const tabs = page.getByRole("tablist", { name: "工作流标签页" })
  const originalTab = tabs.getByRole("tab", { name: `${originalLabel} #1`, exact: true })
  const exportButton = page.getByRole("button", { name: "导出", exact: true })
  const originalHeading = page.getByRole("heading", { name: originalLabel, exact: true })
  const newerTranscript = page.getByText(resumedReply, { exact: true })
  const originalFile = page.getByRole("region", { name: "note.md", exact: true })
  const assertOriginalAttempt = async () => {
    await originalHeading.waitFor()
    await page.getByText(/上一轮运行的子代理/).waitFor()
    assert.equal(await newerTranscript.count(), 0)
    assert.equal(await exportButton.count(), 0)
  }

  await page.evaluate((reply) => {
    const fixture = window as ResumeFixture
    fixture.renderWorkflowPhaseFixture(0, 2, "completed")
    fixture.prepareWorkflowAgentSidecar(reply)
  }, originalReply)
  await card.getByRole("button", { name: /^交付阶段代理 1\D/ }).press("Enter")
  await originalHeading.waitFor()
  await page.getByText(originalReply, { exact: true }).waitFor()
  await exportButton.waitFor()
  await page.evaluate(() => (window as ResumeFixture).showWorkflowAgentFileTools())
  await page.getByRole("button", { name: "打开 note.md", exact: true }).press("Enter")
  await originalFile.getByRole("heading", { name: "Workflow note", exact: true }).waitFor()

  await page.evaluate(({ label, reply }) => {
    const fixture = window as ResumeFixture
    fixture.resumeWorkflowPhaseFixtureWithNewAgent(label)
    fixture.prepareWorkflowAgentSidecar(reply)
  }, { label: resumedLabel, reply: resumedReply })
  await card.getByRole("button", { name: /^续跑实现代理\D/ }).waitFor()
  // Leave the original transcript suspended throughout the resume and the removal of the current projection.
  const resumedRun = await page.evaluate(() => {
    const fixture = window as ResumeFixture
    const run = fixture.workflowPhaseRun
    fixture.workflowPhaseRun = undefined
    window.dispatchEvent(new Event("workflow-phase-fixture-run"))
    return run
  })
  await card.getByRole("button", { name: /^续跑实现代理\D/ }).waitFor({ state: "hidden" })
  await originalFile.getByRole("button", { name: "文件操作 docs/note.md", exact: true }).click()
  await page.getByRole("menuitem", { name: "返回子代理工具流", exact: true }).click()
  await originalTab.and(page.locator('[aria-selected="true"]')).waitFor()
  await assertOriginalAttempt()

  await page.evaluate((run) => {
    const fixture = window as ResumeFixture
    fixture.workflowPhaseRun = run
    window.dispatchEvent(new Event("workflow-phase-fixture-run"))
  }, resumedRun)
  await page.getByRole("button", { name: "新增标签", exact: true }).click()
  await tabs.getByRole("tab", { name: "新标签页", exact: true }).and(page.locator('[aria-selected="true"]')).waitFor()
  // The backend resolves #1 to its new sidecar after a same-id resume. A remembered tab must not relabel that sidecar.
  await originalTab.click()
  await assertOriginalAttempt()

  await card.getByRole("button", { name: "查看实例详情", exact: true }).press("Enter")
  const roster = page.getByRole("region", { name: "工作流阶段", exact: true })
  await roster.getByRole("button", { name: "展开阶段 交付阶段", exact: true }).press("Enter")
  await roster.getByRole("button", { name: `${resumedLabel}，1 个任务，已完成`, exact: true }).press("Enter")
  await tabs.getByRole("tab", { name: `${resumedLabel} #1`, exact: true }).and(page.locator('[aria-selected="true"]')).waitFor()
  await page.getByRole("heading", { name: resumedLabel, exact: true }).waitFor()
  await newerTranscript.waitFor()
  await exportButton.waitFor()

  // After the latest run leaves ThreadState, the sidecar lookup still knows which attempt owns #1.
  await page.evaluate(() => {
    const fixture = window as ResumeFixture
    fixture.workflowPhaseRun = undefined
    window.dispatchEvent(new Event("workflow-phase-fixture-run"))
  })
  await originalTab.click()
  await assertOriginalAttempt()
}

async function assertClassicAgentMigratesWithAttemptIdentity(page: Page): Promise<void> {
  type ClassicAgentFixture = Window & {
    renderWorkflowPhaseFixture: (running: number, total: number, status: "completed") => void
    prepareWorkflowAgentSidecar: (reply: string) => void
    resumeWorkflowPhaseFixtureWithNewAgent: (label: string) => void
    workflowPhaseRun?: unknown
  }
  const originalReply = "经典视图打开的第一轮内容"
  const resumedReply = "同编号子代理的第二轮内容"
  await page.evaluate((reply) => {
    const fixture = window as ClassicAgentFixture
    fixture.renderWorkflowPhaseFixture(0, 2, "completed")
    fixture.prepareWorkflowAgentSidecar(reply)
  }, originalReply)

  const card = page.getByRole("main")
  const toggleDisplay = card.getByRole("button", { name: "切换展示", exact: true })
  const tabs = page.getByRole("tablist", { name: "工作流标签页" })
  const originalTab = tabs.getByRole("tab", { name: "交付阶段代理 1 #1", exact: true })
  const originalTranscript = page.getByText(originalReply, { exact: true })
  const exportButton = page.getByRole("button", { name: "导出", exact: true })
  await toggleDisplay.click()
  await card.getByRole("button", { name: "查看该子代理的实时工具流", exact: true }).first().click()
  await originalTranscript.waitFor()
  await exportButton.waitFor()
  await toggleDisplay.click()
  await originalTab.and(tabs.locator('[aria-selected="true"]')).waitFor()
  await originalTranscript.waitFor()

  await page.getByRole("button", { name: "新增标签", exact: true }).click()
  await tabs.getByRole("tab", { name: "新标签页", exact: true }).and(tabs.locator('[aria-selected="true"]')).waitFor()
  await page.evaluate((reply) => {
    const fixture = window as ClassicAgentFixture
    fixture.resumeWorkflowPhaseFixtureWithNewAgent("续跑实现代理")
    fixture.prepareWorkflowAgentSidecar(reply)
    fixture.workflowPhaseRun = undefined
    window.dispatchEvent(new Event("workflow-phase-fixture-run"))
  }, resumedReply)

  await originalTab.click()
  await page.getByRole("heading", { name: "交付阶段代理 1", exact: true }).waitFor()
  await page.getByText(/上一轮运行的子代理/).waitFor()
  assert.equal(await page.getByText(resumedReply, { exact: true }).count(), 0)
  assert.equal(await exportButton.count(), 0)
  await toggleDisplay.click()
  await page.getByText("子代理工具流", { exact: false }).waitFor()
  await page.getByText(/上一轮运行的子代理/).waitFor()
  assert.equal(await page.getByText(resumedReply, { exact: true }).count(), 0)
  assert.equal(await exportButton.count(), 0)
}

async function assertCardAgentReturnAcrossResume(page: Page): Promise<void> {
  const card = page.getByRole("main")
  const original = card.getByRole("button", { name: /^交付阶段代理 1\D/ })
  const resumed = card.getByRole("button", { name: /^续跑实现代理\D/ })
  const back = page.getByRole("button", { name: "返回", exact: true })
  const collapse = page.getByRole("button", { name: "收起侧边面板", exact: true })
  for (const action of ["Escape", "收起侧边面板"] as const) {
    await page.evaluate(() => {
      const fixture = window as unknown as { renderWorkflowPhaseFixture: (running: number, total: number, status: "completed") => void }
      fixture.renderWorkflowPhaseFixture(0, 2, "completed")
    })
    await original.press("Enter")
    await back.waitFor()
    await page.evaluate(() => {
      const fixture = window as unknown as { resumeWorkflowPhaseFixtureWithNewAgent: (label: string) => void }
      fixture.resumeWorkflowPhaseFixtureWithNewAgent("续跑实现代理")
    })
    await resumed.waitFor()
    await page.getByText(/上一轮运行的子代理/).waitFor()
    if (action === "Escape") await back.press("Escape")
    else await collapse.press("Enter")
    await back.waitFor({ state: "hidden" })
    // Closing the tab strip restores focus on the next animation frame.
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    assert.equal(await resumed.and(page.locator(":focus")).count(), 0,
      `${action} must not focus the same-index agent from a later attempt`)
  }
}

async function assertWorkflowInspectorTabs(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { renderWorkflowPhaseFixture: (running: number) => void }).renderWorkflowPhaseFixture(12)
  })
  const card = page.getByRole("main")
  const tabs = page.getByRole("tablist", { name: "工作流标签页" })
  const tab = (label: string) => tabs.getByRole("tab", { name: label, exact: true })
  const chooseAgent = (index: number) => card.getByRole("button", { name: new RegExp(`^交付阶段代理 ${index}\\D`) }).press("Enter")
  const fullView = page.getByRole("button", { name: "全视图", exact: true })
  const waitForSplitView = () => fullView.and(page.locator('[aria-pressed="false"]')).waitFor()
  const waitForStreams = (expected: number[]) => page.waitForFunction((ids) => {
    const active = (window as unknown as { getActiveWorkflowAgentStreams: () => number[] }).getActiveWorkflowAgentStreams()
    return active.length === ids.length && active.every((agent, index) => agent === ids[index])
  }, expected)

  await card.getByRole("button", { name: "查看实例详情", exact: true }).press("Enter")
  const phase = tab("已完成的 worktree 工作流")
  await phase.waitFor()
  await fullView.click()
  await phase.click({ button: "right" })
  const menu = page.getByRole("menu")
  await menu.waitFor()
  await page.keyboard.press("Escape")
  await menu.waitFor({ state: "hidden" })
  assert.equal(await fullView.getAttribute("aria-pressed"), "true")

  await page.getByRole("button", { name: "标签页总览", exact: true }).click()
  const searchTabs = page.getByRole("combobox", { name: "搜索标签页", exact: true })
  await searchTabs.press("Escape")
  await searchTabs.waitFor({ state: "hidden" })
  assert.equal(await fullView.getAttribute("aria-pressed"), "true")

  const phaseList = page.getByRole("region", { name: "工作流阶段", exact: true })
  await phaseList.press("Escape")
  await waitForSplitView()
  assert.equal(await phase.getAttribute("aria-selected"), "true")
  assert.equal(await phaseList.isVisible(), true)
  await chooseAgent(1)
  await waitForStreams([1])
  await fullView.click()
  await page.getByRole("button", { name: "导出", exact: true }).press("Escape")
  await waitForSplitView()
  assert.equal(await tab("交付阶段代理 1 #1").getAttribute("aria-selected"), "true")
  await waitForStreams([1])
  await chooseAgent(2)
  await waitForStreams([2])
  await chooseAgent(1)
  await waitForStreams([1])
  assert.deepEqual(await tabs.getByRole("tab").allTextContents(), [
    "已完成的 worktree 工作流", "交付阶段代理 1 #1", "交付阶段代理 2 #2"
  ])
  const runTab = await tab("已完成的 worktree 工作流").boundingBox()
  const secondAgentTab = await tab("交付阶段代理 2 #2").boundingBox()
  assert(runTab && secondAgentTab && secondAgentTab.x > runTab.x)
  await page.mouse.move(runTab.x + runTab.width / 2, runTab.y + runTab.height / 2)
  await page.mouse.down()
  await page.mouse.move(secondAgentTab.x + secondAgentTab.width / 2, secondAgentTab.y + secondAgentTab.height / 2, { steps: 8 })
  await page.mouse.up()
  assert.deepEqual(await tabs.getByRole("tab").allTextContents(), [
    "交付阶段代理 1 #1", "交付阶段代理 2 #2", "已完成的 worktree 工作流"
  ])
  await tab("交付阶段代理 1 #1").and(tabs.locator('[aria-selected="true"]')).waitFor()
  await waitForStreams([1])

  const openTabTitles = await tabs.getByRole("tab").allTextContents()
  await phase.click()
  await phaseList.press("Escape")
  await tabs.waitFor({ state: "hidden" })
  await waitForStreams([])
  await card.getByRole("button", { name: "查看实例详情", exact: true }).and(page.locator(":focus")).waitFor()
  await chooseAgent(1)
  await waitForStreams([1])
  assert.deepEqual(await tabs.getByRole("tab").allTextContents(), openTabTitles,
    "returning to the conversation from a workflow overview preserves the other open tabs")

  await page.getByRole("button", { name: "返回", exact: true }).click()
  await tabs.waitFor({ state: "hidden" })
  await waitForStreams([])
  await card.getByRole("button", { name: /^交付阶段代理 1\D/ }).and(page.locator(":focus")).waitFor()
  await chooseAgent(1)
  await waitForStreams([1])
  assert.deepEqual(await tabs.getByRole("tab").allTextContents(), openTabTitles,
    "returning to the conversation from an agent stream preserves the other open tabs")

  await page.getByRole("button", { name: "新增标签", exact: true }).click()
  await tab("新标签页").and(tabs.locator('[aria-selected="true"]')).waitFor()
  await waitForStreams([])
  await fullView.click()
  await page.getByRole("combobox", { name: "输入文件路径或网址", exact: true }).press("Escape")
  await waitForSplitView()
  assert.equal(await tab("新标签页").getAttribute("aria-selected"), "true")
  await tab("交付阶段代理 1 #1").click()
  await waitForStreams([1])
  await tab("交付阶段代理 1 #1").click({ button: "right" })
  await page.getByRole("menuitem", { name: "关闭标签页", exact: true }).click()
  await tab("交付阶段代理 2 #2").and(tabs.locator('[aria-selected="true"]')).waitFor()
  await waitForStreams([2])

  await page.getByRole("button", { name: "标签页总览", exact: true }).click()
  const recentlyClosed = page.getByRole("rowgroup", { name: "最近关闭的标签页", exact: true })
  await recentlyClosed.getByRole("button", { name: "交付阶段代理 1 #1", exact: true }).click()
  await tab("交付阶段代理 1 #1").and(tabs.locator('[aria-selected="true"]')).waitFor()
  await waitForStreams([1])

  await tab("交付阶段代理 2 #2").click({ button: "right" })
  await page.getByRole("menuitem", { name: "关闭其他标签页", exact: true }).click()
  await tab("交付阶段代理 2 #2").and(tabs.locator('[aria-selected="true"]')).waitFor()
  assert.deepEqual(await tabs.getByRole("tab").allTextContents(), ["交付阶段代理 2 #2"])
  await waitForStreams([2])
  await page.getByRole("button", { name: "新增标签", exact: true }).click()
  await tab("新标签页").click({ button: "right" })
  await page.getByRole("menuitem", { name: "关闭所有标签页", exact: true }).click()
  await tabs.waitFor({ state: "hidden" })
  await waitForStreams([])
  await chooseAgent(1)
  assert.deepEqual(await tabs.getByRole("tab").allTextContents(), ["交付阶段代理 1 #1"])
  await page.getByRole("button", { name: "标签页总览", exact: true }).click()
  assert.equal(await recentlyClosed.getByRole("button", { name: "新标签页", exact: true }).count(), 0)
  await recentlyClosed.getByRole("button", { name: "交付阶段代理 2 #2", exact: true }).click()
  await waitForStreams([2])
  await tab("交付阶段代理 1 #1").hover()
  await tabs.getByRole("button", { name: "关闭 交付阶段代理 1 #1", exact: true }).click()
  assert.deepEqual(await tabs.getByRole("tab").allTextContents(), ["交付阶段代理 2 #2"])
  await tabs.getByRole("button", { name: "关闭 交付阶段代理 2 #2", exact: true }).press("Enter")
  await tabs.waitFor({ state: "hidden" })
  await waitForStreams([])
  await card.getByRole("button", { name: /^交付阶段代理 2\D/ }).and(page.locator(":focus")).waitFor()
  await chooseAgent(1)
  await page.getByRole("button", { name: "标签页总览", exact: true }).click()
  await recentlyClosed.getByRole("button", { name: "交付阶段代理 2 #2", exact: true }).click()
  await waitForStreams([2])

  await chooseAgent(1)
  await waitForStreams([1])
  const switchThread = card.getByRole("button", { name: "切换会话", exact: true })
  await switchThread.click()
  await tabs.waitFor({ state: "hidden" })
  await waitForStreams([])
  await switchThread.click()
  await chooseAgent(2)
  await waitForStreams([2])
  assert.deepEqual(await tabs.getByRole("tab").allTextContents(), ["交付阶段代理 2 #2"])
  await chooseAgent(1)
  await tabs.getByRole("button", { name: "关闭 交付阶段代理 1 #1", exact: true }).click()
  const openRun = card.getByRole("button", { name: "查看实例详情", exact: true })
  await openRun.press("Enter")
  const roster = page.getByRole("region", { name: "工作流阶段", exact: true })
  const more = roster.locator('[data-workflow-phase="交付阶段"]').getByRole("button", { name: /^还有 95 个子代理 · / })
  await more.press("Enter")
  const position = await roster.evaluate((node) => {
    node.scrollTop = 360
    return node.scrollTop
  })
  assert(position > 0)
  await page.getByRole("button", { name: "收起侧边面板", exact: true }).click()
  await tabs.waitFor({ state: "hidden" })
  await waitForStreams([])
  await openRun.press("Enter")
  await tab("已完成的 worktree 工作流").and(tabs.locator('[aria-selected="true"]')).waitFor()
  assert.deepEqual(await tabs.getByRole("tab").allTextContents(), ["交付阶段代理 2 #2", "已完成的 worktree 工作流"])
  await page.waitForFunction((top) => document.querySelector('[role="region"][aria-label="工作流阶段"]')?.scrollTop === top, position)
  assert.equal(await more.getAttribute("aria-expanded"), "true")
  await page.getByRole("button", { name: "标签页总览", exact: true }).click()
  await recentlyClosed.getByRole("button", { name: "交付阶段代理 1 #1", exact: true }).click()
  await waitForStreams([1])
  await page.getByRole("button", { name: "收起侧边面板", exact: true }).click()
  await tabs.waitFor({ state: "hidden" })
  await waitForStreams([])
  await switchThread.click()
  await switchThread.click()

  await page.evaluate(() => {
    (window as unknown as { renderWorkflowPhaseFixture: (running: number, visible: number) => void }).renderWorkflowPhaseFixture(12, 12)
  })
  const toggleCompact = card.getByRole("button", { name: "切换展示", exact: true })
  await toggleCompact.click()
  await card.getByRole("button", { name: "查看该子代理的实时工具流", exact: true }).first().click()
  await page.getByText("子代理工具流", { exact: false }).waitFor()
  await waitForStreams([1])
  await toggleCompact.click()
  await tab("交付阶段代理 1 #1").and(tabs.locator('[aria-selected="true"]')).waitFor()
  await waitForStreams([1])
  await page.getByRole("button", { name: "新增标签", exact: true }).click()
  await tab("新标签页").and(tabs.locator('[aria-selected="true"]')).waitFor()
  await waitForStreams([])
  await toggleCompact.click()
  await tabs.waitFor({ state: "hidden" })
  await page.getByText("子代理工具流", { exact: false }).waitFor()
  await waitForStreams([1])
  await page.getByRole("button", { name: "返回", exact: true }).click()
  await waitForStreams([])
}

async function assertWorkflowInspectorFileReading(page: Page): Promise<void> {
  type FileReadingFixture = Window & {
    renderWorkflowPhaseFixture: (running: number, visible: number) => void
    changeWorkflowPhaseWorkspace: (path: string) => void
    showWorkflowAgentFileTools: () => void
    getActiveWorkflowAgentStreams: () => number[]
    getWorkflowPreviewReads: () => WorkspaceFilePreviewSource[]
  }
  const style = await page.addStyleTag({ content: `
    [data-workflow-inspector-tabs] + div { height: 320px; }
    [aria-label="当前文件"] [data-radix-scroll-area-viewport] { height: 180px !important; }
  ` })
  const card = page.getByRole("main")
  const tabs = page.getByRole("tablist", { name: "工作流标签页" })
  const tab = (name: string) => tabs.getByRole("tab", { name, exact: true })
  const selected = (name: string) => tab(name).and(tabs.locator('[aria-selected="true"]')).waitFor()
  const close = async (name: string) => {
    await tab(name).hover()
    await tabs.getByRole("button", { name: `关闭 ${name}`, exact: true }).click()
  }
  const phase = "已完成的 worktree 工作流"
  const firstAgent = "交付阶段代理 1 #1"
  const secondAgent = "交付阶段代理 2 #2"
  const firstTranscript = page.getByRole("heading", { name: "交付阶段代理 1", exact: true })
  const secondTranscript = page.getByRole("heading", { name: "交付阶段代理 2", exact: true })
  const showFileTools = () => page.evaluate(() => (window as FileReadingFixture).showWorkflowAgentFileTools())
  const openFile = (name: string) => page.getByRole("button", { name: `打开 ${name}`, exact: true }).click()
  const changeWorkspace = (path: string) => page.evaluate((next) => (window as FileReadingFixture).changeWorkflowPhaseWorkspace(next), path)
  const waitForStreams = (expected: number[]) => page.waitForFunction((ids) => {
    const active = (window as FileReadingFixture).getActiveWorkflowAgentStreams()
    return active.length === ids.length && active.every((agent, index) => agent === ids[index])
  }, expected)
  const note = page.getByRole("region", { name: "note.md", exact: true })
  const guide = page.getByRole("region", { name: "guide.md", exact: true })
  const noteViewer = note.getByRole("region", { name: "当前文件", exact: true })
  const markdownMode = noteViewer.getByRole("combobox", { name: "Markdown 显示方式", exact: true })
  const noteSource = noteViewer.locator("[data-source-line-number='1']")
  const noteViewport = noteViewer.locator("[data-radix-scroll-area-viewport]")
  const expectNoteSourcePosition = async (top: number) => {
    await noteSource.waitFor()
    assert.equal(await markdownMode.inputValue(), "source")
    assert.equal(await noteViewport.evaluate((node) => node.scrollTop), top)
  }
  const overview = page.getByRole("button", { name: "标签页总览", exact: true })
  const recentlyClosed = page.getByRole("rowgroup", { name: "最近关闭的标签页", exact: true })
  const recentNote = recentlyClosed.getByRole("button", { name: "note.md", exact: true })
  const recentAgent = recentlyClosed.getByRole("button", { name: firstAgent, exact: true })
  const recentFiles = recentlyClosed.getByRole("button", { name: /^(note|guide)\.md$/ })

  await page.evaluate(() => (window as FileReadingFixture).renderWorkflowPhaseFixture(2, 2))
  const openPhase = card.getByRole("button", { name: "查看实例详情", exact: true })
  await openPhase.press("Enter")
  await selected(phase)
  await page.getByRole("button", { name: "收起侧边面板", exact: true }).press("Enter")
  await tabs.waitFor({ state: "detached" })
  await openPhase.and(page.locator(":focus")).waitFor()
  await openPhase.press("Enter")
  await selected(phase)
  await card.getByRole("button", { name: /^交付阶段代理 1\D/ }).press("Enter")
  await selected(firstAgent)
  await card.getByRole("button", { name: /^交付阶段代理 2\D/ }).press("Enter")
  await selected(secondAgent)
  await waitForStreams([2])
  await tab(firstAgent).click()
  await firstTranscript.waitFor()
  await waitForStreams([1])
  await page.evaluate(() => (window as unknown as { showWorkflowAgentPlainReply(): void }).showWorkflowAgentPlainReply())
  const transcript = page.locator("[data-workflow-agent-stream-message-id]")
  await transcript.getByText("历史标记已核对", { exact: true }).waitFor()
  await transcript.getByText("核对历史标记", { exact: true }).waitFor()
  assert.equal(await transcript.locator("time").count(), 0)
  await showFileTools()
  await openFile("outside.md")
  await openFile("traversal.md")
  await selected(firstAgent)
  assert.deepEqual(await page.evaluate(() => (window as FileReadingFixture).getWorkflowPreviewReads()), [])
  await openFile("note.md")
  await selected("note.md")
  await waitForStreams([])
  await noteViewer.getByText("workflow-fixture › docs", { exact: true }).waitFor()
  await noteViewer.getByRole("heading", { name: "Workflow note", exact: true }).waitFor()
  await markdownMode.selectOption("source")
  await noteSource.waitFor()
  await noteViewer.getByText("# Workflow note", { exact: true }).waitFor()
  await noteViewer.locator("[data-source-line-number='2']").waitFor()
  const readingTop = await noteViewport.evaluate(async (node) => {
    node.scrollTop = 125
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    return node.scrollTop
  })
  assert(readingTop > 0)

  await tab(firstAgent).click()
  await selected(firstAgent)
  await firstTranscript.waitFor()
  await note.waitFor({ state: "hidden" })
  await waitForStreams([1])
  assert.equal(await page.locator('[aria-label="子代理与文件"]').count(), 0)
  await showFileTools()
  await openFile("guide.md")
  await selected("guide.md")
  await guide.getByRole("heading", { name: "Workflow guide", exact: true }).waitFor()
  await waitForStreams([])
  assert.equal(await page.getByRole("tablist").count(), 1)
  assert.equal(await tabs.getByRole("tab").count(), 5)
  for (const name of [phase, firstAgent, secondAgent, "note.md", "guide.md"]) await tab(name).waitFor()

  await tab(secondAgent).click()
  await secondTranscript.waitFor()
  await guide.waitFor({ state: "hidden" })
  await waitForStreams([2])
  await tab(phase).click()
  await page.getByRole("region", { name: "工作流阶段", exact: true }).waitFor()
  await waitForStreams([])
  await tab("note.md").click()
  await expectNoteSourcePosition(readingTop)
  await waitForStreams([])

  await close("note.md")
  await selected("guide.md")
  await waitForStreams([])
  await overview.click()
  await page.getByRole("combobox", { name: "搜索标签页", exact: true }).fill("/workflow-fixture")
  await recentNote.click()
  await selected("note.md")
  await expectNoteSourcePosition(readingTop)
  await waitForStreams([])

  await close(firstAgent)
  await tab(firstAgent).waitFor({ state: "detached" })
  await selected("note.md")
  await expectNoteSourcePosition(readingTop)
  await close("note.md")
  await selected("guide.md")
  await guide.waitFor()
  await waitForStreams([])
  await overview.click()
  await recentNote.waitFor()
  await overview.click()

  await changeWorkspace("/other-workspace")
  await tab("guide.md").waitFor({ state: "detached" })
  await guide.waitFor({ state: "hidden" })
  await selected(secondAgent)
  await waitForStreams([2])
  assert.deepEqual(await tabs.getByRole("tab").allTextContents(), [phase, secondAgent])
  await overview.click()
  await recentAgent.waitFor()
  assert.equal(await recentFiles.count(), 0)
  await overview.click()

  await changeWorkspace("/workflow-fixture")
  await overview.click()
  await recentAgent.waitFor()
  assert.equal(await recentFiles.count(), 0)
  await recentAgent.click()
  await selected(firstAgent)
  await firstTranscript.waitFor()
  await waitForStreams([1])
  assert.equal(await tab("guide.md").count(), 0)
  await showFileTools()
  await openFile("note.md")
  await noteViewer.getByRole("heading", { name: "Workflow note", exact: true }).waitFor()
  assert.equal(await markdownMode.inputValue(), "preview")
  assert.equal(await noteViewer.locator(".right-panel-scroll").evaluate(node => node.scrollTop), 0)
  await waitForStreams([])

  const previousTabs = await tabs.getByRole("tab").allTextContents()
  const previousLabel = await tab("note.md").textContent()
  const navigationTarget = page.getByRole("navigation", { name: "工作区文件", exact: true })
  const search = navigationTarget.getByRole("searchbox", { name: "搜索工作区文件", exact: true })
  const selectTreeFile = async (name: string) => {
    const toggle = page.getByRole("button", { name: "展开文件导航", exact: true })
    if (await toggle.isVisible()) await toggle.click()
    await search.fill(name)
    await navigationTarget.getByRole("button", { name: `docs/${name}`, exact: true }).click()
    await selected(name)
  }
  await selectTreeFile("source.ts")
  const source = page.getByRole("region", { name: "source.ts", exact: true })
  await source.getByText("const fromFileTree = true", { exact: true }).waitFor()
  await source.locator("[data-source-line-number='1']").waitFor()
  // Switching to the agent and back preserves this file tab's search and explicit collapse.
  const showNavigation = page.getByRole("button", { name: "展开文件导航", exact: true })
  if (await showNavigation.isVisible()) await showNavigation.click()
  assert.equal(await search.inputValue(), "source.ts")
  await page.getByRole("button", { name: "收起文件导航", exact: true }).click()
  await tab(firstAgent).click()
  await selected(firstAgent)
  await tab("source.ts").click()
  await showNavigation.click()
  assert.equal(await search.inputValue(), "source.ts")
  const replacementLabel = await tab("source.ts").textContent()
  assert.deepEqual(await tabs.getByRole("tab").allTextContents(), previousTabs.map(label => label === previousLabel ? replacementLabel : label))
  assert.equal(await page.getByRole("tablist").count(), 1)
  await overview.click()
  await page.getByRole("combobox", { name: "搜索标签页", exact: true }).waitFor()
  assert.equal(await recentNote.count(), 0)
  await overview.click()
  await selectTreeFile("unsafe.html")
  const html = page.getByRole("region", { name: "unsafe.html", exact: true })
  await html.getByText("<script>window.workflowFileScriptExecuted = true</script>", { exact: true }).waitFor()
  assert.equal(await html.locator("iframe").count(), 0)
  assert.equal(await page.evaluate(() => "workflowFileScriptExecuted" in window), false)
  const readCount = await page.evaluate(() => (window as FileReadingFixture).getWorkflowPreviewReads().length)
  await html.getByRole("button", { name: "文件操作 docs/unsafe.html", exact: true }).click()
  await page.getByRole("menuitem", { name: "刷新预览", exact: true }).click()
  await page.waitForFunction(count => (window as FileReadingFixture).getWorkflowPreviewReads().length > count, readCount)
  const reads = await page.evaluate(() => (window as FileReadingFixture).getWorkflowPreviewReads())
  for (const name of ["note.md", "guide.md", "source.ts", "unsafe.html"]) {
    assert(reads.some((source) => source.filePath === `/workflow-fixture/docs/${name}`))
  }
  assert(reads.every((source) => source.threadId === "history-thread" && source.workspacePathKind === "absolute" &&
    source.filePath.startsWith("/workflow-fixture/docs/") && !source.externalGrant))
  await tab(firstAgent).click()
  await showFileTools()
  await openFile("note.md")
  await selected("note.md")
  if (await showNavigation.isVisible()) await showNavigation.click()
  await search.fill("note")
  await page.getByRole("button", { name: "收起文件导航", exact: true }).click()
  await close("note.md")
  await tab("unsafe.html").click()
  await selectTreeFile("note.md")
  await showNavigation.click()
  assert.equal(await search.inputValue(), "note")
  await page.getByRole("button", { name: "收起侧边面板", exact: true }).click()
  await tabs.waitFor({ state: "hidden" })
  await style.evaluate(node => node.remove())
}

async function assertWorkflowInspectorFileReturnsToTranscript(page: Page): Promise<void> {
  await page.evaluate(() => {
    const fixture = window as unknown as {
      renderWorkflowPhaseFixture: (running: number, visible: number) => void
      preparePagedWorkflowAgentFileTools: () => void
    }
    fixture.renderWorkflowPhaseFixture(0, 1)
    fixture.preparePagedWorkflowAgentFileTools()
  })
  const style = await page.addStyleTag({ content: `
    [data-workflow-inspector-tabs] + div { height: 280px; overflow: hidden; position: relative; }
    [data-workflow-inspector-tabs] + div > [inert] { visibility: hidden; }
    [data-workflow-inspector-tabs] + div > div:has(> [aria-label="older-note.md"]) { position: absolute; inset: 0; }
    [data-radix-scroll-area-viewport]:has([data-workflow-agent-stream-message-id]) { height: 240px !important; }
    [data-workflow-agent-stream-message-id] { min-height: 24px; }
  ` })
  const card = page.getByRole("main")
  const tabs = page.getByRole("tablist", { name: "工作流标签页" })
  const agentTab = tabs.getByRole("tab", { name: "交付阶段代理 1 #1", exact: true })
  const fileTrigger = page.getByRole("button", { name: "打开 older-note.md", exact: true })
  const previousPage = page.getByRole("button", { name: "前一页", exact: true })
  const currentPage = page.getByText(/^当前显示 \d+–\d+ \/ \d+$/)
  const viewport = page.locator("[data-radix-scroll-area-viewport]").filter({
    has: page.locator("[data-workflow-agent-stream-message-id]")
  })
  const preview = page.getByRole("region", { name: "older-note.md", exact: true })

  await card.getByRole("button", { name: /^交付阶段代理 1\D/ }).press("Enter")
  await page.getByRole("button", { name: "新增标签", exact: true }).click()
  await page.getByRole("combobox", { name: "输入文件路径或网址", exact: true }).fill("older-note.md")
  await page.getByRole("option", { name: /older-note\.md/ }).click()
  await preview.getByRole("heading", { name: "Older note", exact: true }).waitFor()
  await agentTab.click()
  await previousPage.waitFor()
  assert.equal(await fileTrigger.count(), 0)
  await previousPage.click()
  // The lazy worked header participates in native scroll anchoring above the file row.
  await viewport.locator(".compact-worked").first().waitFor()
  await fileTrigger.focus()
  await viewport.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const pageLabel = await currentPage.innerText()
  const scrollTop = await viewport.evaluate((node) => node.scrollTop)
  assert(scrollTop > 0)
  await page.keyboard.press("Enter")
  await preview.waitFor()
  assert.equal(await tabs.getByRole("tab", { name: "older-note.md", exact: true }).count(), 1)
  await preview.getByRole("heading", { name: "Older note", exact: true }).waitFor()
  await viewport.waitFor({ state: "hidden" })
  assert.equal(await preview.evaluate((node) => node.closest("[data-radix-scroll-area-viewport]") === null), true)
  await preview.getByRole("region", { name: "当前文件", exact: true }).press("Escape")

  await preview.waitFor({ state: "hidden" })
  await fileTrigger.and(page.locator(":focus")).waitFor()
  assert.equal(await currentPage.innerText(), pageLabel)
  const returnedScrollTop = await viewport.evaluate((node) => node.scrollTop)
  assert(Math.abs(returnedScrollTop - scrollTop) <= 1, `Expected scroll position ${scrollTop}, got ${returnedScrollTop}`)

  await fileTrigger.press("Enter")
  await preview.getByRole("button", { name: "文件操作 older-note.md", exact: true }).press("Enter")
  await page.getByRole("menuitem", { name: "返回子代理工具流", exact: true }).press("Enter")
  await preview.waitFor({ state: "hidden" })
  await fileTrigger.and(page.locator(":focus")).waitFor()

  await fileTrigger.press("Enter")
  await tabs.getByRole("tab", { name: "older-note.md", exact: true }).press("Escape")
  await agentTab.and(tabs.locator('[aria-selected="true"]:focus')).waitFor()
  await preview.waitFor({ state: "hidden" })
  await page.getByRole("button", { name: "收起侧边面板", exact: true }).click()
  await style.evaluate((node) => node.remove())
}

async function assertWorkflowInspectorResources(page: Page, root: string): Promise<void> {
  const style = await addWorkflowSplitStyles(page, root)
  type ResourceFixtureBridge = {
    startPagedWorkflowLookup: (exceedBudget?: boolean) => void
    getLookupPageReads: () => number
    getLookupScanActivity?: () => { opens: number; evictedReads: number }
    releaseLookupPage?: () => void
    renderWorkflowResourceFixture: () => void
    requestWorkflowResourceBrowser: (threadId: string, url: string) => void
    requestWorkflowResourceGit: (threadId: string) => void
    markWorkflowGitChangeNotice: () => void
    reportWorkflowFilesChanged: (...threadIds: string[]) => Record<string, boolean | undefined>
    requestWorkflowNativeBrowser: (threadId: string, width?: { panelWidth?: number; restoreDefaultPanelWidth?: boolean }) => void
    requestWorkflowNativeBrowserClose: (threadId?: string) => void
    getWorkflowBrowserThread: () => string | undefined
    setWorkflowRightModule: (rightModule: "browser" | "work") => void
    getWorkflowRightModule: () => string
    openWorkflowCoveringPreview: () => void
    workflowBrowserDiagnostics: () => { visible: boolean; navigations: string[]; attachedViewports: string[]; detachCount: number }
  }
  await page.evaluate(() => (window as unknown as ResourceFixtureBridge).renderWorkflowResourceFixture())
  await page.getByRole("button", { name: "查看实例详情", exact: true }).press("Enter")
  const fixture = page.locator("[data-workflow-resource-fixture]")
  const tabs = fixture.getByRole("tablist", { name: "工作流标签页" })
  const browserTab = tabs.getByRole("tab", { name: "浏览器", exact: true })
  const gitTab = tabs.getByRole("tab", { name: "审查", exact: true })
  const diagnostics = () => page.evaluate(() => (window as unknown as ResourceFixtureBridge).workflowBrowserDiagnostics())
  const waitBrowserVisible = (visible: boolean) => page.waitForFunction((expected) =>
    (window as unknown as ResourceFixtureBridge).workflowBrowserDiagnostics().visible === expected, visible)

  await fixture.getByRole("button", { name: "新增标签", exact: true }).click()
  await fixture.getByRole("button", { name: /^浏览器\s*浏览网页/ }).click()
  await browserTab.and(tabs.locator('[aria-selected="true"]')).waitFor()
  await fixture.getByText("粘贴或输入 URL 以打开网页。", { exact: true }).waitFor()
  assert.equal(await fixture.getByText("开启进阶自动化能力", { exact: true }).count(), 0)
  assert.equal(await fixture.locator("[data-overlay-drawer-panel]").count(), 0)

  await fixture.getByRole("button", { name: "全屏预览", exact: true }).click()
  await fixture.locator("[data-workflow-inspector-fullview]").waitFor()
  // The fullscreen button can move under the pointer and show its hover popover.
  const exitBrowserFullscreen = async () => {
    await browserTab.hover()
    await browserTab.focus()
    await page.locator('[data-slot="popover-content"][data-state="open"]').waitFor({ state: "hidden" })
    await browserTab.press("Escape")
  }
  await exitBrowserFullscreen()
  await fixture.locator("[data-workflow-inspector-fullview]").waitFor({ state: "detached" })

  const firstUrl = "https://first.workflow.test/"
  const secondUrl = "https://second.workflow.test/"
  const requestBrowser = (threadId: string, url: string) => page.evaluate(({ threadId, url }) =>
    (window as unknown as ResourceFixtureBridge).requestWorkflowResourceBrowser(threadId, url), { threadId, url })
  await requestBrowser("other-thread", "https://other.workflow.test/")
  assert.deepEqual((await diagnostics()).navigations, [])
  await requestBrowser("history-thread", firstUrl)
  const address = fixture.getByRole("textbox", { name: "网址", exact: true })
  await address.and(fixture.locator(`input[value="${firstUrl}"]`)).waitFor()
  await waitBrowserVisible(true)
  assert.equal(await browserTab.count(), 1)
  assert.equal(await fixture.locator("[data-overlay-drawer-panel]").count(), 0)
  assert.equal(new Set((await diagnostics()).attachedViewports).size, 1)

  const attachedViewports = (await diagnostics()).attachedViewports.length
  await fixture.getByRole("button", { name: "标签页总览", exact: true }).click()
  const overview = page.getByRole("combobox", { name: "搜索标签页", exact: true })
  await overview.waitFor()
  await waitBrowserVisible(false)
  await overview.press("Escape")
  await overview.waitFor({ state: "hidden" })
  await waitBrowserVisible(true)

  await browserTab.click({ button: "right" })
  const browserTabMenu = page.getByRole("menu").filter({ hasText: "关闭其他标签页" })
  await browserTabMenu.waitFor()
  await waitBrowserVisible(false)
  await page.keyboard.press("Escape")
  await browserTabMenu.waitFor({ state: "hidden" })
  await waitBrowserVisible(true)
  assert.equal((await diagnostics()).attachedViewports.length, attachedViewports)
  assert.deepEqual((await diagnostics()).navigations, [firstUrl])

  await address.fill(secondUrl)
  await address.press("Enter")
  await fixture.getByRole("button", { name: "浏览器设置", exact: true }).click()
  const settings = page.getByRole("dialog", { name: "浏览器设置", exact: true })
  await settings.getByText("开启进阶自动化能力", { exact: true }).waitFor()
  assert.equal(await settings.getByRole("link", { name: "操作指引（图文结合）" }).getAttribute("href"), "https://example.test/browser-guide")
  assert.equal(await settings.getByRole("link", { name: "下载浏览器插件" }).getAttribute("href"), "https://example.test/browser-extension")
  await waitBrowserVisible(false)
  await settings.getByRole("button", { name: "Close", exact: true }).click()
  await settings.waitFor({ state: "hidden" })
  await waitBrowserVisible(true)

  await page.evaluate(() => (window as unknown as ResourceFixtureBridge).openWorkflowCoveringPreview())
  const drawer = fixture.getByRole("dialog", { name: "文件预览", exact: true })
  await drawer.getByText("覆盖浏览器的文档", { exact: true }).waitFor()
  await waitBrowserVisible(false)
  await drawer.getByRole("button", { name: "关闭面板", exact: true }).press("Enter")
  await drawer.waitFor({ state: "hidden" })
  await waitBrowserVisible(true)

  await fixture.getByRole("button", { name: "新增标签", exact: true }).click()
  await fixture.getByRole("button", { name: /^审查\s*查看 Git/ }).click()
  await gitTab.and(tabs.locator('[aria-selected="true"]')).waitFor()
  await fixture.getByText("当前任务未关联 Git 仓库。", { exact: false }).waitFor()
  await waitBrowserVisible(false)
  assert.equal(await fixture.locator("[data-overlay-drawer-panel]").count(), 0)

  await browserTab.click()
  await browserTab.and(tabs.locator('[aria-selected="true"]')).waitFor()
  await page.evaluate(() => (window as unknown as ResourceFixtureBridge).requestWorkflowResourceGit("other-thread"))
  assert.equal(await browserTab.getAttribute("aria-selected"), "true")
  await page.evaluate(() => (window as unknown as ResourceFixtureBridge).markWorkflowGitChangeNotice())
  const notice = page.locator("[data-chat-git-change-notice]")
  await notice.getByRole("button", { name: "打开", exact: true }).click()
  await notice.waitFor({ state: "hidden" })
  await gitTab.and(tabs.locator('[aria-selected="true"]')).waitFor()
  assert.equal(await gitTab.count(), 1)
  assert.equal(await fixture.locator("[data-overlay-drawer-panel]").count(), 0)
  const gitPending = await page.evaluate(() => (window as unknown as ResourceFixtureBridge)
    .reportWorkflowFilesChanged("history-thread", "other-thread"))
  assert.equal(gitPending["history-thread"], false)
  assert.equal(gitPending["other-thread"], true)
  await page.evaluate(() => (window as unknown as ResourceFixtureBridge).markWorkflowGitChangeNotice())
  await notice.waitFor({ state: "hidden" })

  await fixture.getByRole("button", { name: "新增标签", exact: true }).click()
  await fixture.getByRole("button", { name: /^辅助对话\s*在侧边面板/ }).click()
  await fixture.locator("[data-workflow-btw-pane]").waitFor()
  await notice.waitFor({ state: "visible" })
  await notice.getByRole("button", { name: "关闭文件变更提示", exact: true }).click()
  const pendingWithAuxiliaryVisible = await page.evaluate(() => (window as unknown as ResourceFixtureBridge)
    .reportWorkflowFilesChanged("history-thread"))
  assert.equal(pendingWithAuxiliaryVisible["history-thread"], true)
  await notice.waitFor({ state: "visible" })
  await fixture.getByRole("button", { name: "返回工作流", exact: true }).click()
  await gitTab.and(tabs.locator('[aria-selected="true"]')).waitFor()
  await notice.waitFor({ state: "hidden" })

  const requestNativeBrowser = (threadId: string, width?: { panelWidth?: number; restoreDefaultPanelWidth?: boolean }) =>
    page.evaluate(({ threadId, width }) =>
      (window as unknown as ResourceFixtureBridge).requestWorkflowNativeBrowser(threadId, width), { threadId, width })
  await requestNativeBrowser("other-thread")
  assert.equal(await gitTab.getAttribute("aria-selected"), "true")
  await requestNativeBrowser("history-thread")
  await browserTab.and(tabs.locator('[aria-selected="true"]')).waitFor()
  await address.and(fixture.locator(`input[value="${secondUrl}"]`)).waitFor()
  await waitBrowserVisible(true)
  assert.deepEqual((await diagnostics()).navigations, [firstUrl, secondUrl])
  assert.equal((await diagnostics()).detachCount, 0)

  const waitForPanelWidth = (width: number) => page.waitForFunction(expected =>
    Math.abs((document.querySelector("[data-workflow-resource-panel] > div")?.getBoundingClientRect().width ?? 0) - expected) < 1, width)
  const browserMenu = fixture.getByRole("button", { name: "浏览器菜单", exact: true })
  const downloadsEntry = page.getByRole("button", { name: "下载历史", exact: true })
  const openBrowserMenu = async () => {
    await browserMenu.click()
    const bounds = await downloadsEntry.boundingBox()
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
    assert(bounds && bounds.x >= 0 && bounds.y >= 0 &&
      bounds.x + bounds.width <= viewport.width && bounds.y + bounds.height <= viewport.height,
      `the download entry should be inside the window, got ${JSON.stringify(bounds)}`)
    await waitBrowserVisible(false)
  }

  await waitForPanelWidth(720)
  const viewportCount = (await diagnostics()).attachedViewports.length
  await requestNativeBrowser("history-thread", { panelWidth: 250 })
  await waitForPanelWidth(250)
  assert(await browserMenu.evaluate(menu => {
    const toolbar = menu.parentElement!
    const { left, right } = toolbar.getBoundingClientRect()
    return Array.from(toolbar.querySelectorAll(":scope > button, input")).every(element => {
      const bounds = element.getBoundingClientRect()
      return bounds.width > 0 && bounds.left >= left && bounds.right <= right
    })
  }), "navigation controls should fit inside the 250 px browser panel")
  // Exercise the actual menu, download and preload options at both panel widths.
  await page.evaluate(() => {
    window.api.browser.captureScreenshot = async (options) => ({
      success: true,
      dataUrl: options?.fullPage ? "data:image/png;base64,iVBORw0KGgo=" : undefined
    })
  })
  const captureFromMenu = async () => {
    await openBrowserMenu()
    const download = page.waitForEvent("download")
    await page.getByRole("button", { name: "截取整页", exact: true }).press("Enter")
    assert.match((await download).suggestedFilename(), /\.png$/)
    await downloadsEntry.waitFor({ state: "hidden" })
    await waitBrowserVisible(true)
  }
  await captureFromMenu()
  await openBrowserMenu()
  await downloadsEntry.press("Escape")
  await downloadsEntry.waitFor({ state: "hidden" })
  await waitBrowserVisible(true)

  await requestNativeBrowser("history-thread", { panelWidth: 480 })
  await waitForPanelWidth(480)
  await requestNativeBrowser("history-thread")
  await waitForPanelWidth(480)
  const browserConversation = fixture.locator(":scope > section").first()
  const readConversationWidth = () => browserConversation.evaluate(node => node.getBoundingClientRect().width)
  const conversationWidth = await readConversationWidth()
  assert.ok(conversationWidth > 0)
  await fixture.getByRole("button", { name: "全屏预览", exact: true }).click()
  await waitForPanelWidth(720)
  assert.equal(await readConversationWidth(), conversationWidth)
  await captureFromMenu()
  await openBrowserMenu()
  await downloadsEntry.click()
  const downloadHistory = page.getByRole("dialog", { name: "下载历史", exact: true })
  await downloadHistory.getByText("暂无下载记录", { exact: true }).waitFor()
  await waitBrowserVisible(false)
  await downloadHistory.getByRole("button", { name: "Close", exact: true }).click()
  await downloadHistory.waitFor({ state: "hidden" })
  await waitBrowserVisible(true)
  await requestNativeBrowser("history-thread", { restoreDefaultPanelWidth: true })
  await waitForPanelWidth(720)
  await exitBrowserFullscreen()
  await waitForPanelWidth(await page.evaluate(() => Math.min(648, window.innerWidth * 0.55)))
  assert.equal((await diagnostics()).attachedViewports.length, viewportCount)
  await gitTab.press("Enter")
  await waitForPanelWidth(720)
  await requestNativeBrowser("history-thread")
  await waitForPanelWidth(720)

  const browserOwnerAfterBackgroundClose = await page.evaluate(() => {
    const bridge = window as unknown as ResourceFixtureBridge
    bridge.setWorkflowRightModule("browser")
    bridge.requestWorkflowNativeBrowserClose("other-thread")
    return bridge.getWorkflowBrowserThread()
  })
  assert.equal(browserOwnerAfterBackgroundClose, "history-thread")
  await page.evaluate(() => (window as unknown as ResourceFixtureBridge).requestWorkflowNativeBrowserClose("history-thread"))
  await browserTab.waitFor({ state: "detached" })
  await waitBrowserVisible(false)
  assert.equal(await page.evaluate(() => (window as unknown as ResourceFixtureBridge).getWorkflowRightModule()), "browser")
  await gitTab.and(tabs.locator('[aria-selected="true"]')).waitFor()
  await fixture.getByText("当前任务未关联 Git 仓库。", { exact: false }).waitFor()
  await requestNativeBrowser("history-thread")
  await browserTab.and(tabs.locator('[aria-selected="true"]')).waitFor()
  await gitTab.press("Enter")
  await gitTab.and(tabs.locator('[aria-selected="true"]')).waitFor()
  await page.evaluate(() => (window as unknown as ResourceFixtureBridge).requestWorkflowNativeBrowserClose())
  await browserTab.waitFor({ state: "detached" })
  assert.equal(await gitTab.getAttribute("aria-selected"), "true")
  await page.evaluate(() => (window as unknown as ResourceFixtureBridge).requestWorkflowNativeBrowserClose("history-thread"))
  assert.equal(await page.evaluate(() => (window as unknown as ResourceFixtureBridge).getWorkflowRightModule()), "work")
  await fixture.getByRole("button", { name: "新增标签", exact: true }).click()
  const location = fixture.getByRole("combobox", { name: "输入文件路径或网址", exact: true })
  await page.evaluate(() => (window as unknown as ResourceFixtureBridge).startPagedWorkflowLookup())
  await location.fill("guide.md")
  await fixture.getByRole("option", { name: /old-guide\.md/ }).waitFor()
  assert.equal(await page.evaluate(() => (window as unknown as ResourceFixtureBridge).getLookupPageReads()), 1)
  await location.press("Enter")
  await page.waitForFunction(() => (window as unknown as ResourceFixtureBridge).getLookupPageReads() === 2)
  await location.and(fixture.locator('[aria-busy="false"]')).waitFor()
  await location.press("Enter")
  await fixture.getByRole("heading", { name: "Workflow guide", exact: true }).waitFor()
  await fixture.getByRole("button", { name: "新增标签", exact: true }).click()
  await location.fill("note")
  const options = fixture.getByRole("listbox", { name: "打开位置" })
  await options.getByRole("option", { name: /note\.md.*docs\/note\.md/, selected: true }).waitFor()
  await location.press("ArrowDown")
  await options.getByRole("option", { name: /older-note\.md/, selected: true }).waitFor()
  await location.press("Enter")
  await fixture.getByRole("heading", { name: "Older note", exact: true }).waitFor()
  const addTab = fixture.getByRole("button", { name: "新增标签", exact: true })
  await addTab.click()
  await location.fill("docs/gu")
  const guide = options.getByRole("option", { name: /guide\.md.*docs\/guide\.md/ })
  await guide.waitFor()
  assert.equal(await location.getAttribute("aria-activedescendant"), null)
  await location.press("ArrowDown")
  assert.equal(await guide.getAttribute("aria-selected"), "true")
  await guide.click()
  await fixture.getByRole("heading", { name: "Workflow guide", exact: true }).waitFor()
  await addTab.click()
  await location.fill("source.ts")
  const source = options.getByRole("option", { name: /source\.ts.*docs\/source\.ts/ })
  await source.waitFor()
  await location.press("Escape")
  await location.press("Enter")
  assert.equal(await location.inputValue(), "source.ts")
  assert.equal(await location.getAttribute("aria-expanded"), "false")
  await location.press("ArrowDown")
  await location.press("Enter")
  await fixture.getByRole("region", { name: "source.ts", exact: true }).getByText("const fromFileTree = true", { exact: false }).first().waitFor()
  await addTab.click()
  await page.evaluate(() => {
    const bridge = window as unknown as ResourceFixtureBridge
    bridge.startPagedWorkflowLookup()
    const { workspace } = window.api
    const { fileScanOpen, fileScanNext } = workspace
    let opens = 0
    let evictedReads = 0
    bridge.getLookupScanActivity = () => ({ opens, evictedReads })
    workspace.fileScanOpen = (...args) => {
      opens++
      return fileScanOpen(...args)
    }
    workspace.fileScanNext = async (...args) => {
      if (opens === 1 && args[2]) {
        evictedReads++
        return { success: false, files: [], done: true, error: "Workspace file scan is not available" }
      }
      return fileScanNext(...args)
    }
  })
  await location.fill("guide.md")
  await options.getByRole("option", { name: /old-guide\.md/ }).waitFor()
  await location.press("Enter")
  await page.waitForFunction(() => (window as unknown as ResourceFixtureBridge).getLookupScanActivity?.().evictedReads === 1)
  await location.and(fixture.locator('[aria-busy="false"]')).waitFor()
  assert.equal(await page.evaluate(() => (window as unknown as ResourceFixtureBridge).getLookupScanActivity?.().opens), 1)
  await location.press("Enter")
  await page.waitForFunction(() => (window as unknown as ResourceFixtureBridge).getLookupScanActivity?.().opens === 2)
  await location.and(fixture.locator('[aria-busy="false"]')).waitFor()
  await location.press("Enter")
  await fixture.getByRole("heading", { name: "Workflow guide", exact: true }).waitFor()
  assert.deepEqual(await page.evaluate(() => (window as unknown as ResourceFixtureBridge).getLookupScanActivity?.()), { opens: 2, evictedReads: 1 })
  await addTab.click()
  const startExtendedLookup = (hasPartialMatches: boolean) => page.evaluate((hasPartialMatches) => {
    const bridge = window as unknown as ResourceFixtureBridge
    bridge.startPagedWorkflowLookup(true)
    const { workspace } = window.api
    const fileScanNext = workspace.fileScanNext
    workspace.fileScanNext = async (...args) => {
      const result = await fileScanNext(...args)
      const reads = bridge.getLookupPageReads()
      if (reads === 1 && !hasPartialMatches) return { ...result, files: [] }
      if (reads === 2 && hasPartialMatches) {
        return { ...result, files: [{ path: "/docs/copy-guide.md", is_dir: false }] }
      }
      if (reads === 3) {
        const path = hasPartialMatches ? "/docs/guide.md" : "/older-note.md"
        return { ...result, files: [{ path, is_dir: false }], done: true, truncated: false, continuation: undefined }
      }
      return result
    }
  }, hasPartialMatches)
  await startExtendedLookup(true)
  await location.fill("guide.md")
  const partialGuide = options.getByRole("option", { name: /old-guide\.md/ })
  await partialGuide.waitFor()
  await location.press("Enter")
  await options.getByRole("option", { name: /copy-guide\.md/ }).waitFor()
  assert.equal(await page.evaluate(() => (window as unknown as ResourceFixtureBridge).getLookupPageReads()), 2)
  assert.equal(await location.getAttribute("aria-activedescendant"), null)
  await location.press("Enter")
  await fixture.getByRole("heading", { name: "Workflow guide", exact: true }).waitFor()
  assert.equal(await page.evaluate(() => (window as unknown as ResourceFixtureBridge).getLookupPageReads()), 3)
  await addTab.click()
  await startExtendedLookup(false)
  await location.fill("older-note.md")
  const continueLookup = fixture.getByRole("status").filter({ hasText: "尚未找到匹配文件，按 Enter 继续查找。" })
  await continueLookup.waitFor()
  assert.equal(await page.evaluate(() => (window as unknown as ResourceFixtureBridge).getLookupPageReads()), 1)
  await location.press("Enter")
  await page.waitForFunction(() => (window as unknown as ResourceFixtureBridge).getLookupPageReads() === 2)
  await continueLookup.waitFor()
  await location.press("Enter")
  await fixture.getByRole("heading", { name: "Older note", exact: true }).waitFor()
  assert.equal(await page.evaluate(() => (window as unknown as ResourceFixtureBridge).getLookupPageReads()), 3)
  await addTab.click()
  await location.fill("missing-unique-70824")
  await location.press("Enter")
  await fixture.getByRole("status").filter({ hasText: "没有匹配结果" }).waitFor()
  await location.press("Enter")
  assert.equal(await location.inputValue(), "missing-unique-70824")
  await location.fill("example.invalid")
  const domainOption = options.getByRole("option", { name: /打开网站.*https:\/\/example\.invalid\// })
  await domainOption.waitFor()
  assert.equal(await fixture.getByRole("status").filter({ hasText: "没有匹配结果" }).count(), 0)
  await location.press("Escape")
  await location.press("Enter")
  assert.equal(await location.inputValue(), "example.invalid")
  await location.press("ArrowDown")
  await domainOption.click()
  await browserTab.and(tabs.locator('[aria-selected="true"]')).waitFor()
  await address.and(fixture.locator('input[value="https://example.invalid/"]')).waitFor()
  await addTab.click()
  await page.evaluate(() => {
    const bridge = window as unknown as ResourceFixtureBridge
    bridge.startPagedWorkflowLookup()
    window.api.workspace.fileScanNext = async () => {
      await new Promise<void>(resolve => { bridge.releaseLookupPage = resolve })
      return { success: true, files: [], done: true }
    }
  })
  await location.fill("immediate.invalid")
  await page.waitForFunction(() => Boolean((window as unknown as ResourceFixtureBridge).releaseLookupPage))
  await location.press("Enter")
  await page.evaluate(() => {
    const bridge = window as unknown as ResourceFixtureBridge
    bridge.releaseLookupPage!()
    delete bridge.releaseLookupPage
  })
  await address.and(fixture.locator('input[value="https://immediate.invalid/"]')).waitFor()
  await addTab.click()
  await location.fill("config.d/local notes.md")
  await location.press("Enter")
  await tabs.getByRole("tab", { name: "local notes.md", exact: true, selected: true }).waitFor()
  await addTab.click()
  await page.evaluate(() => {
    const bridge = window as unknown as ResourceFixtureBridge
    bridge.startPagedWorkflowLookup()
    const workspace = window.api.workspace
    const readPage = workspace.fileScanNext
    workspace.fileScanNext = async (...args) => {
      if (args[2] === "empty") {
        await new Promise<void>(resolve => { bridge.releaseLookupPage = resolve })
      }
      return readPage(...args)
    }
  })
  await location.fill("guide.md")
  await partialGuide.waitFor()
  await location.press("Enter")
  await page.waitForFunction(() => Boolean((window as unknown as ResourceFixtureBridge).releaseLookupPage))
  await location.press("Escape")
  await page.evaluate(() => (window as unknown as ResourceFixtureBridge).releaseLookupPage!())
  await page.waitForFunction(() => (window as unknown as ResourceFixtureBridge).getLookupPageReads() === 2)
  await location.press("Enter")
  assert.equal(await location.getAttribute("aria-expanded"), "false")
  await location.press("ArrowDown")
  await partialGuide.waitFor()
  await location.press("Enter")
  await fixture.getByRole("heading", { name: "Workflow guide", exact: true }).waitFor()
  assert.equal(await page.evaluate(() => (window as unknown as ResourceFixtureBridge).getLookupPageReads()), 3)
  await addTab.click()
  await location.fill("localhost:5173/docs?view=preview")
  const website = fixture.getByRole("option", { name: /打开网站.*localhost:5173/ })
  await website.waitFor()
  await location.press("Escape")
  await website.waitFor({ state: "hidden" })
  await location.press("Enter")
  assert.equal(await location.inputValue(), "localhost:5173/docs?view=preview")
  await location.press("ArrowDown")
  await website.press("Escape")
  await website.waitFor({ state: "hidden" })
  assert.equal(await location.evaluate(input => input === document.activeElement), true)
  await location.press("ArrowDown")
  await website.focus()
  await website.click()
  await browserTab.and(tabs.locator('[aria-selected="true"]')).waitFor()
  await address.and(fixture.locator('input[value="http://localhost:5173/docs?view=preview"]')).waitFor()
  await fixture.getByRole("button", { name: "收起侧边面板", exact: true }).click()
  await tabs.waitFor({ state: "hidden" })
  await page.evaluate(() => (window as unknown as ResourceFixtureBridge).requestWorkflowNativeBrowserClose("other-thread"))
  const reopen = page.getByRole("button", { name: "查看实例详情", exact: true })
  await reopen.press("Enter")
  await browserTab.waitFor()
  await fixture.getByRole("button", { name: "收起侧边面板", exact: true }).click()
  await tabs.waitFor({ state: "hidden" })
  await page.evaluate(() => (window as unknown as ResourceFixtureBridge).requestWorkflowNativeBrowserClose("history-thread"))
  await tabs.waitFor({ state: "hidden" })
  await reopen.press("Enter")
  await tabs.waitFor()
  assert.equal(await browserTab.count(), 0, "a scoped close also removes the remembered browser tab")
  await gitTab.waitFor()
  await style.evaluate((node) => node.remove())
}

async function assertWorkflowInspectorAuxiliary(page: Page): Promise<void> {
  type AuxiliaryFixture = {
    renderWorkflowResourceFixture: () => void
    getAuxiliaryCreations: () => number
    pauseAuxiliaryCreation: () => void
    resumeAuxiliaryCreation: () => void
    openAuxiliaryFile: () => void
    prepareAuxiliaryFile: (name: string) => () => void
    requestWorkflowNativeBrowser: (threadId: string, width?: { panelWidth?: number; restoreDefaultPanelWidth?: boolean }) => void
    requestWorkflowNativeBrowserClose: (threadId?: string) => void
    getWorkflowBrowserThread: () => string | undefined
    workflowBrowserDiagnostics: () => { attachedWorkspace: string | null | undefined }
    workflowAuxiliaryWorkspace?: string
  }
  await page.evaluate(() => (window as unknown as AuxiliaryFixture).renderWorkflowResourceFixture())
  const openWorkflow = page.getByRole("button", { name: "查看实例详情", exact: true })
  await openWorkflow.press("Enter")
  const fixture = page.locator("[data-workflow-resource-fixture]")
  const tabs = fixture.getByRole("tablist", { name: "工作流标签页" })
  const tab = tabs.getByRole("tab").and(fixture.locator('[aria-selected="true"]'))
  const newTab = fixture.getByRole("button", { name: "新增标签", exact: true })
  const createAuxiliary = fixture.getByRole("button", { name: /^辅助对话\s*在侧边面板/ })
  const openAuxiliary = fixture.getByRole("button", { name: "打开辅助对话", exact: true })
  const returnToWorkflow = fixture.getByRole("button", { name: "返回工作流", exact: true })
  const draft = fixture.getByRole("textbox", { name: "辅助对话草稿", exact: true })

  await newTab.press("Enter")
  const location = fixture.getByRole("combobox", { name: "输入文件路径或网址", exact: true })
  await location.fill("docs/note.md")
  await location.press("Enter")
  const workflowFile = fixture.getByRole("heading", { name: "Workflow note", exact: true })
  await workflowFile.waitFor()
  await newTab.press("Enter")
  await createAuxiliary.press("Enter")
  await draft.waitFor()
  await tabs.waitFor({ state: "detached" })
  await draft.fill("保留在辅助对话里的草稿")
  await returnToWorkflow.press("Enter")
  await tab.and(tabs.getByRole("tab", { name: "note.md", exact: true })).waitFor()
  await workflowFile.waitFor()
  await openAuxiliary.press("Enter")
  assert.equal(await draft.inputValue(), "保留在辅助对话里的草稿")
  assert.equal(await page.evaluate(() => (window as unknown as AuxiliaryFixture).getAuxiliaryCreations()), 1)
  await page.evaluate(() => (window as unknown as AuxiliaryFixture).openAuxiliaryFile())
  const guide = fixture.getByRole("heading", { name: "Workflow guide", exact: true })
  const guideTab = fixture.getByRole("button", { name: "guide.md", exact: true })
  const chatTab = fixture.getByRole("button", { name: "辅助对话 1", exact: true })
  async function deliverPreviewAfter(file: string, click: () => Promise<void>) {
    const request = await page.evaluateHandle(name => (window as unknown as AuxiliaryFixture).prepareAuxiliaryFile(name), file)
    await click()
    await request.evaluate(async deliver => {
      deliver()
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    })
    await request.dispose()
  }
  await guide.waitFor()
  for (const selected of [guideTab, chatTab, chatTab]) {
    await deliverPreviewAfter("note.md", () => selected.click())
    assert.equal(await selected.getAttribute("aria-pressed"), "true", "a late side preview must preserve the user's tab selection")
    assert.equal(await fixture.getByRole("button", { name: "note.md", exact: true }).count(), 0)
  }
  assert.equal(await draft.inputValue(), "保留在辅助对话里的草稿")
  await page.evaluate(() => (window as unknown as AuxiliaryFixture).prepareAuxiliaryFile("guide.md")())
  await guide.waitFor()
  await deliverPreviewAfter("guide.md", () => fixture.getByRole("button", { name: "关闭 guide.md", exact: true }).click())
  assert.equal(await guideTab.count(), 0, "a late preview must not reopen the file the user just closed")
  assert.equal(await chatTab.getAttribute("aria-pressed"), "true")

  await page.evaluate(() => (window as unknown as AuxiliaryFixture).prepareAuxiliaryFile("note.md")())
  await workflowFile.waitFor()
  await page.evaluate(() => (window as unknown as AuxiliaryFixture).prepareAuxiliaryFile("guide.md")())
  await guide.waitFor()
  await deliverPreviewAfter("source.ts", () => fixture.getByRole("button", { name: "关闭 note.md", exact: true }).click())
  await fixture.getByRole("button", { name: "source.ts", exact: true, pressed: true }).waitFor()
  assert.equal(await fixture.getByRole("button", { name: "note.md", exact: true }).count(), 0)
  await chatTab.click()
  await returnToWorkflow.press("Enter")

  await page.evaluate(() => (window as unknown as AuxiliaryFixture).pauseAuxiliaryCreation())
  await newTab.press("Enter")
  await createAuxiliary.press("Enter")
  await page.waitForFunction(() => (window as unknown as AuxiliaryFixture).getAuxiliaryCreations() === 2)
  const switchThread = page.getByRole("button", { name: "切换会话", exact: true })
  await switchThread.press("Enter")
  await fixture.waitFor({ state: "detached" })
  await page.evaluate(() => (window as unknown as AuxiliaryFixture).resumeAuxiliaryCreation())
  await switchThread.press("Enter")
  await openWorkflow.press("Enter")
  await tabs.waitFor()
  await openAuxiliary.press("Enter")
  assert.equal(await draft.inputValue(), "保留在辅助对话里的草稿")
  await fixture.getByRole("button", { name: "辅助对话 2", exact: true }).waitFor()
  await returnToWorkflow.press("Enter")

  const requestNativeBrowser = (threadId: string, width?: { panelWidth?: number; restoreDefaultPanelWidth?: boolean }) =>
    page.evaluate(({ threadId, width }) =>
      (window as unknown as AuxiliaryFixture).requestWorkflowNativeBrowser(threadId, width), { threadId, width })
  const browserOwner = () => page.evaluate(() => (window as unknown as AuxiliaryFixture).getWorkflowBrowserThread())
  const browserTab = tabs.getByRole("tab", { name: "浏览器", exact: true })
  const waitForBrowserWorkspace = (workspace: string) => page.waitForFunction(expected =>
    (window as unknown as AuxiliaryFixture).workflowBrowserDiagnostics().attachedWorkspace === expected, workspace)
  const waitForPanelWidth = (width: number) => page.waitForFunction(expected =>
    Math.abs((document.querySelector("[data-workflow-resource-panel]")?.getBoundingClientRect().width ?? 0) - expected) < 1, width)
  await page.evaluate(() => { (window as unknown as AuxiliaryFixture).workflowAuxiliaryWorkspace = "/workflow-auxiliary-fixture" })
  await requestNativeBrowser("btw-history-thread-1")
  assert.equal(await browserTab.count(), 0)
  await requestNativeBrowser("history-thread")
  await browserTab.and(tab).waitFor()
  await waitForBrowserWorkspace("/workflow-fixture")
  assert.equal(await browserOwner(), "history-thread")
  await page.evaluate(() => (window as unknown as AuxiliaryFixture).requestWorkflowNativeBrowserClose())
  await browserTab.waitFor({ state: "detached" })
  await openAuxiliary.press("Enter")
  await draft.waitFor()
  await requestNativeBrowser("history-thread")
  await requestNativeBrowser("btw-history-thread-2")
  assert.equal(await browserOwner(), undefined)
  await draft.waitFor({ state: "visible" })
  await requestNativeBrowser("btw-history-thread-1")
  await browserTab.and(tab).waitFor()
  await waitForBrowserWorkspace("/workflow-auxiliary-fixture")
  assert.equal(await browserOwner(), "btw-history-thread-1")
  await requestNativeBrowser("btw-history-thread-1", { panelWidth: 480 })
  await waitForPanelWidth(480)
  await requestNativeBrowser("history-thread", { panelWidth: 360 })
  await requestNativeBrowser("btw-history-thread-2", { panelWidth: 380 })
  assert.equal(await browserOwner(), "btw-history-thread-1")
  await waitForPanelWidth(480)
  await requestNativeBrowser("btw-history-thread-1", { restoreDefaultPanelWidth: true })
  await waitForPanelWidth(await page.evaluate(() => Math.min(648, window.innerWidth * 0.55)))
  await page.evaluate(() => (window as unknown as AuxiliaryFixture).requestWorkflowNativeBrowserClose("history-thread"))
  assert.equal(await browserOwner(), "btw-history-thread-1")
  await page.evaluate(() => (window as unknown as AuxiliaryFixture).requestWorkflowNativeBrowserClose("btw-history-thread-1"))
  await browserTab.waitFor({ state: "detached" })
  await openAuxiliary.press("Enter")
  assert.equal(await draft.inputValue(), "保留在辅助对话里的草稿")
  await returnToWorkflow.press("Enter")
}

async function main(): Promise<void> {
  const root = resolve(import.meta.dirname, "..")
  const bundle = await build({
    entryPoints: [join(root, "tests/support/workflow-history-fixture.tsx")],
    bundle: true,
    platform: "browser",
    format: "iife",
    write: false,
    jsx: "automatic",
    loader: { ".css": "empty", ".svg": "dataurl" },
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": '{"VITE_BROWSER_GUIDE_URL":"https://example.test/browser-guide","VITE_BROWSER_EXTENSION_DOWNLOAD_URL":"https://example.test/browser-extension"}' },
    alias: { "@": join(root, "src/renderer/src") },
    plugins: [{
      name: "workflow-phase-thread-fixture",
      setup(build) {
        build.onResolve({ filter: /^@\/lib\/thread-context$/ }, ({ path, importer }) => {
          if (!/\/(BtwPane|WorkflowAgentStreamPanel|WorkflowInspectorActions|WorkflowRunPanel|RightPanel|ResourcePanelOverlay)\.tsx$/.test(importer)) return
          return { path, namespace: "workflow-phase-thread-fixture" }
        })
        build.onLoad({ filter: /.*/, namespace: "workflow-phase-thread-fixture" }, () => ({
          resolveDir: root,
          contents: `import { useSyncExternalStore } from "react";
            const subscribe = (listener) => {
              window.addEventListener("workflow-phase-fixture-run", listener);
              return () => window.removeEventListener("workflow-phase-fixture-run", listener);
            };
            const readRun = () => window.workflowPhaseRun;
            const readWorkspace = (threadId) => threadId?.startsWith("btw-history-thread-")
              ? window.workflowAuxiliaryWorkspace ?? window.workflowPhaseWorkspace : window.workflowPhaseWorkspace;
            const readFiles = () => window.workflowPhaseWorkspaceFiles;
            const idleStream = { messages: [], isLoading: false };
            const readStream = (threadId) => threadId === "history-thread" ? window.workspaceFixtureStream ?? idleStream : idleStream;
            const subscribeToStream = (listener) => {
              window.addEventListener("workflow-phase-fixture-stream", listener);
              return () => window.removeEventListener("workflow-phase-fixture-stream", listener);
            };
            const context = { getThreadState: (threadId) => ({ currentModel: "fixture-model", workspacePath: readWorkspace(threadId) }), getStreamData: readStream };
            export const useThreadContext = () => context;
            export const useThreadActions = () => null;
            export const useThreadStream = (threadId) => useSyncExternalStore(subscribeToStream, () => readStream(threadId));
            export const useThreadStreamLoading = (threadId) => useSyncExternalStore(subscribeToStream, () => readStream(threadId).isLoading);
            export const useThreadStateSelector = (threadId, select) => {
              const workflowRun = useSyncExternalStore(subscribe, readRun);
              const workspacePath = useSyncExternalStore(subscribe, () => readWorkspace(threadId));
              const workspaceFiles = useSyncExternalStore(subscribe, readFiles);
              return threadId ? select({ workflowRun, workspacePath, workspaceFiles, currentModel: "fixture-model" }) : null;
            };`
        }))
        build.onResolve({ filter: /^\.\.\/chat\/ChatContainer$/ }, ({ path, importer }) => {
          if (!importer.endsWith("/BtwPane.tsx")) return
          return { path, namespace: "workflow-auxiliary-composer-fixture" }
        })
        build.onLoad({ filter: /.*/, namespace: "workflow-auxiliary-composer-fixture" }, () => ({
          resolveDir: root,
          loader: "jsx",
          contents: `import { useState } from "react";
            const drafts = new Map();
            export function ChatContainer({ threadId, surface }) {
              const [text, setText] = useState(drafts.get(threadId) ?? "");
              return <div data-chat-surface={surface}><textarea className="composer-textarea"
                aria-label="辅助对话草稿" value={text} onChange={event => {
                  drafts.set(threadId, event.target.value);
                  setText(event.target.value);
                }} /></div>;
            }`
        }))
        build.onResolve({ filter: /^\.\/code-highlight-worker\?worker$/ }, ({ path }) => ({
          path, namespace: "workflow-phase-highlight-worker"
        }))
        build.onLoad({ filter: /.*/, namespace: "workflow-phase-highlight-worker" }, () => ({
          contents: `export default class {
            postMessage({ type, requestId }) {
              if (type === "highlight") queueMicrotask(() => this.onmessage({ data: { requestId, ok: false } }));
            }
          }`
        }))
        const unrelatedSurfaces = new Map([
          ["./MessageBubble", `export function MessageBubble({ compact, message }) {
            return <>{compact?.beforeContent}{compact?.tools instanceof Map ? [...compact.tools.values()] : null}
              {typeof message.content === "string" && message.content}</>;
          }`],
          ["./CompactToolGroup", `export { CompactWorkedHeader } from "@/components/chat/CompactToolGroup";
            export function CompactToolGroup({ group, messages, onOpenAgentFile }) {
              return group.items.map(({ key, messageIndex, slot }) => {
                const path = messages[messageIndex]?.tool_calls?.[slot]?.args.path;
                return path && <button key={key} onClick={event => onOpenAgentFile(path, event.currentTarget)}>
                  {"打开 " + path.split("/").at(-1)}
                </button>;
              });
            }`]
        ])
        build.onResolve({ filter: /MessageBubble|CompactToolGroup/ }, ({ path, importer }) => {
          if ((!importer.endsWith("/WorkflowAgentStreamPanel.tsx") && !importer.endsWith("/useAgentStreamPresentation.tsx")) || !unrelatedSurfaces.has(path)) return
          return { path, namespace: "workflow-agent-unrelated-surface" }
        })
        build.onLoad({ filter: /.*/, namespace: "workflow-agent-unrelated-surface" }, ({ path }) => ({
          contents: unrelatedSurfaces.get(path), loader: "jsx", resolveDir: root
        }))
      }
    }]
  })
  const resourceOnly = process.argv.includes("--resource-only")
  const auxiliaryOnly = process.argv.includes("--auxiliary-only")
  const suspendedHistoryOnly = process.argv.includes("--suspended-history-only")
  const fullViewReturnOnly = process.argv.includes("--full-view-return-only")
  const coldReviewOnly = process.argv.includes("--cold-review-only")
  if (resourceOnly || auxiliaryOnly || suspendedHistoryOnly || fullViewReturnOnly || coldReviewOnly || process.argv.includes("--phase-only")) {
    const browser = await chromium.launch({
      headless: true,
      ...(!existsSync(chromium.executablePath()) ? { channel: "chrome" } : {})
    })
    try {
      const page = await browser.newPage()
      page.setDefaultTimeout(5000)
      const errors: string[] = []
      page.on("pageerror", (error) => errors.push(error.message))
      await page.route("https://workflow-history.test/", (route) => route.fulfill({
        contentType: "text/html",
        body: `<style>
          aside { display: flex; flex-direction: column; height: 420px; width: 300px; }
          [data-virtuoso-scroller] { flex: 1; min-height: 0; }
          [data-item-index] > * { height: 38px; margin: 0; }
          [data-workflow-inspector-tabs], [data-workflow-inspector-tabs] [role="tablist"],
          [data-workflow-inspector-tab-id] { display: flex; align-items: center; }
          .grid { display: grid; }
          .grid-cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
          button svg { width: 16px; height: 16px; }
        </style><div id="root"></div>`
      }))
      await page.goto("https://workflow-history.test/")
      await page.addScriptTag({ content: bundle.outputFiles[0].text })
      if (coldReviewOnly) {
        await addWorkflowSplitStyles(page, root)
        await assertManualTabSelectionSupersedesColdReview(page)
        assert.deepEqual(errors, [])
        console.log("Workflow tab navigation supersedes a pending review")
        return
      }
      if (fullViewReturnOnly) {
        await addWorkflowSplitStyles(page, root)
        await assertFullViewReturnFocus(page)
        assert.deepEqual(errors, [])
        console.log("Workflow full-view return focus regression passed")
        return
      }
      if (suspendedHistoryOnly) {
        await assertSuspendedWorkflowHistoryRequests(page)
        assert.deepEqual(errors, [])
        console.log("Suspended workflow history requests regression passed")
        return
      }
      if (auxiliaryOnly) {
        await assertWorkflowInspectorAuxiliary(page).catch(error => {
          if (errors.length) throw new AggregateError([error, ...errors], "Workflow auxiliary inspector errors")
          throw error
        })
        assert.deepEqual(errors, [])
        console.log("Workflow auxiliary chat inspector regression passed")
        return
      }
      if (resourceOnly) {
        await assertWorkflowInspectorResources(page, root).catch((error) => {
          if (errors.length) throw new AggregateError([error, ...errors], "Workflow Browser and Git inspector errors")
          throw error
        })
        assert.deepEqual(errors, [])
        console.log("Workflow Browser and Git inspector regression passed")
        return
      }
      await assertWorkflowFallbackUsesMostRecentOpenTab(page)
      await assertPhaseOverflow(page)
      await assertPhaseFocusOnStatusChange(page)
      await assertAgentReturnsToWorkflow(page)
      await assertWorkflowInspectorTabs(page)
      await assertWorkflowInspectorFileReading(page)
      await assertWorkflowInspectorFileReturnsToTranscript(page)
      await assertScrollablePhasesAreReachable(page)
      await assertHistoricalPhaseLanding(page)
      await assertWorkflowSidePaneOutcomes(page)
      await assertWorkflowOverviewReads(page)
      await assertWorkflowAgentTabsAcrossResume(page)
      await assertClassicAgentMigratesWithAttemptIdentity(page)
      await assertCardAgentReturnAcrossResume(page)
      assert.deepEqual(errors, [])
      console.log("Workflow phase overflow regression passed")
    } finally {
      await browser.close()
    }
    return
  }

  const require = createRequire(import.meta.url)
  const isolated = mkdtempSync(join(tmpdir(), "workflow-history-browser-"))
  const artifacts = join(root, "output/workflow-history")
  const cardSplitOnly = process.argv.includes("--card-split-only")
  if (!cardSplitOnly) mkdirSync(artifacts, { recursive: true })
  const assets = join(root, "out/renderer/assets")
  const css = cardSplitOnly ? undefined : readdirSync(assets)
    .filter((name) => name.startsWith("index-") && name.endsWith(".css"))
    .sort((a, b) => statSync(join(assets, b)).size - statSync(join(assets, a)).size)[0]
  assert(cardSplitOnly || css, "Run npm run build before the browser regression")
  const cssLink = css ? `<link rel="stylesheet" href="${pathToFileURL(join(assets, css)).href}">` : ""
  const html = join(isolated, "index.html")
  writeFileSync(
    html,
    `<html><head>${cssLink}</head><body><div id="root"></div></body></html>`
  )
  const entry = join(isolated, "main.cjs")
  writeFileSync(
    entry,
    `const {app,BrowserWindow}=require("electron");app.disableHardwareAcceleration();app.commandLine.appendSwitch("disable-features","CalculateNativeWinOcclusion");app.whenReady().then(()=>{
      if (${cardSplitOnly} && process.platform === "darwin") app.setActivationPolicy("prohibited");
      return new BrowserWindow({show:${!cardSplitOnly},width:1100,height:900,webPreferences:{backgroundThrottling:false}}).loadFile(${JSON.stringify(html)});
    });`
  )
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string"
    )
  )
  delete env.ELECTRON_RUN_AS_NODE
  const app = await _electron.launch({
    executablePath: require("electron"),
    args: [entry, `--user-data-dir=${join(isolated, "profile")}`],
    env
  })
  try {
    const page = await app.firstWindow()
    page.setDefaultTimeout(15000)
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    if (cardSplitOnly) {
      await assertCompactWorkflowCardVisibleInSplit(page, root)
      assert.deepEqual(errors, [])
      console.log("Compact workflow card split regression passed")
      return
    }
    const render = async (mode: string, panel = false, compact = false): Promise<void> => {
      await page.evaluate(
        ({ mode, panel, compact }) => {
          ;(
            window as unknown as {
              renderWorkflowHistoryFixture: (mode: string, panel: boolean, compact: boolean) => void
            }
          ).renderWorkflowHistoryFixture(mode, panel, compact)
        },
        { mode, panel, compact }
      )
    }
    const openDetails = async (): Promise<void> => {
      await page.getByRole("button", { name: /已完成的 worktree 工作流/ }).click()
    }
    const assertReadOnly = async (): Promise<void> => {
      await page.getByRole("alert").filter({ hasText: "暂为只读" }).waitFor()
      for (const name of ["Diff", "合并", "丢弃"]) {
        assert.equal(await page.getByRole("button", { name, exact: true }).isEnabled(), false)
      }
    }
    await openDetails()
    await assertReadOnly()
    await page.getByText("已保存的工作流结果", { exact: true }).waitFor()
    await page.getByRole("button", { name: "日志(1)", exact: true }).click()
    await page.getByText("工作流执行日志仍可查看", { exact: true }).waitFor()
    assert.equal(await page.getByText("未找到该运行记录。", { exact: true }).count(), 0)
    await page.screenshot({
      animations: "disabled",
      path: join(artifacts, "worktree-read-only.png")
    })

    // Retry reads a fresh response and restores actions only after verification succeeds.
    await page.evaluate(() =>
      (
        window as unknown as { setWorkflowHistoryResponse: (mode: string) => void }
      ).setWorkflowHistoryResponse("healthy")
    )
    await page.getByRole("button", { name: "刷新", exact: true }).click()
    await page.getByText("已保存的工作流结果", { exact: true }).waitFor()
    assert.equal(await page.getByRole("alert").count(), 0)
    assert.equal(await page.getByRole("button", { name: "合并", exact: true }).isEnabled(), true)

    // A failed refresh keeps the previous readable result, but disables stale actions.
    await page.evaluate(() =>
      (
        window as unknown as { setWorkflowHistoryResponse: (mode: string) => void }
      ).setWorkflowHistoryResponse("error")
    )
    await page.getByRole("button", { name: "刷新", exact: true }).click()
    await page.getByRole("alert").filter({ hasText: "加载运行详情失败" }).waitFor()
    await page.getByText("已保存的工作流结果", { exact: true }).waitFor()
    assert.equal(await page.getByRole("button", { name: "合并", exact: true }).isEnabled(), false)

    await render("error")
    await openDetails()
    await page.getByRole("alert").filter({ hasText: "加载运行详情失败" }).waitFor()
    assert.equal(await page.getByText("未找到该运行记录。", { exact: true }).count(), 0)
    await page.screenshot({ animations: "disabled", path: join(artifacts, "load-error-retry.png") })
    await page.evaluate(() =>
      (
        window as unknown as { setWorkflowHistoryResponse: (mode: string) => void }
      ).setWorkflowHistoryResponse("healthy")
    )
    await page.getByRole("button", { name: "重试", exact: true }).click()
    await page.getByText("已保存的工作流结果", { exact: true }).waitFor()

    await render("missing")
    await openDetails()
    await page.getByText("未找到该运行记录。", { exact: true }).waitFor()
    assert.equal(await page.getByRole("alert").count(), 0)
    await page.getByRole("button", { name: "返回列表", exact: true }).click()
    await page.getByRole("button", { name: /已完成的 worktree 工作流/ }).waitFor()

    await render("malformed-worktree")
    await openDetails()
    await page.getByText("已保存的工作流结果", { exact: true }).waitFor()
    await page.getByRole("alert").filter({ hasText: "暂为只读" }).waitFor()

    await render("action-error")
    await openDetails()
    await page.getByRole("button", { name: "Diff", exact: true }).click()
    await assertReadOnly()

    await render("action-read-error")
    await openDetails()
    await page.getByRole("button", { name: "Diff", exact: true }).click()
    await assertReadOnly()

    await render("worktree-error", true)
    await assertReadOnly()

    const phases = page.getByRole("list", { name: "工作流阶段", exact: true })
    const phaseButtons = page.getByRole("button", { name: /^(第一|最后)阶段\(1\)$/ })
    await render("phases")
    await openDetails()
    await phaseButtons.first().waitFor()
    assert.deepEqual(await phaseButtons.allTextContents(), ["最后阶段(1)", "第一阶段(1)"])
    assert.equal(await phases.count(), 0)
    assert.equal(await page.getByText("无代理阶段", { exact: true }).count(), 0)

    await render("phases", false, true)
    await openDetails()
    await phases.waitFor()
    assert.deepEqual(await phaseButtons.allTextContents(), ["第一阶段(1)", "最后阶段(1)"])
    await phases.getByText("无代理阶段", { exact: true }).waitFor()

    const setHistoryOwner = async (compact: boolean): Promise<void> => {
      await page.evaluate((enabled) => {
        (window as unknown as { renderWorkflowHistoryOwner: (compact: boolean) => void })
          .renderWorkflowHistoryOwner(enabled)
      }, compact)
      await page.locator(`[data-history-owner="${compact ? "compact" : "classic"}"]`).waitFor()
    }
    await setHistoryOwner(false)
    const historyButton = page.getByRole("button", { name: "运行历史", exact: true })
    const originalHistoryButton = await historyButton.elementHandle()
    await historyButton.click()
    await page.getByRole("dialog", { name: "工作流运行历史" }).waitFor()
    await setHistoryOwner(true)
    await page.getByRole("dialog").waitFor({ state: "hidden" })
    await setHistoryOwner(false)
    assert.equal(await page.getByRole("dialog").count(), 0)
    assert(await historyButton.evaluate((button, original) => button === original, originalHistoryButton))
    await assertWorkflowFallbackUsesMostRecentOpenTab(page)
    await assertPhaseOverflow(page)
    await assertPhaseFocusOnStatusChange(page)
    await assertAgentReturnsToWorkflow(page)
    await assertWorkflowInspectorTabs(page)
    await assertWorkflowInspectorResources(page, root)
    await assertWorkflowInspectorFileReading(page)
    await assertWorkflowInspectorFileReturnsToTranscript(page)
    await assertScrollablePhasesAreReachable(page)
    await assertHistoricalPhaseLanding(page)
    await assertWorkflowSidePaneOutcomes(page)
    await assertWorkflowOverviewReads(page)
    await assertCompactWorkflowCardVisibleInSplit(page, root)
    await assertSuspendedWorkflowHistoryRequests(page)
    assert.deepEqual(errors, [])
    console.log(
      "Workflow history browser regression passed: readable results, read-only worktrees, retry, missing run, malformed metadata and hydrated panel"
    )
  } finally {
    await app.close()
    rmSync(isolated, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
