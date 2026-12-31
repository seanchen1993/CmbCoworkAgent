/**
 * Real Electron E2E for the multi-repository Git commit flow.
 *
 * The test creates a main checkout plus a linked worktree below a non-Git
 * parent, changes the same tracked file in both, then drives the real Git Panel
 * through Playwright. It proves that the repository selector is reachable and
 * that submitting the dialog commits only the selected linked worktree. It
 * also authorizes a same-named checkout outside the workspace and verifies
 * that panel commits, reverts and transfers to a local bare remote affect only
 * the selected checkout until access is revoked.
 *
 * Run:
 *   npm run test:git:e2e
 */

import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { rm as rmAsync } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { _electron as electron, type ElectronApplication, type Locator, type Page } from "playwright"

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const require = createRequire(import.meta.url)
const ELECTRON_PACKAGE_ROOT = dirname(require.resolve("electron/package.json"))
const ELECTRON_BINARY = join(
  ELECTRON_PACKAGE_ROOT,
  "dist",
  process.platform === "win32" ? "electron.exe" : "electron"
)
const ELECTRON_LAUNCHER =
  process.platform === "win32"
    ? join(PROJECT_ROOT, "tests", "support", "electron-launcher.cmd")
    : ELECTRON_BINARY
const MAIN_ENTRY = join(PROJECT_ROOT, "out", "main", "index.js")
const SCREENSHOT_DIR = process.env.CMB_GIT_E2E_SCREENSHOT_DIR || join(PROJECT_ROOT, "tests", "screenshots")
const THREAD_TITLE = `Git multi-repository commit E2E ${process.pid}-${Date.now()}`
const PROJECT_ID = "git-panel-e2e"
const FEATURE_SLUG = "authorize-repository"
const PROJECT_THREAD_TITLE = "Git panel project feature session"
const PROJECT_LEVEL_TITLE = "Git panel project session"
const WORKSPACE_BRANCH = "e2e-workspace"
const LINKED_BRANCH = "e2e-linked-worktree"
const EXTERNAL_BRANCH = "e2e-authorized"
const EXPECTED_COMMIT_MESSAGE =
  "M10000749-9 #comment fix:e2e multi-repository target #CMBDevClaw"

interface WindowWithApi {
  api: {
    threads: {
      create: (metadata?: Record<string, unknown>) => Promise<{
        id?: string
        thread_id?: string
        threadId?: string
      }>
      delete: (threadId: string) => Promise<void>
    }
    workspace: {
      set: (threadId: string, workspacePath: string) => Promise<unknown>
      getGitPanelDiffs: (
        threadId: string,
        options: {
          includeDiffs: boolean
          includeChangedFiles: boolean
          worktreePath?: string
          commitBindingVersion?: string
        }
      ) => Promise<{
        success: boolean
        error?: string
        repositories?: Array<{ path: string; displayPath: string }>
        changedFiles?: string[]
        commitPreviewRevision?: string
      }>
      commitWorktree: (
        thread: string,
        message: string,
        files: string[],
        options: { worktreePath: string; commitBindingVersion: string; commitPreviewRevision: string }
      ) => Promise<{ success: boolean; error?: string }>
    }
    taskCommitBinding: {
      read: (thread: string) => Promise<{ cardNumber: string; version: string; repositoryPaths: string[] } | null>
    }
  }
}

function log(message: string): void {
  console.log(`[git-e2e ${new Date().toISOString().slice(11, 19)}] ${message}`)
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`)
  log(`PASS ${message}`)
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timeout`)), timeoutMs)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_CONFIG_SYSTEM: process.platform === "win32" ? "NUL" : "/dev/null"
    }
  }).trim()
}

function initializeRepository(mainRepository: string, linkedWorktree: string): string {
  mkdirSync(mainRepository, { recursive: true })
  git(mainRepository, ["init", "-q"])
  git(mainRepository, ["config", "user.name", "Git E2E"])
  git(mainRepository, ["config", "user.email", "git-e2e@example.invalid"])
  writeFileSync(join(mainRepository, "tracked.txt"), "initial\n")
  git(mainRepository, ["add", "tracked.txt"])
  git(mainRepository, ["commit", "-q", "-m", "initial"])
  git(mainRepository, ["branch", "-m", WORKSPACE_BRANCH])
  const initialCommit = git(mainRepository, ["rev-parse", "HEAD"])
  git(mainRepository, ["worktree", "add", "-q", "-b", LINKED_BRANCH, linkedWorktree])
  writeFileSync(join(mainRepository, "tracked.txt"), "pending in main checkout\n")
  writeFileSync(join(linkedWorktree, "tracked.txt"), "pending in linked worktree\n")
  return initialCommit
}

async function waitForApi(page: Page): Promise<void> {
  await page.waitForLoadState("domcontentloaded")
  await page.waitForFunction(() => Boolean((window as unknown as Partial<WindowWithApi>).api), {
    timeout: 30_000
  })
}

async function waitForAppPage(app: ElectronApplication): Promise<Page> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    for (const candidate of app.windows().reverse()) {
      if (candidate.isClosed()) continue
      const hasApi = await candidate
        .evaluate(() => Boolean((window as unknown as Partial<WindowWithApi>).api))
        .catch(() => false)
      if (hasApi) return candidate
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 200))
  }
  throw new Error("No Electron renderer with preload API appeared within 30 seconds")
}

async function createWorkspaceThread(
  page: Page,
  workspacePath: string,
  title = THREAD_TITLE,
  metadata: Record<string, unknown> = {}
): Promise<string> {
  return page.evaluate(
    async ({ title, workspacePath, metadata }) => {
      const api = (window as unknown as WindowWithApi).api
      const thread = await api.threads.create({
        workspacePath,
        model: "custom:git-e2e-no-model",
        ...metadata,
        title
      })
      const threadId = thread.thread_id || thread.id || thread.threadId
      if (!threadId) throw new Error(`threads.create returned no id: ${JSON.stringify(thread)}`)
      await api.workspace.set(threadId, workspacePath)
      const gitState = await api.workspace.getGitPanelDiffs(threadId, {
        includeDiffs: false,
        includeChangedFiles: true
      })
      if (!gitState.success || gitState.repositories?.length !== 2) {
        throw new Error(
          `Expected two Git repositories before UI navigation: ${JSON.stringify(gitState)}`
        )
      }
      return threadId
    },
    { title, workspacePath, metadata }
  )
}

async function runGitPanelCommit(page: Page): Promise<void> {
  await page.reload({ waitUntil: "domcontentloaded" })
  await waitForApi(page)
  const threadEntry = page.getByText(THREAD_TITLE, { exact: true }).first()
  await threadEntry.waitFor({ timeout: 30_000 })
  await threadEntry.click()
  // Selecting a thread intentionally resets the right panel to workspace mode.
  // Let that effect settle before opening Git, otherwise an unrealistically fast
  // E2E click can be overwritten by the pending reset.
  await page.waitForTimeout(750)

  const gitPanelButton = page.getByRole("button", { name: "Git 面板" })
  await gitPanelButton.waitFor({ timeout: 30_000 })
  await gitPanelButton.click()
  await page.waitForFunction(() => {
    const button = document.querySelector<HTMLButtonElement>('button[aria-label="Git 面板"]')
    return button?.getAttribute("aria-pressed") === "true"
  })

  assert(
    await page.getByRole("button", { name: "任务提交设置", exact: true }).count() === 0,
    "对话模式可使用 Git 面板，输入区不直接显示任务提交设置"
  )
  const openCommitButton = page.locator("button").filter({ hasText: /^Commit$/ }).first()
  try {
    await openCommitButton.waitFor({ timeout: 30_000 })
  } catch (waitError) {
    const bodyText = await page.locator("body").innerText().catch(() => "<body unavailable>")
    console.error(`[git-e2e] UI snapshot before Commit timeout:\n${bodyText.slice(0, 8_000)}`)
    throw waitError
  }
  await openCommitButton.waitFor({ state: "visible" })
  await page.waitForFunction(() => {
    const button = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (candidate) => candidate.textContent?.trim() === "Commit"
    )
    return Boolean(button && !button.disabled)
  })
  // Both checkouts contain a change. Select both so the dialog must narrow
  // the file list when the user chooses the linked worktree.
  await page.getByRole("button", { name: "全选文件", exact: true }).click()
  await openCommitButton.click()

  const dialog = page.locator('[role="dialog"]').filter({ hasText: "Git Commit" })
  await dialog.waitFor({ timeout: 15_000 })
  assert(await dialog.locator("#git-commit-repository").isVisible(), "提交仓库选择器真实可见")
  assert(await dialog.getByText("0 文件", { exact: true }).isVisible(), "未选仓库前不会扩大提交范围")

  await dialog.locator("#git-commit-repository").click()
  await page.getByRole("option", { name: "linked" }).click()
  await dialog.getByText(LINKED_BRANCH, { exact: true }).waitFor({ timeout: 15_000 })
  assert(await dialog.getByText("Git Worktree", { exact: true }).isVisible(), "目标被识别为 linked worktree")
  await dialog.getByText("1 文件", { exact: true }).waitFor({ timeout: 15_000 })
  assert(await dialog.getByText("1 文件", { exact: true }).isVisible(), "选择目标后仅统计该仓库文件")

  await dialog.getByRole("button", { name: "选择任务卡片" }).click()
  await page.getByRole("button", { name: /M10000749-9/ }).click()
  await dialog.locator("#git-commit-type").click()
  await page.getByRole("option", { name: "fix", exact: true }).click()
  await dialog.locator("#git-message").fill("e2e multi-repository target")

  const submitButton = dialog.locator("#git-commit-button")
  await page.waitForFunction(() => {
    const button = document.querySelector<HTMLButtonElement>("#git-commit-button")
    return Boolean(button && !button.disabled)
  })
  await submitButton.click()
  await dialog.waitFor({ state: "hidden", timeout: 30_000 })
  await page.getByText("提交成功", { exact: true }).waitFor({ timeout: 15_000 })
  log("PASS 真实 Electron UI 完成 Commit")
}

async function openProjectSession(page: Page): Promise<void> {
  await page.getByRole("combobox", { name: "工作模式", exact: true }).click()
  await page.getByRole("option", { name: "项目模式", exact: true }).click()
  const guide = page.getByRole("dialog", { name: "项目模式使用引导" })
  await guide.getByRole("button", { name: "知道了，不再提示" }).click()
  await guide.waitFor({ state: "hidden" })
  const project = page.locator(`[data-sidebar-group-key="project:${PROJECT_ID}"]`)
  await project.waitFor()
  const expandProject = project.getByRole("button", { name: "展开项目会话" })
  if (await expandProject.isVisible()) await expandProject.click()
  await page.getByText(PROJECT_LEVEL_TITLE, { exact: true }).click()
  const settingsButton = page.getByRole("button", { name: "任务提交设置", exact: true })
  await settingsButton.click()
  const settings = page.getByRole("dialog", { name: "本任务的 Git 提交" })
  await settings.getByRole("button", { name: "选择本地仓库" }).waitFor()
  await page.keyboard.press("Escape")
  await settings.waitFor({ state: "hidden" })
  log("PASS 项目级会话可在发送第一条消息前打开设置")
  const feature = page.locator(`[data-sidebar-group-key="feature:${PROJECT_ID}:${FEATURE_SLUG}"]`)
  await feature.waitFor()
  const expandFeature = feature.getByRole("button", { name: "展开特性会话" })
  if (await expandFeature.isVisible()) await expandFeature.click()
  await page.getByText(PROJECT_THREAD_TITLE, { exact: true }).click()
  await page.getByRole("button", { name: "任务提交设置", exact: true }).waitFor()
  const openGit = page.getByRole("button", { name: "Git 面板", exact: true })
  await openGit.click()
}

async function verifyAuthorizedPanel(
  page: Page,
  mainRepository: string,
  linkedWorktree: string,
  external: string
): Promise<void> {
  const picker = page.getByRole("button", { name: /^操作仓库/ })
  const option = (repository: string) =>
    page.getByRole("dialog").getByRole("button").filter({ hasText: repository })
  await picker.click()
  const mainOption = option(mainRepository)
  const externalOption = option(external)
  await mainOption.filter({ hasText: WORKSPACE_BRANCH }).waitFor()
  await externalOption.filter({ hasText: EXTERNAL_BRANCH }).waitFor()
  await page.screenshot({ path: join(SCREENSHOT_DIR, "git-panel-authorized-repositories.png") })
  log("PASS 同名工作区仓库与新授权仓库均显示绝对路径和分支")

  const file = (path: string) =>
    page.getByRole("button", { name: `查看 ${path} 的 diff`, exact: true })
  await page.getByRole("dialog").getByRole("button", { name: "全部仓库", exact: true }).click()
  const group = (path: string) => page.getByRole("group", { name: `仓库 ${path}`, exact: true })
  const divider = page.getByRole("separator", { name: "调整面板宽度" }).last()
  const initial = await divider.boundingBox()
  if (!initial) throw new Error("Git 面板宽度调节器不可见")
  const resize = async (targetX: number) => {
    const box = await divider.boundingBox()
    if (!box) throw new Error("Git 面板宽度调节器不可见")
    const y = box.y + box.height / 2
    await page.mouse.move(box.x + box.width / 2, y)
    await page.mouse.down()
    try {
      await page.mouse.move(targetX, y, { steps: 10 })
    } finally {
      await page.mouse.up()
    }
  }
  const list = page.getByRole("region", { name: "变更文件列表", exact: true })
  const preview = page.getByRole("region", { name: "文件差异预览", exact: true })
  const splitter = page.getByRole("separator", { name: "调整 Git 文件列表宽度", exact: true })
  const presentation = (element: Locator) => element.evaluate((el) => {
    const style = getComputedStyle(el)
    return [style.fontSize, style.fontWeight, style.paddingBlock, style.borderRadius, style.columnGap]
  })
  const panelStyles = (commit: Locator, rowButton: Locator) => Promise.all([
    presentation(commit),
    presentation(page.getByRole("button", { name: "刷新", exact: true })),
    presentation(rowButton.locator("..")),
    presentation(preview.getByTitle("tracked.txt", { exact: true }).first())
  ])
  const listWidth = async () => Math.round(await list.evaluate((el) => el.getBoundingClientRect().width))
  const verifyColumns = async () => {
    const [left, handle, right] = await Promise.all([list.boundingBox(), splitter.boundingBox(), preview.boundingBox()])
    assert(left && handle && right && left.width > 0 && right.width > 0 &&
      Math.abs(left.y - right.y) < 2 && Math.abs(left.x + left.width - handle.x) < 2 &&
      Math.abs(handle.x + handle.width - right.x) < 2 &&
      Math.abs(left.height - right.height) < 2, "文件列表和差异预览左右并排且等高")
  }
  await preview.getByText("查看文件变更", { exact: true }).waitFor()
  await verifyColumns()
  await group(mainRepository).getByRole("button", { name: "查看 tracked.txt 的 diff" }).click()
  await preview.getByText("pending in main checkout", { exact: true }).waitFor()
  await group(external).getByRole("button", { name: "查看 tracked.txt 的 diff" }).click()
  await preview.getByText("reviewed external change", { exact: true }).waitFor()
  const aggregateStyles = await panelStyles(
    page.getByRole("button", { name: "Commit", exact: true }),
    group(external).getByRole("button", { name: "查看 tracked.txt 的 diff" })
  )
  await group(linkedWorktree).getByRole("checkbox", { name: "选择文件 linked-only.txt" }).waitFor()
  await group(external).getByRole("checkbox", { name: "选择文件 tracked.txt" }).check()
  await preview.getByText("pending in main checkout", { exact: true }).waitFor({ state: "hidden" })
  const statusButton = group(external).getByRole("button", { name: "查看 external-only.txt 的 diff" })
  const statusDescription = await statusButton.getAttribute("aria-description")
  assert(statusDescription?.includes("暂存区新增") && statusDescription.includes("工作区修改"),
    "全部仓库在打开文件前提供完整复合状态")
  assert((await statusButton.getAttribute("title"))?.includes(statusDescription),
    "全部仓库支持悬停查看完整复合状态")
  await statusButton.getByText("AM", { exact: true }).waitFor()
  await resize(initial.x - 350)
  await statusButton.getByText("新增/修改", { exact: true }).waitFor()
  await verifyColumns()
  const defaultWide = await listWidth()
  const grip = await splitter.boundingBox()
  if (!grip) throw new Error("文件列表宽度调节器不可见")
  const gripX = grip.x + grip.width / 2
  const gripY = grip.y + grip.height / 2
  await page.mouse.move(gripX, gripY)
  await page.mouse.down()
  try {
    await page.mouse.move(gripX + 80, gripY, { steps: 8 })
  } finally {
    await page.mouse.up()
  }
  assert(Math.abs(await listWidth() - defaultWide - 80) < 2, "拖动中间分隔线可独立调宽文件列表")
  assert(await group(external).getByRole("checkbox", { name: "选择文件 tracked.txt" }).isChecked(),
    "拖动分隔线保留跨仓勾选")
  await preview.getByText("reviewed external change", { exact: true }).waitFor()
  await splitter.press("Home")
  assert(await listWidth() === Number(await splitter.getAttribute("aria-valuemin")), "键盘可收窄至列表下限")
  const repoToggle = group(external).getByRole("button", { name: external, exact: true })
  assert(await repoToggle.getAttribute("title") === external &&
    (await repoToggle.locator("span").boundingBox())!.width >= 48,
    "最窄分栏仍显示授权仓库路径并可悬停查看全路径")
  await splitter.press("End")
  assert(await listWidth() === Number(await splitter.getAttribute("aria-valuemax")), "加宽列表时给预览保留空间")
  await splitter.dblclick()
  assert(await listWidth() === defaultWide, "双击中间分隔线恢复默认布局")
  await page.screenshot({ path: join(SCREENSHOT_DIR, "git-panel-all-repositories.png") })
  await resize(initial.x + initial.width / 2)
  await verifyColumns()
  await splitter.press("ArrowLeft")
  const chosenWidth = await listWidth()
  await page.getByRole("button", { name: "Commit", exact: true }).click()
  const batch = page.getByRole("dialog", { name: "全部仓库提交" })
  const checked = (repo: string) => batch.getByRole("group", { name: `仓库 ${repo}`, exact: true })
    .getByRole("checkbox", { name: "选择文件 tracked.txt" })
  assert(await checked(external).isChecked() && !(await checked(mainRepository).isChecked()),
    "面板勾选按仓库带入提交窗口")
  await batch.getByRole("button", { name: "关闭", exact: true }).last().click()
  await batch.waitFor({ state: "hidden" })
  await picker.click()
  log("PASS 面板全部仓库分别展示同名文件的 diff，并保留跨仓勾选")
  await mainOption.click()
  await file("workspace-only.txt").waitFor()
  assert(await listWidth() === chosenWidth, "从全部仓库切换到单仓库保留分栏宽度")
  await splitter.press("ArrowRight")
  assert(await listWidth() === chosenWidth + 16, "单仓库支持相同的分栏调节")
  await splitter.dblclick()
  await file("workspace-only.txt").getByText("未跟踪", { exact: true }).first().waitFor()
  await file("tracked.txt").getByText("修改", { exact: true }).first().waitFor()
  await file("external-only.txt").waitFor({ state: "hidden" })
  await page.getByRole("button", { name: "全部回退", exact: true }).click()
  const reject = page.getByRole("dialog").filter({ hasText: "选择要回退的文件" })
  await reject.getByRole("checkbox", { name: "全选", exact: true, checked: true }).uncheck()
  const nestedCopy = reject.locator("label").filter({
    has: page.locator('[title="main/workspace-only.txt"]')
  })
  await nestedCopy.getByRole("checkbox").check()
  await reject.getByRole("button", { name: "确认回退", exact: true }).click()
  await reject.waitFor({ state: "hidden" })
  assert(!existsSync(join(mainRepository, "main", "workspace-only.txt")),
    "子仓库批量回退保留文件路径中与仓库同名的首段")
  assert(readFileSync(join(mainRepository, "workspace-only.txt"), "utf8") === "workspace only\n",
    "子仓库批量回退保留仓库根目录的同名未选文件")
  mkdirSync(join(mainRepository, "main"), { recursive: true })
  writeFileSync(join(mainRepository, "main", "workspace-only.txt"), "nested again\n")
  await page.getByRole("button", { name: "刷新", exact: true }).click()
  await file("main/workspace-only.txt").click()
  await page.getByText("nested again", { exact: true }).waitFor()
  await page.getByRole("button", { name: "回退文件", exact: true }).click()
  await page.getByRole("button", { name: "确认回退", exact: true }).click()
  await file("main/workspace-only.txt").waitFor({ state: "hidden" })
  assert(!existsSync(join(mainRepository, "main", "workspace-only.txt")) &&
    readFileSync(join(mainRepository, "workspace-only.txt"), "utf8") === "workspace only\n",
    "子仓库单文件回退只删除详情中展示的嵌套路径")
  await file("tracked.txt").click()
  const workspaceLine = page.getByText("pending in main checkout", { exact: true })
  await workspaceLine.waitFor()
  const singleStyles = await panelStyles(page.getByRole("button", { name: "Commit 提交" }), file("tracked.txt"))
  assert(JSON.stringify(singleStyles) === JSON.stringify(aggregateStyles),
    "单仓库与全部仓库的操作按钮、文件行、预览标题使用相同字号、间距和圆角")

  await picker.click()
  await page.getByRole("dialog").getByRole("button", { name: "全部仓库（工作区）", exact: true }).click()
  await splitter.press("Home")
  for (const path of [mainRepository, linkedWorktree]) {
    const name = list.getByTitle(path, { exact: true })
    await name.waitFor()
    assert((await name.boundingBox())!.width > 12, "工作区多仓库列表收至最窄仍可辨认仓库名")
  }
  await splitter.dblclick()
  await picker.click()
  await externalOption.click()
  await file("external-only.txt").waitFor()
  const compound = file("external-only.txt")
  const compactLabel = compound.getByText("AM", { exact: true })
  const fullLabel = compound.getByText("新增/修改", { exact: true })
  await compactLabel.waitFor()
  await fullLabel.waitFor({ state: "hidden" })
  const description = await compound.getAttribute("aria-description")
  assert(description?.includes("暂存区新增"),
    "复合状态在打开 diff 前显示暂存区信息")
  assert(description?.includes("工作区修改"),
    "复合状态在打开 diff 前显示工作区信息")
  await resize(initial.x - 350)
  await fullLabel.waitFor()
  await compactLabel.waitFor({ state: "hidden" })
  assert(await compound.getAttribute("aria-description") === description,
    "调宽面板后显示中文复合标签，保留完整无障碍说明")
  await compound.click()
  await page.getByText("新增/修改", { exact: true }).filter({ visible: true }).last().waitFor()
  await page.getByText("updated external only", { exact: true }).waitFor()
  await page.screenshot({ path: join(SCREENSHOT_DIR, "git-panel-file-change-types.png") })
  await resize(initial.x + initial.width / 2)
  await compactLabel.waitFor()
  await fullLabel.waitFor({ state: "hidden" })
  await page.getByRole("button", { name: "Pull 远端代码", exact: true }).waitFor()
  await page.getByRole("button", { name: "Push 推送", exact: true }).waitFor()
  await file("workspace-only.txt").waitFor({ state: "hidden" })
  await file("tracked.txt").click()
  const externalLine = page.getByText("reviewed external change", { exact: true })
  await externalLine.waitFor()
  await workspaceLine.waitFor({ state: "hidden" })
  await page.screenshot({ path: join(SCREENSHOT_DIR, "git-panel-authorized-diff.png") })
  log("PASS 切换同名仓库后只显示所选仓库的文件列表和 tracked.txt 内容")

  await picker.click()
  await option(linkedWorktree).filter({ hasText: LINKED_BRANCH }).click()
  await file("linked-only.txt").waitFor()
  await file("workspace-only.txt").waitFor({ state: "hidden" })
  await externalLine.waitFor({ state: "hidden" })
  await picker.click()
  await externalOption.click()
  await file("tracked.txt").click()
  await externalLine.waitFor()
  log("PASS 从外部仓库切回指定的工作区子仓库并再次打开外部 diff")
}

async function saveExternalAuthorization(
  page: Page,
  external: string,
  cardNumber: string,
  screenshot?: string
): Promise<void> {
  const settings = page.getByRole("dialog", { name: "本任务的 Git 提交" })
  const choose = settings.getByRole("button", { name: "选择本地仓库" })
  await choose.or(settings.getByRole("alert")).first().waitFor()
  if (!(await choose.isVisible())) throw new Error(await settings.innerText())
  await choose.click()
  await settings.getByRole("checkbox", { name: external }).waitFor()
  const clear = settings.getByRole("button", { name: "清除预选任务卡" })
  if (await clear.isVisible()) await clear.click()
  await settings.getByRole("button", { name: "选择或输入任务卡号" }).click()
  await page.getByPlaceholder("手动输入卡号").fill(cardNumber)
  await page.keyboard.press("Escape")
  if (screenshot) {
    mkdirSync(SCREENSHOT_DIR, { recursive: true })
    await page.screenshot({ path: join(SCREENSHOT_DIR, screenshot) })
  }
  await settings.getByRole("button", { name: "确认本任务授权" }).click()
  await settings.waitFor({ state: "hidden" })
}

async function openChatSettings(page: Page): Promise<void> {
  await page.getByRole("button", { name: "更多会话设置", exact: true }).click()
  await page.getByRole("button", { name: "任务提交设置", exact: true }).click()
}

async function authorizeFromChatSettings(
  app: ElectronApplication, page: Page, external: string
): Promise<void> {
  // Supply only the native folder-picker response for both editors.
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
  }, external)
  page.setDefaultTimeout(15_000)
  await openChatSettings(page)
  await saveExternalAuthorization(page, external, "QA-CHAT")
  assert(await page.getByRole("button", { name: /^(任务提交设置|QA-CHAT)$/ }).count() === 0,
    "对话保存授权后，输入区仍不直接显示设置或预选卡号")
  const picker = page.getByRole("button", { name: /^操作仓库/ })
  await picker.click()
  const option = page.getByRole("dialog").getByRole("button").filter({ hasText: external })
  await page.getByRole("dialog").getByRole("button", { name: "全部仓库", exact: true }).click()
  await page.getByRole("group", { name: `仓库 ${external}`, exact: true }).waitFor()
  await picker.click()
  await option.filter({ hasText: EXTERNAL_BRANCH }).click()
  await page.getByText(`分支 ${EXTERNAL_BRANCH}`, { exact: true }).waitFor()
  log("PASS 对话通过更多会话设置保存授权后，Git 面板可切到对应外部仓库")
}

async function verifyExternalTaskBinding(
  page: Page,
  threadId: string,
  mainRepository: string,
  linkedWorktree: string,
  external: string,
  remote: string
): Promise<void> {
  writeFileSync(join(mainRepository, "workspace-only.txt"), "workspace only\n")
  mkdirSync(join(mainRepository, "main"), { recursive: true })
  writeFileSync(join(mainRepository, "main", "workspace-only.txt"), "nested only\n")
  writeFileSync(join(linkedWorktree, "linked-only.txt"), "linked only\n")
  writeFileSync(join(external, "external-only.txt"), "external only\n")
  git(external, ["add", "--", "external-only.txt"])
  writeFileSync(join(external, "external-only.txt"), "updated external only\n")
  writeFileSync(join(external, "tracked.txt"), "reviewed external change\n")
  await page.getByRole("button", { name: "查看 tracked.txt 的 diff", exact: true }).first().waitFor()
  const repositories = page.getByRole("button", { name: /^操作仓库/ })
  await repositories.click()
  const repositoryMenu = page.getByRole("dialog")
  await repositoryMenu.getByRole("button").filter({ hasText: mainRepository }).waitFor()
  assert(await repositoryMenu.getByText(external, { exact: true }).count() === 0,
    "项目会话不会继承相同工作区普通对话的仓库授权")
  await page.keyboard.press("Escape")
  await repositoryMenu.waitFor({ state: "hidden" })
  await page.getByRole("button", { name: "任务提交设置", exact: true }).click()
  const settings = page.getByRole("dialog", { name: "本任务的 Git 提交" })
  await saveExternalAuthorization(page, external, "QA-EXTERNAL", "task-commit-desktop.png")
  await page.getByRole("button", { name: "QA-EXTERNAL", exact: true }).waitFor()
  try {
    await verifyAuthorizedPanel(page, mainRepository, linkedWorktree, external)
  } catch (error) {
    console.error(`[git-e2e] 授权仓库面板快照：\n${await page.locator("body").innerText()}`)
    throw error
  }
  git(external, ["reset", "-q", "HEAD", "--", "external-only.txt"])
  unlinkSync(join(external, "external-only.txt"))

  const hooks = join(external, ".git", "task-hooks")
  mkdirSync(hooks)
  git(external, ["config", "core.hooksPath", ".git/task-hooks"])
  writeFileSync(join(hooks, "pre-commit"), [
    "#!/bin/sh",
    'test "$(git diff --cached --name-only)" = tracked.txt || exit 1',
    'echo checked > "$(git rev-parse --git-dir)/task-hook-receipt"'
  ].join("\n") + "\n", { mode: 0o755 })
  const message = "QA-EXTERNAL #comment test:review external change #CMBDevClaw"
  const openPreview = () =>
    page.evaluate(
      async ({ threadId, external }) => {
        const { taskCommitBinding, workspace } = (window as unknown as WindowWithApi).api
        const binding = await taskCommitBinding.read(threadId)
        if (!binding?.repositoryPaths.includes(external) || binding.cardNumber !== "QA-EXTERNAL") {
          throw new Error(
            `Expected persisted binding for ${external}, got ${JSON.stringify(binding)}`
          )
        }
        const options = { worktreePath: external, commitBindingVersion: binding.version }
        const preview = await workspace.getGitPanelDiffs(threadId, {
          ...options,
          includeDiffs: false,
          includeChangedFiles: true
        })
        if (
          !preview.success ||
          preview.changedFiles?.join() !== "tracked.txt" ||
          !preview.commitPreviewRevision
        ) {
          throw new Error(preview.error || "Expected one reviewed external file")
        }
        return { ...options, commitPreviewRevision: preview.commitPreviewRevision }
      },
      { threadId, external }
    )
  const submit = (options: Awaited<ReturnType<typeof openPreview>>) =>
    page.evaluate(
      ({ threadId, message, options }) =>
        (window as unknown as WindowWithApi).api.workspace.commitWorktree(
          threadId,
          message,
          ["tracked.txt"],
          options
        ),
      { threadId, message, options }
    )

  const first = await openPreview()
  const repeat = await openPreview()
  assert(
    first.commitPreviewRevision !== repeat.commitPreviewRevision,
    "授权后可以连续打开有效的新预览"
  )
  const startingHead = git(external, ["rev-parse", "HEAD"])
  git(external, ["checkout", "-q", "-b", "same-tip-branch", "--track", "origin/same-tip-branch"])
  const stale = await submit(repeat)
  assert(
    !stale.success && Boolean(stale.error?.includes("变化")),
    "切换到相同 SHA 的另一分支后拒绝旧预览"
  )
  assert(git(external, ["rev-parse", "HEAD"]) === startingHead, "拒绝过期预览时保持原提交")
  const result = await submit(await openPreview())
  assert(result.success, result.error || "桌面授权的外部仓库已完成提交")
  assert(existsSync(join(external, ".git", "task-hook-receipt")), "外仓配置的提交钩子已验证候选暂存区")
  assert(git(external, ["log", "-1", "--format=%s"]) === message, "外部提交使用已保存的任务卡号")

  await page.getByText("工作区状态正常", { exact: true }).waitFor()
  await page.getByText("分支 same-tip-branch", { exact: true }).waitFor()
  log("PASS 外部提交后当前面板自动更新分支并清空变更列表")
  try {
    await verifyAuthorizedPanelWrites(page, external, remote)
  } catch (error) {
    console.error("[git-e2e] External checkout", git(external, ["status", "--short", "--branch"]))
    console.error("[git-e2e] Panel after write", await page.locator("body").innerText())
    throw error
  }
  writeFileSync(join(external, "tracked.txt"), "pending when access revoked\n")
  await page.getByRole("button", { name: "刷新", exact: true }).click()
  await page.getByRole("button", { name: "查看 tracked.txt 的 diff", exact: true }).click()
  const pendingLine = page.getByText("pending when access revoked", { exact: true })
  await pendingLine.waitFor()

  await page.getByRole("button", { name: "QA-EXTERNAL", exact: true }).click()
  await settings.getByRole("button", { name: "撤销授权", exact: true }).click()
  await settings.waitFor({ state: "hidden" })
  await page.getByRole("button", { name: "任务提交设置", exact: true }).waitFor()
  await pendingLine.waitFor({ state: "hidden" })
  await page.getByRole("button", { name: /^操作仓库/ }).click()
  await page.getByText(mainRepository, { exact: true }).waitFor()
  await page.getByText(external, { exact: true }).waitFor({ state: "hidden" })
  log("PASS 撤销后无需重开面板，外部仓库和 diff 消失，工作区仓库仍可选择")
}

async function verifyAuthorizedPanelWrites(
  page: Page,
  external: string,
  remote: string
): Promise<void> {
  const receipt = join(external, ".git", "task-hook-receipt")
  unlinkSync(receipt)
  writeFileSync(join(external, "tracked.txt"), "manual commit from panel\n")
  const unselected = join(external, "manual-unselected.txt")
  writeFileSync(unselected, "keep until confirmed revert\n")
  await page.getByRole("button", { name: "刷新", exact: true }).click()
  await page.getByRole("checkbox", { name: "选择文件 tracked.txt", exact: true }).check()
  await page.getByRole("button", { name: "Commit 提交", exact: true }).click()
  const commit = page.getByRole("dialog").filter({ hasText: "Git Commit" })
  await commit.getByText("1 文件", { exact: true }).waitFor()
  await commit.getByText("QA-EXTERNAL", { exact: true }).waitFor()
  await commit.locator("#git-commit-type").click()
  await page.getByRole("option", { name: "fix", exact: true }).click()
  await commit.locator("#git-message").fill("manual authorized commit")
  await commit.locator("#git-commit-button").click()
  await commit.waitFor({ state: "hidden", timeout: 30_000 })
  const manualMessage = "QA-EXTERNAL #comment fix:manual authorized commit #CMBDevClaw"
  assert(
    git(external, ["log", "-1", "--format=%s"]) === manualMessage,
    "授权仓库手动 Commit 使用预选卡号"
  )
  assert(
    git(external, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]) === "tracked.txt" &&
      existsSync(unselected) &&
      existsSync(receipt),
    "手动 Commit 仅提交勾选文件并执行仓库钩子"
  )

  const reject = page.getByRole("dialog").filter({ hasText: "选择要回退的文件" })
  await page.getByRole("button", { name: "全部回退", exact: true }).click()
  await reject.getByText("manual-unselected.txt", { exact: true }).waitFor()
  await reject.getByRole("button", { name: "取消", exact: true }).click()
  assert(existsSync(unselected), "取消回退保留授权仓库文件")
  await page.getByRole("button", { name: "全部回退", exact: true }).click()
  await reject.getByRole("button", { name: "确认回退", exact: true }).click()
  await page.getByText("工作区状态正常", { exact: true }).waitFor()
  assert(
    !existsSync(unselected) && git(external, ["status", "--porcelain"]) === "",
    "确认回退仅移除所选改动"
  )

  const remoteRef = "refs/heads/same-tip-branch"
  const remoteBefore = git(remote, ["rev-parse", remoteRef])
  const push = page.getByRole("button", { name: "Push 推送", exact: true })
  const dialog = page.getByRole("dialog", { name: "Git 推送" })
  await push.click()
  await dialog.getByText(manualMessage, { exact: true }).waitFor()
  await dialog.getByRole("button", { name: "取消", exact: true }).click()
  assert(git(remote, ["rev-parse", remoteRef]) === remoteBefore, "取消 Push 保留远端分支")
  await push.click()
  await dialog.getByText(manualMessage, { exact: true }).waitFor()
  await dialog.getByRole("button", { name: "Push 推送", exact: true }).click()
  await dialog.waitFor({ state: "hidden", timeout: 30_000 })
  assert(
    git(remote, ["rev-parse", remoteRef]) === git(external, ["rev-parse", "HEAD"]),
    "Push 将授权仓库最新提交发布到选中的远端分支"
  )

  const peer = join(dirname(remote), "remote-writer")
  git(dirname(remote), ["clone", "-q", "-b", "same-tip-branch", remote, peer])
  writeFileSync(join(peer, "incoming.txt"), "remote addition\n")
  git(peer, ["add", "incoming.txt"])
  git(peer, [
    "-c",
    "user.name=Remote Writer",
    "-c",
    "user.email=remote@example.invalid",
    "commit",
    "-qm",
    "remote addition"
  ])
  git(peer, ["push", "-q", "origin", remoteRef])
  await page.getByRole("button", { name: "Pull 远端代码", exact: true }).click()
  await page
    .getByText(/拉取成功/)
    .first()
    .waitFor({ timeout: 30_000 })
  assert(
    git(external, ["rev-parse", "HEAD"]) === git(peer, ["rev-parse", "HEAD"]) &&
      readFileSync(join(external, "incoming.txt"), "utf8").trim() === "remote addition",
    "Pull 将远端新增提交与文件拉到授权仓库"
  )

  const incomingFile = join(external, "incoming.txt")
  git(external, ["config", "status.renames", "copies"])
  const copied = join(external, "copied.txt")
  const dialogCopy = join(external, "dialog-copy.txt")
  writeFileSync(copied, readFileSync(incomingFile))
  writeFileSync(dialogCopy, readFileSync(incomingFile))
  writeFileSync(incomingFile, "independent staged edit\n")
  git(external, ["add", "--", "incoming.txt", "copied.txt", "dialog-copy.txt"])
  writeFileSync(incomingFile, "independent working tree edit\n")
  const sourceEditsPreserved = () =>
    git(external, ["show", ":incoming.txt"]) === "independent staged edit" &&
    readFileSync(incomingFile, "utf8").trim() === "independent working tree edit"
  writeFileSync(join(external, "panel-local.tmp"), "ignore this file\n")
  await page.getByRole("button", { name: "刷新", exact: true }).click()
  const copiedDiff = page.getByRole("button", { name: "查看 copied.txt 的 diff", exact: true })
  await copiedDiff.getByText("复制", { exact: true }).first().waitFor()
  await copiedDiff.click()
  await page.getByRole("button", { name: "回退文件", exact: true }).click()
  await page.getByRole("button", { name: "确认回退", exact: true }).click()
  await copiedDiff.waitFor({ state: "hidden" })
  assert(!existsSync(copied), "单独回退移除复制目标")
  assert(sourceEditsPreserved(), "单独回退复制目标保留来源工作区和暂存区修改")
  const dialogCopyDiff = page.getByRole("button", { name: "查看 dialog-copy.txt 的 diff", exact: true })
  await dialogCopyDiff.getByText("复制", { exact: true }).first().waitFor()
  await page.getByRole("button", { name: "全部回退", exact: true }).click()
  await reject.getByRole("checkbox", { name: "全选", exact: true, checked: true }).uncheck()
  await reject.getByRole("checkbox", { name: /dialog-copy\.txt/ }).check()
  await reject.getByRole("button", { name: "确认回退", exact: true }).click()
  await reject.waitFor({ state: "hidden" })
  await dialogCopyDiff.waitFor({ state: "hidden" })
  assert(!existsSync(dialogCopy) && existsSync(join(external, "panel-local.tmp")),
    "回退弹窗仅移除勾选的复制目标")
  assert(sourceEditsPreserved(), "回退弹窗保留复制来源的独立工作区与暂存区修改")
  const incomingDiff = page.getByRole("button", { name: "查看 incoming.txt 的 diff", exact: true })
  await incomingDiff.click()
  await page.getByRole("button", { name: "回退文件", exact: true }).click()
  await page.getByRole("button", { name: "确认回退", exact: true }).click()
  await incomingDiff.waitFor({ state: "hidden" })
  assert(readFileSync(incomingFile, "utf8").trim() === "remote addition", "授权仓库可以单独回退指定文件")
  const localDiff = page.getByRole("button", { name: "查看 panel-local.tmp 的 diff", exact: true })
  await page.getByRole("button", { name: "将 panel-local.tmp 加入 .gitignore", exact: true }).click()
  await localDiff.waitFor({ state: "hidden" })
  assert(git(external, ["check-ignore", "panel-local.tmp"]) === "panel-local.tmp" &&
    existsSync(join(external, "panel-local.tmp")), "忽略规则在授权仓库生效并保留本地文件")
}

async function verifyBatchManualCommit(
  page: Page, workspace: string, external: string, linkedWorktree: string
): Promise<void> {
  const sameName = "batch-shared.txt"
  const linkedHead = git(linkedWorktree, ["rev-parse", "HEAD"])
  const externalHead = git(external, ["rev-parse", "HEAD"])
  writeFileSync(join(workspace, sameName), "workspace selection\n")
  writeFileSync(join(external, sameName), "authorized selection\n")
  // A real failing hook makes only the external checkout fail the first attempt.
  const hooks = join(external, ".git", "batch-hooks")
  mkdirSync(hooks)
  const rejectHook = join(hooks, "pre-commit")
  writeFileSync(rejectHook, "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  git(external, ["config", "core.hooksPath", hooks])

  await page.getByRole("button", { name: "任务提交设置", exact: true }).click()
  await saveExternalAuthorization(page, external, "QA-EXTERNAL")
  await page.getByRole("button", { name: /^操作仓库/ }).click()
  await page.getByRole("dialog").getByRole("button").filter({ hasText: external }).click()
  await page.getByRole("button", { name: `查看 ${sameName} 的 diff`, exact: true }).waitFor()
  await page.getByRole("button", { name: "Commit 提交", exact: true }).click()
  const dialog = page.getByRole("dialog").filter({ hasText: "Git Commit" })
  await dialog.locator("#git-commit-repository").click()
  await page.getByRole("option", { name: "全部仓库", exact: true }).click()
  const workspaceGroup = dialog.getByRole("group", { name: `仓库 ${workspace}`, exact: true })
  const externalGroup = dialog.getByRole("group", { name: `仓库 ${external}`, exact: true })
  const checkbox = (group: typeof workspaceGroup) =>
    group.getByRole("checkbox", { name: `选择文件 ${sameName}`, exact: true })
  await checkbox(workspaceGroup).waitFor()
  await checkbox(externalGroup).waitFor()
  const selectAll = dialog.getByRole("checkbox", { name: "选择全部仓库的文件" })
  await selectAll.check()
  assert(await checkbox(workspaceGroup).isChecked() && await checkbox(externalGroup).isChecked(),
    "全选覆盖两个同名仓库的文件")
  await selectAll.uncheck()
  await checkbox(workspaceGroup).check()
  assert(!await checkbox(externalGroup).isChecked(), "同名文件按仓库独立选择")
  await checkbox(externalGroup).check()
  await dialog.locator("#git-message").fill("manual multi checkout")
  await page.screenshot({ path: join(SCREENSHOT_DIR, "git-panel-multi-commit.png") })
  await dialog.locator("#git-commit-button").click()
  const reload = externalGroup.getByRole("button", { name: "重新加载此仓库" })
  await reload.waitFor({ timeout: 60_000 })
  const workspaceHead = git(workspace, ["rev-parse", "HEAD"])
  assert(git(workspace, ["diff-tree", "--no-commit-id", "--name-only", "-r", workspaceHead]) === sameName &&
    git(workspace, ["show", `HEAD:${sameName}`]) === "workspace selection", "工作区仅提交勾选文件")
  assert(git(external, ["rev-parse", "HEAD"]) === externalHead &&
    readFileSync(join(external, sameName), "utf8") === "authorized selection\n", "失败仓库保留待提交文件")
  unlinkSync(rejectHook)
  await reload.click()
  await checkbox(externalGroup).check()
  await dialog.locator("#git-commit-button").click()
  await externalGroup.getByText(/已提交/).first().waitFor({ timeout: 60_000 })
  assert(git(external, ["rev-parse", "HEAD^"]) === externalHead &&
    git(external, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]) === sameName &&
    git(external, ["show", `HEAD:${sameName}`]) === "authorized selection", "失败仓库重试只生成一个选定文件的提交")
  assert(git(workspace, ["rev-parse", "HEAD"]) === workspaceHead &&
    git(linkedWorktree, ["rev-parse", "HEAD"]) === linkedHead, "重试保留已成功仓库和未选工作树")
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })
  await page.getByRole("button", { name: "QA-EXTERNAL", exact: true }).click()
  const settings = page.getByRole("dialog", { name: "本任务的 Git 提交" })
  await settings.getByRole("button", { name: "撤销授权", exact: true }).click()
  await settings.waitFor({ state: "hidden" })
  log("PASS 全部仓库逐文件提交、部分失败与重试")
}

async function deleteWorkspaceThread(page: Page, threadId: string): Promise<void> {
  await page.evaluate<void, string>(async (id) => {
    await (window as unknown as WindowWithApi).api.threads.delete(id)
  }, threadId)
}

async function main(): Promise<void> {
  if (!existsSync(MAIN_ENTRY)) {
    throw new Error(`No built output at ${MAIN_ENTRY}; run npm run build first`)
  }

  const testRoot = mkdtempSync(join(tmpdir(), "cmb-git-multi-repo-e2e-"))
  const isolatedHome = join(testRoot, "home")
  const appData = join(isolatedHome, "AppData", "Roaming")
  const localAppData = join(isolatedHome, "AppData", "Local")
  const openworkHome = join(testRoot, "cmbcoworkagent-home")
  const electronUserData = join(testRoot, "electron-user-data")
  const workspace = join(testRoot, "workspace")
  const mainRepository = join(workspace, "main")
  const linkedWorktree = join(workspace, "linked")
  const cleanEnv = {
    ...process.env,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    CMB_COWORK_AGENT_HOME: openworkHome,
    CMB_TASK_CARDS_MOCK: "1",
    CMB_E2E_DISABLE_GPU: "1",
    CMB_E2E_ELECTRON_BIN: ELECTRON_BINARY,
    ELECTRON_ENABLE_LOGGING: "1",
    ELECTRON_NO_ATTACH_CONSOLE: "1"
  }
  if (process.platform !== "win32") cleanEnv.HOME = isolatedHome
  delete (cleanEnv as Record<string, string | undefined>).ELECTRON_RUN_AS_NODE

  let app: ElectronApplication | undefined
  let page: Page | undefined
  let threadId: string | undefined
  try {
    mkdirSync(appData, { recursive: true })
    mkdirSync(localAppData, { recursive: true })
    mkdirSync(workspace, { recursive: true })

    mkdirSync(openworkHome, { recursive: true })
    writeFileSync(join(openworkHome, "harness-board-projects.json"), JSON.stringify({
      version: 1,
      projects: [{
        projectId: PROJECT_ID,
        name: "Git E2E project",
        projectCode: "GIT-E2E",
        projectDir: "workspace",
        workspacePath: testRoot,
        lifecycle: { status: "active", createAt: new Date().toISOString() },
        "harness-adapter": { id: "git-e2e", name: "Git E2E", version: "1", type: "plugin" }
      }]
    }))

    writeFileSync(join(openworkHome, "harness-board-features.v2.json"), JSON.stringify({
      version: 2,
      bindings: [{
        projectId: PROJECT_ID,
        featureId: FEATURE_SLUG,
        sessionWorkspace: { source: "directory", path: workspace },
        selectedDeployUnitMappings: [],
        sessionContextInjectionSource: "cmbdevclaw"
      }]
    }))
    const initialCommit = initializeRepository(mainRepository, linkedWorktree)
    log(`Temporary workspace: ${workspace} (${git(testRoot, ["--version"])})`)
    app = await electron.launch({
      executablePath: ELECTRON_LAUNCHER,
      args: [MAIN_ENTRY, `--user-data-dir=${electronUserData}`],
      cwd: PROJECT_ROOT,
      env: cleanEnv,
      timeout: 60_000
    })
    page = await waitForAppPage(app)
    await waitForApi(page)
    threadId = await createWorkspaceThread(page, workspace)
    const projectThreadId = await createWorkspaceThread(page, workspace, PROJECT_THREAD_TITLE, {
      harnessFeature: { projectId: PROJECT_ID, slug: FEATURE_SLUG, source: "autobizdevops" }
    })
    await createWorkspaceThread(page, workspace, PROJECT_LEVEL_TITLE, {
      harnessProjectSession: { projectId: PROJECT_ID, kind: "system-constraints-update" }
    })
    log(`Threads created: chat ${threadId}, project ${projectThreadId}`)

    await runGitPanelCommit(page)

    const linkedStatus = git(linkedWorktree, ["status", "--porcelain"])
    const mainStatus = git(mainRepository, ["status", "--porcelain"])
    const linkedHead = git(linkedWorktree, ["rev-parse", "HEAD"])
    const mainHead = git(mainRepository, ["rev-parse", "HEAD"])
    const linkedSubject = git(linkedWorktree, ["log", "-1", "--pretty=%s"])

    assert(linkedStatus === "", "目标 linked worktree 提交后状态干净")
    assert(mainStatus === "M tracked.txt", "未选择的主仓库改动仍然保留")
    assert(linkedHead !== initialCommit, "linked worktree 分支产生新 commit")
    assert(mainHead === initialCommit, "主仓库分支 HEAD 未被移动")
    assert(linkedSubject === EXPECTED_COMMIT_MESSAGE, "最终 commit message 符合 CMB 规范")
    const outside = join(testRoot, "outside")
    mkdirSync(outside)
    const external = join(outside, "main")
    const remote = join(testRoot, "origin.git")
    git(testRoot, ["clone", "-q", "--bare", "--no-local", mainRepository, remote])
    git(remote, ["update-ref", "refs/heads/same-tip-branch", initialCommit])
    git(testRoot, ["clone", "-q", "--no-local", remote, external])
    git(external, ["checkout", "-q", "-b", EXTERNAL_BRANCH])
    git(external, ["config", "user.name", "Task Commit QA"])
    git(external, ["config", "user.email", "test@example.invalid"])
    await authorizeFromChatSettings(app, page, external)
    await openProjectSession(page)
    await verifyExternalTaskBinding(page, projectThreadId, mainRepository, linkedWorktree, external, remote)
    assert(git(mainRepository, ["rev-parse", "HEAD"]) === mainHead &&
      git(linkedWorktree, ["rev-parse", "HEAD"]) === linkedHead &&
      git(mainRepository, ["diff", "--name-only"]) === "tracked.txt" &&
      existsSync(join(mainRepository, "workspace-only.txt")) && existsSync(join(linkedWorktree, "linked-only.txt")),
      "授权仓库操作保留会话内主仓库和独立工作树的 HEAD 与待提交文件")
    await page.keyboard.press("Escape")
    await verifyBatchManualCommit(page, mainRepository, external, linkedWorktree)
    await page.getByRole("combobox", { name: "工作模式", exact: true }).click()
    await page.getByRole("option", { name: "对话模式", exact: true }).click()
    await openChatSettings(page)
    const chatSettings = page.getByRole("dialog", { name: "本任务的 Git 提交" })
    await chatSettings.getByRole("button", { name: "QA-CHAT", exact: true }).waitFor()
    assert(await chatSettings.getByRole("checkbox", { name: external }).isChecked(),
      "项目会话撤销授权后，原对话的仓库和预选卡号仍保留")
    await chatSettings.getByRole("button", { name: "撤销授权", exact: true }).click()
    await chatSettings.waitFor({ state: "hidden" })
    log("ALL PASS multi-repository Git commit E2E")
  } finally {
    if (app) {
      if (page && threadId) {
        log(`Deleting temporary thread: ${threadId}`)
        await withTimeout(deleteWorkspaceThread(page, threadId), 5_000, "thread cleanup")
          .then(() => log("Temporary thread removed"))
          .catch((cleanupError) => {
            console.warn(`[git-e2e] thread cleanup deferred: ${String(cleanupError)}`)
          })
      }
      const processHandle = (() => {
        try {
          return app.process()
        } catch {
          return undefined
        }
      })()
      log("Closing isolated Electron app")
      await withTimeout(app.close(), 5_000, "Electron close").catch((closeError) => {
        console.warn(`[git-e2e] graceful close failed: ${String(closeError)}`)
      })
      if (processHandle && processHandle.exitCode === null && !processHandle.killed) {
        processHandle.kill()
      }
      log("Electron app closed")
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 500))
    await withTimeout(
      rmAsync(testRoot, {
        recursive: true,
        force: true,
        maxRetries: process.platform === "win32" ? 10 : 2,
        retryDelay: 250
      }),
      5_000,
      "temporary directory cleanup"
    )
      .then(() => log("Temporary data removed"))
      .catch((cleanupError) => {
        console.warn(`[git-e2e] temporary directory cleanup deferred: ${String(cleanupError)}`)
      })
  }
}

main()
  .then(() => process.exit(0))
  .catch((error: Error) => {
    console.error(`\n❌ ${error.stack || error.message}`)
    process.exit(1)
  })
