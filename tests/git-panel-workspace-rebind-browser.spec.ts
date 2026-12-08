import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { build } from "esbuild"
import { chromium } from "playwright"

// Run with npx tsx tests/git-panel-workspace-rebind-browser.spec.ts.
// Set CMB_GIT_PANEL_STATUS_PERF=1 for the 200-row benchmark and point
// CMB_GIT_PANEL_BENCH_CSS at the production renderer's index stylesheet.
async function main(): Promise<void> {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve("."),
      loader: "tsx",
      contents: `
import { createRoot } from "react-dom/client"
import { Toaster } from "sonner"
import { Dialog, DialogContent, DialogTitle } from "./src/renderer/src/components/ui/dialog"
import { GitPanelView } from "./src/renderer/src/components/panels/GitPanelView"
import { runInteractiveGitPush } from "./src/renderer/src/lib/git-push-interaction"
import { GIT_BRANCH_REFRESH_EVENT } from "./src/shared/git-branches"
import { normalizeWorkspaceFilesChangedPayload } from "./src/shared/workspace-files-changed"

const threadId = "same-thread"
const oldWorkspace = "/new-repo "
const newWorkspace = "/new-repo/subdir"
const initialGitContext = { workspacePath: oldWorkspace, isGitRepo: true, branch: "old-main" }
const root = createRoot(document.getElementById("root"))
let workspacePath = oldWorkspace
let branch = "old-main"
let file = "old.txt"
let delayDiff = false
let rejectDiff
let finishNewMeta
let finishPull
let filesChanged
let holdMeta = false
let finishPushMeta
let approval = false
let finishPush
let failExternalPush = true
const cancelledPushes = []
const backgroundAttempts = []
let backgroundEscapes = 0
window.addEventListener("keydown", event => {
  if (event.key === "Escape" && !event.defaultPrevented) backgroundEscapes++
})
let metaReads = 0
let diffReads = 0
let fileDiffReads = 0
let benchmarkFiles
let holdCatalog = false
let failWorkspaceDiff = false
let finishCatalog
let cancelCatalog
let canceledCatalog = false
const externalWrites = []
const localCommitRevisions = []
const localDiscards = []
const authorizedCommitFiles = []
const externalSnapshot = { panelBindingVersion: "auth-v1", panelRevision: "list-head" }
let externalDiffBranch = "ext-reviewed"
const gitRoot = () => workspacePath === newWorkspace ? "/new-repo" : oldWorkspace
const base = { success: true, isGitRepo: true, isWorktree: false, taskId: threadId, hasPendingDiff: true }
window.api = {
  ide: { getSettings: async () => ({}) },
  gitPanel: { getCommitHistory: async () => ({ success: true, records: [] }) },
  taskCards: { list: async () => ({ success: true, cards: [] }) },
  autoCommit: { getWorkspaceCard: async () => ({ cardNumber: "" }), saveWorkspaceCard: async () => {} },
  workspace: {
    rejectWorktreeChanges: async (_thread, files, options) => {
      localDiscards.push([files, options?.panelRevision])
      return options?.panelRevision === "workspace-" + branch
        ? { success: true }
        : { success: false, error: "当前分支已变更，请重新确认回退" }
    },
    getManualCommitFiles: async (_thread, options) => ({
      success: true, files: [{ path: file, status: "modified" }],
      panelRevision: "revision", panelBindingVersion: options.panelRepository ? "auth-v1" : undefined,
      panelCardNumber: "CARD"
    }),
    commitWorktree: async (_thread, _message, _files, options) => {
      if (!options.manualCommitSelection) {
        localCommitRevisions.push(options.panelRevision)
        if (options.panelRepository) authorizedCommitFiles.push(_files)
        if (options.panelRepository && options.panelRevision !== externalSnapshot.panelRevision) {
          return { success: false, error: "当前仓库分支或提交已变更" }
        }
        return { success: true, commitSha: "local" }
      }
      file = "after-multi-commit.txt"
      return { success: true, commitSha: "abc123" }
    },
    listGitPanelRepositories: async () => {
      const entries = [
        { path: workspacePath, branch, source: "workspace" },
        { path: "/workspace-child", branch: "child-main", source: "workspace" },
        { path: "/external", branch: "ext-main", source: "authorized" }
      ]
      if (!holdCatalog) return entries
      return new Promise((resolve, reject) => {
        finishCatalog = () => { holdCatalog = false; cancelCatalog = undefined; resolve(entries) }
        cancelCatalog = () => { canceledCatalog = true; reject(new Error("catalog canceled")) }
      })
    },
    cancelGitPanelReads: async () => cancelCatalog?.(),
    onFilesChanged: (listener) => {
      filesChanged = listener
      return () => { if (filesChanged === listener) filesChanged = undefined }
    },
    getGitPanelMeta: async (_thread, options) => {
      metaReads++
      if (options?.panelRepository && options.worktreePath === "/external") return {
        ...base, ...externalSnapshot, repositoryRoots: ["/external"], worktreeBranch: "ext-main",
        panelRevision: options.includePushability ? "preview-head" : "meta-head",
        pendingCommits: options.includePushability
          ? [{ hash: "1234567", message: "authorized pending commit", date: "" }]
          : []
      }
      const result = { ...base, repositoryRoots: [gitRoot()], worktreeBranch: branch }
      if (holdMeta) {
        holdMeta = false
        return new Promise(resolve => { finishPushMeta = () => resolve({
          ...result, pendingCommits: [{ hash: "abcdef0", message: "pending change", date: "" }]
        }) })
      }
      if (branch !== "new-main") return result
      return new Promise(resolve => { finishNewMeta = () => resolve(result) })
    },
    getGitPanelDiffs: async (_thread, options) => {
      diffReads++
      if (failWorkspaceDiff && !options?.panelRepository) throw new Error("workspace status unavailable")
      if (delayDiff) {
        delayDiff = false
        return new Promise((_, reject) => { rejectDiff = reject })
      }
      return {
        ...base,
        ...(options?.includePanelRevision ? {
          panelRevision: "workspace-" + branch, commitPreviewTarget: { branch }
        } : {}),
        ...(options?.panelRepository ? {
          ...externalSnapshot, commitPreviewTarget: { branch: externalDiffBranch }
        } : {}),
        changedFilesTotal: benchmarkFiles?.length ?? 1,
        repositories: options?.panelRepository
          ? [{ path: options.worktreePath, displayPath: ".", gitRoot: options.worktreePath }]
          : [{ path: workspacePath, displayPath: ".", gitRoot: gitRoot() }],
        files: benchmarkFiles ?? [{
          path: file, status: "modified", additions: 1, deletions: 0,
          ...(options?.panelRepository && externalDiffBranch === "ext-later"
            ? { status: "renamed", previousPath: "later-source.txt", additions: 9 } : {})
        }],
        totals: { fileCount: benchmarkFiles?.length ?? 1, additions: 1, deletions: 0 }
      }
    },
    getGitPanelFileDiff: async (_thread, path) => {
      fileDiffReads++
      return { ...base, file: { path, diff: "@@ -0,0 +1 @@\\n+opened file" } }
    },
    pushWorktree: (_thread, options) => {
      if (options?.worktreePath === "/background") {
        backgroundAttempts.push(options.pushRequest)
        return Promise.resolve(options.pushRequest.retryId === "background-token"
          ? { success: true }
          : { success: false, kind: "auth-required", retryId: "background-token", error: "需要认证" })
      }
      if (options?.panelRepository) {
        externalWrites.push({ action: "push", ...options })
        if (failExternalPush) {
          failExternalPush = false
          return Promise.resolve({ success: false, kind: "auth-failed", error: "远端未接受凭证", retryId: "retry-one" })
        }
        return Promise.resolve({ success: true })
      }
      return new Promise(resolve => { finishPush = (result) => resolve(result || { success: true }) })
    },
    cancelPushWorktree: async (thread, operationId) => {
      cancelledPushes.push({ thread, operationId })
      finishPush({ success: false, kind: "cancelled", error: "已取消推送" })
    },
    pullWorktree: (_thread, options) => {
      if (options?.panelRepository) {
        externalWrites.push({ action: "pull", ...options })
        return Promise.resolve({ success: true })
      }
      return new Promise(resolve => { finishPull = resolve })
    }
  }
}
function render() {
  root.render(<>
    <GitPanelView threadId={threadId} workspacePath={workspacePath} initialGitContext={initialGitContext} />
    <Dialog open={approval} onOpenChange={open => { approval = open; render() }}>
      <DialogContent><DialogTitle>审批</DialogTitle><button>查看审批</button></DialogContent>
    </Dialog>
    <Toaster />
  </>)
}
window.fixture = {
  externalWrites, cancelledPushes, backgroundAttempts, localCommitRevisions, authorizedCommitFiles,
  localDiscards, switchExternally: (next) => { branch = next },
  autoApprovedPush: () => runInteractiveGitPush(
    { threadId, label: "/background", target: { worktreePath: "/background" } },
    { canPrompt: () => false }
  ),
  holdCatalog: () => { holdCatalog = true },
  finishCatalog: () => finishCatalog(),
  catalogWasCanceled: () => canceledCatalog,
  changeExternalFile: () => { file = "after-commit.txt" },
  updateExternalDiff: () => {
    externalDiffBranch = "ext-later"
    externalSnapshot.panelRevision = "later-head"
  },
  failWorkspaceDiff: () => { failWorkspaceDiff = true },
  finishPush: () => finishPush(),
  backgroundEscapes: () => backgroundEscapes,
  holdPushMeta: () => { holdMeta = true },
  finishPushMeta: () => finishPushMeta(),
  showApproval: () => { approval = true; render() },
  delayDiff: () => { delayDiff = true },
  hasPendingDiff: () => Boolean(rejectDiff),
  hasPendingPull: () => Boolean(finishPull),
  rejectOldDiff: () => rejectDiff(new Error("old diff response")),
  finishOldPull: () => finishPull({ success: true, detail: "old pull result" }),
  filesChanged: (path) => {
    const event = { threadIds: [threadId], workspacePath: path, changeType: "meta" }
    filesChanged(path === undefined ? event : normalizeWorkspaceFilesChangedPayload(event))
  },
  hasPendingNewMeta: () => Boolean(finishNewMeta),
  finishNewMeta: () => finishNewMeta(),
  readCounts: () => [metaReads, diffReads],
  fileDiffReads: () => fileDiffReads,
  startListBenchmark: () => {
    benchmarkFiles = Array.from({ length: 200 }, (_, i) => ({
      path: "bulk-" + i + ".txt", status: "modified", xy: i % 2 ? " M" : "MM",
      additions: 1, deletions: 0, diffLoaded: false
    }))
  },
  mount: render,
  unmount: () => root.render(null),
  changeWorkspace: () => {
    workspacePath = newWorkspace
    branch = "new-main"
    file = "new.txt"
    render()
  },
  checkout: () => {
    branch = "new-topic"
    file = "topic.txt"
    window.dispatchEvent(new CustomEvent(GIT_BRANCH_REFRESH_EVENT, {
      detail: { workspacePath, repositoryPath: workspacePath, gitRoot: gitRoot(), branch }
    }))
  }
}
render()
`
    },
    alias: { "@": resolve("src/renderer/src") },
    bundle: true,
    write: false,
    jsx: "automatic",
    define: {
      "process.env.NODE_ENV": '"production"',
      "import.meta.env.VITE_MMJ_CDN_URL": "undefined"
    }
  })
  const browser = await chromium.launch({
    headless: true,
    ...(existsSync(chromium.executablePath()) ? {} : { channel: "chrome" })
  })
  try {
    const page = await browser.newPage()
    const pageErrors: Error[] = []
    page.on("pageerror", (error) => pageErrors.push(error))
    page.setDefaultTimeout(4000)
    await page.route("http://localhost/fixture", (route) =>
      route.fulfill({ contentType: "text/html", body: '<main id="root"></main>' }))
    await page.goto("http://localhost/fixture")
    await page.addStyleTag({ content: `
      [popover="manual"]:popover-open { inset: 0; margin: 0; width: 100%; height: 100%; max-width: none; display: grid; place-items: center; padding: 0 }
    ` })
    await page.addScriptTag({ content: outputFiles[0].text })

    const oldFile = page.getByRole("button", { name: "查看 old.txt 的 diff" })
    const newFile = page.getByRole("button", { name: "查看 new.txt 的 diff" })
    await oldFile.waitFor()
    if (process.env.CMB_GIT_PANEL_STATUS_PERF === "1") {
      if (process.env.CMB_GIT_PANEL_BENCH_CSS) {
        await page.addStyleTag({ path: process.env.CMB_GIT_PANEL_BENCH_CSS })
      }
      await page.evaluate("window.fixture.startListBenchmark()")
      const samples = []
      for (let round = 0; round < 12; round++) {
        await page.evaluate("window.fixture.unmount()")
        await page.waitForFunction(() => !document.querySelector('button[aria-label^="查看 "]'))
        const sample = await page.evaluate(async () => {
          const { fixture } = window as Window & {
            fixture: { mount(): void; readCounts(): number[]; fileDiffReads(): number }
          }
          const before = fixture.readCounts()
          const start = performance.now()
          fixture.mount()
          const rows = await new Promise<NodeListOf<HTMLElement>>((resolveRows, reject) => {
            const timeout = setTimeout(() => {
              observer.disconnect()
              reject(new Error("200 Git rows did not render within five seconds"))
            }, 5000)
            const observer = new MutationObserver(() => {
              const files = document.querySelectorAll<HTMLElement>('button[aria-label^="查看 bulk-"]')
              if (files.length !== 200) return
              clearTimeout(timeout)
              observer.disconnect()
              resolveRows(files)
            })
            observer.observe(document.body, { childList: true, subtree: true })
          })
          // Include style calculation and layout for the complete list.
          const height = rows[rows.length - 1].getBoundingClientRect().height
          return {
            ms: Math.round(performance.now() - start), height,
            requests: fixture.readCounts().map((count, index) => count - before[index]),
            details: fixture.fileDiffReads()
          }
        })
        assert.ok(sample.height > 0)
        assert.deepEqual(sample.requests, [1, 1])
        assert.equal(sample.details, 0)
        samples.push(sample.ms)
      }
      console.log("GIT_PANEL_RENDER_PERF", JSON.stringify(samples))
      return
    }
    assert.deepEqual(await page.evaluate("window.fixture.readCounts()"), [1, 1])
    assert.equal(await page.evaluate("window.fixture.fileDiffReads()"), 0)
    await oldFile.click()
    await page.getByText("opened file", { exact: true }).waitFor()
    assert.equal(await page.evaluate("window.fixture.fileDiffReads()"), 1)
    await oldFile.click()
    const pushTrigger = page.getByRole("button", { name: "Push 推送", exact: true })
    const dialog = page.getByRole("dialog", { name: "Git 推送" })
    const push = dialog.getByRole("button", { name: "Push 推送" })
    const cancel = dialog.getByRole("button", { name: "取消" })
    const close = dialog.getByRole("button", { name: "Close" })
    const focused = (element: typeof push) => element.evaluate(node => node === document.activeElement)

    await page.evaluate("window.fixture.holdPushMeta()")
    await pushTrigger.click()
    await dialog.waitFor()
    assert.ok(await push.isDisabled())
    assert.ok(await focused(cancel))
    await page.keyboard.press("Shift+Tab")
    assert.ok(await focused(close))
    await page.keyboard.press("Tab")
    assert.ok(await focused(cancel))
    await page.evaluate("window.fixture.finishPushMeta()")
    await dialog.getByText("pending change").waitFor()
    assert.ok(await focused(cancel))
    await page.keyboard.press("Shift+Tab")
    assert.ok(await focused(push))
    await page.evaluate("window.fixture.showApproval()")
    await page.getByRole("dialog", { name: "审批" }).waitFor()
    await page.waitForFunction(() => document.activeElement?.textContent === "查看审批")
    await page.keyboard.press("Escape")
    await dialog.waitFor()
    assert.ok(await focused(push))
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Push 推送")

    await pushTrigger.press("Enter")
    await dialog.getByText("没有可 Push 的 commit").waitFor()
    assert.ok(await push.isDisabled())
    await cancel.press("Enter")
    await dialog.waitFor({ state: "hidden" })
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Push 推送")
    await pushTrigger.click()
    await close.click()
    await dialog.waitFor({ state: "hidden" })
    await pushTrigger.click()
    await dialog.waitFor()
    await page.mouse.click(2, 2)
    await dialog.waitFor({ state: "hidden" })
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Push 推送")
    await page.evaluate("window.fixture.holdPushMeta()")
    await pushTrigger.click()
    await dialog.waitFor()
    await page.evaluate("window.fixture.finishPushMeta()")
    await push.click()
    await dialog.getByText(/推送中/).waitFor()
    const escapes = await page.evaluate("window.fixture.backgroundEscapes()")
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    assert.equal(await page.evaluate("window.fixture.backgroundEscapes()"), escapes)
    assert.equal(await page.evaluate("window.fixture.cancelledPushes.length"), 0)
    await page.locator("[data-sonner-toast]").getByRole("button", { name: "取消推送" }).click()
    await page.waitForFunction("window.fixture.cancelledPushes.length === 1")
    await page.evaluate("window.fixture.holdPushMeta()")
    await pushTrigger.click()
    await dialog.waitFor()
    await page.evaluate("window.fixture.finishPushMeta()")
    await dialog.getByRole("button", { name: "在交互终端推送" }).click()
    await dialog.getByRole("button", { name: "取消推送" }).click()
    await page.waitForFunction("window.fixture.cancelledPushes.length === 2")
    await dialog.getByRole("button", { name: "取消", exact: true }).click()
    await page.getByRole("button", { name: "Pull 远端代码" }).click()
    await page.waitForFunction("window.fixture.hasPendingPull()")
    await page.evaluate("window.fixture.delayDiff()")
    await page.getByRole("button", { name: "刷新", exact: true }).click()
    await page.waitForFunction("window.fixture.hasPendingDiff()")

    await page.evaluate("window.fixture.changeWorkspace()")
    await page.waitForFunction("window.fixture.hasPendingNewMeta()")
    assert.equal(await page.getByText("分支 old-main", { exact: true }).count(), 0)
    assert.equal(await oldFile.count(), 0)
    await page.evaluate("window.fixture.finishNewMeta()")
    await newFile.waitFor()
    await page.getByText("分支 new-main", { exact: true }).waitFor()

    const counts = await page.evaluate("window.fixture.readCounts()")
    await page.evaluate("window.fixture.rejectOldDiff(); window.fixture.finishOldPull()")
    const toast = page.locator("[data-sonner-toast]").filter({ hasText: "old pull result" })
    await toast.waitFor()
    assert.match(await toast.innerText(), /后台 Git 操作（\/new-repo ）/)
    assert.equal(await page.getByText("old diff response").count(), 0)

    await page.evaluate("window.fixture.filesChanged('/new-repo ')")
    await page.waitForTimeout(250)
    assert.deepEqual(await page.evaluate("window.fixture.readCounts()"), counts)

    const waitForFileRefresh = (before: number[]) =>
      page.waitForFunction((previous) => {
        const { fixture } = window as Window & { fixture: { readCounts: () => number[] } }
        return fixture.readCounts().every((count, index) => count > previous[index])
      }, before)

    await page.evaluate("window.fixture.filesChanged('/new-repo')")
    await waitForFileRefresh(counts)
    const newCounts = await page.evaluate("window.fixture.readCounts()")
    await page.evaluate("window.fixture.filesChanged()")
    await waitForFileRefresh(newCounts)

    // A subdirectory watcher may never publish the Git root's HEAD change.
    await page.evaluate("window.fixture.checkout()")
    await page.getByText("分支 new-topic", { exact: true }).waitFor()
    await page.getByRole("button", { name: "查看 topic.txt 的 diff" }).waitFor()
    assert.equal(await newFile.count(), 0)
    await page.getByRole("checkbox", { name: "选择文件 topic.txt", exact: true }).check()
    await page.getByRole("button", { name: "Commit 提交", exact: true }).click()
    await page.getByRole("button", { name: "选择任务卡片" }).click()
    await page.getByPlaceholder("手动输入卡号").fill("CARD")
    await page.keyboard.press("Escape")
    await page.locator("#git-message").fill("verify checkout")
    await page.locator("#git-commit-button").click()
    await page.waitForFunction("window.fixture.localCommitRevisions.length === 1")
    assert.deepEqual(await page.evaluate("window.fixture.localCommitRevisions"), ["workspace-new-topic"])
    // External Git clients do not dispatch the app's checkout event.
    const topic = page.getByRole("button", { name: "查看 topic.txt 的 diff" })
    await topic.click()
    await page.getByRole("button", { name: "回退文件", exact: true }).click()
    await page.evaluate("window.fixture.switchExternally('other-at-same-tip')")
    await page.getByRole("button", { name: "确认回退", exact: true }).click()
    await page.waitForFunction("window.fixture.localDiscards.length === 1")
    await page.evaluate("window.fixture.switchExternally('new-topic')")
    await page.locator("#git-reject-all-button").click()
    const discard = page.getByRole("dialog").getByRole("button", { name: "确认回退" })
    await discard.click({ trial: true })
    await page.evaluate("window.fixture.switchExternally('other-at-same-tip')")
    await discard.click()
    await page.waitForFunction("window.fixture.localDiscards.length === 2")
    assert.deepEqual(await page.evaluate("window.fixture.localDiscards"), [
      [["topic.txt"], "workspace-new-topic"], [["topic.txt"], "workspace-new-topic"]
    ])
    await page.keyboard.press("Escape")
    await page.evaluate("window.fixture.switchExternally('new-topic')")
    await page.evaluate("window.fixture.holdCatalog()")
    await page.getByRole("button", { name: /^操作仓库/ }).click()
    await page.getByTitle("/external", { exact: true }).click()
    await page.getByText("分支 ext-main", { exact: true }).waitFor()
    assert.equal(await page.evaluate("window.fixture.catalogWasCanceled()"), false)
    await page.evaluate("window.fixture.finishCatalog()")
    await page.getByText("分支 ext-main", { exact: true }).waitFor()
    await page.evaluate("window.fixture.changeExternalFile(); window.fixture.filesChanged('/external')")
    await page.getByRole("button", { name: "查看 after-commit.txt 的 diff" }).waitFor()
    assert.equal(await page.getByRole("button", { name: "查看 topic.txt 的 diff" }).count(), 0)
    await page.getByRole("checkbox", { name: "选择文件 after-commit.txt", exact: true }).check()
    await page.getByRole("button", { name: "Commit 提交", exact: true }).click()
    const reviewedBranch = page.getByRole("dialog").getByTitle("ext-reviewed", { exact: true })
    await reviewedBranch.waitFor()
    const beforeDialogRefresh = await page.evaluate<number[]>("window.fixture.readCounts()")
    await page.evaluate("window.fixture.updateExternalDiff(); window.fixture.filesChanged('/external')")
    await waitForFileRefresh(beforeDialogRefresh)
    assert.ok(await reviewedBranch.isVisible())
    assert.ok(await page.getByRole("dialog").getByText("+1", { exact: true }).isVisible())
    await page.getByRole("button", { name: "选择任务卡片" }).click()
    await page.getByPlaceholder("手动输入卡号").fill("CARD")
    await page.keyboard.press("Escape")
    await page.locator("#git-message").fill("verify authorized branch")
    await page.locator("#git-commit-button").click()
    await page.waitForFunction("window.fixture.localCommitRevisions.length === 2")
    assert.deepEqual(await page.evaluate("window.fixture.localCommitRevisions"), ["workspace-new-topic", "list-head"])
    assert.deepEqual(await page.evaluate("window.fixture.authorizedCommitFiles"), [["after-commit.txt"]])
    await page.getByText("当前仓库分支或提交已变更", { exact: true }).first().waitFor()
    await page.keyboard.press("Escape")
    // An external repo has no task-workspace watcher to report a completed commit.
    await page.getByRole("button", { name: "Commit 提交" }).click()
    await page.locator("#git-commit-repository").click()
    await page.getByRole("option", { name: "全部仓库" }).click()
    const allRepos = page.getByRole("dialog", { name: "全部仓库提交" })
    await allRepos.getByRole("group", { name: "仓库 /external" })
      .getByRole("checkbox", { name: "选择文件 after-commit.txt" }).check()
    await allRepos.getByPlaceholder("请输入本次修改说明").fill("refresh committed files")
    await allRepos.locator("#git-commit-button").click()
    await allRepos.getByText("已完成本次提交（1 个仓库）").waitFor()
    await page.keyboard.press("Escape")
    await page.getByRole("button", { name: "查看 after-multi-commit.txt 的 diff" }).waitFor()
    await pushTrigger.click()
    await dialog.getByText("authorized pending commit").waitFor()
    await push.click()
    const recovery = page.getByRole("dialog", { name: "恢复 Git 推送" })
    await recovery.getByText(/远端未接受凭证/).waitFor()
    await recovery.getByRole("button", { name: "使用系统登录并重试推送" }).click()
    await dialog.waitFor({ state: "hidden" })
    await page.getByRole("button", { name: "Pull 远端代码" }).click()
    const writes = await page.evaluate<Array<{
      action: string
      worktreePath: string
      panelRepository: boolean
      panelBindingVersion: string
      panelRevision: string
      pushRequest?: { operationId: string; retryId?: string; mode?: string }
    }>>("window.fixture.externalWrites")
    assert.ok(writes[0].pushRequest && writes[1].pushRequest)
    assert.match(writes[0].pushRequest.operationId, /^[a-f0-9-]{36}$/)
    assert.equal(writes[0].pushRequest.operationId, writes[1].pushRequest.operationId)
    assert.equal(writes[1].pushRequest.retryId, "retry-one")
    assert.equal(writes[1].pushRequest.mode, "system")
    assert.deepEqual(writes.map(({ action, worktreePath, panelRepository, panelBindingVersion,
      panelRevision }) => ({ action, worktreePath, panelRepository, panelBindingVersion, panelRevision })), [
      { action: "push", worktreePath: "/external", panelRepository: true,
        panelBindingVersion: "auth-v1", panelRevision: "preview-head" },
      { action: "push", worktreePath: "/external", panelRepository: true,
        panelBindingVersion: "auth-v1", panelRevision: "preview-head" },
      { action: "pull", worktreePath: "/external", panelRepository: true,
        panelBindingVersion: "auth-v1", panelRevision: "meta-head" }
    ])
    await page.evaluate("window.fixture.autoApprovedPush()")
    assert.equal(await recovery.count(), 0)
    assert.equal(await page.evaluate("window.fixture.backgroundAttempts.length"), 1)
    const background = page.locator("[data-sonner-toast]").filter({ hasText: "/background" })
    await background.getByRole("button", { name: "处理推送" }).click()
    await recovery.getByText("HTTPS 密码或访问令牌").click()
    await recovery.getByRole("button", { name: "本次跳过凭证助手，在终端输入" }).click()
    await page.waitForFunction("window.fixture.backgroundAttempts.length === 2")
    assert.equal(await page.evaluate("window.fixture.backgroundAttempts[1].mode"), "terminal-basic")
    await page.evaluate("window.fixture.failWorkspaceDiff()")
    await page.getByRole("button", { name: /^操作仓库/ }).click()
    await page.getByTitle("/workspace-child", { exact: true }).click()
    await page.getByText("workspace status unavailable", { exact: false }).first().waitFor()
    assert.equal(await page.getByRole("button", { name: "Pull 远端代码" }).isDisabled(), true)
    assert.deepEqual(pageErrors, [])
  } finally {
    await browser.close()
  }
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
