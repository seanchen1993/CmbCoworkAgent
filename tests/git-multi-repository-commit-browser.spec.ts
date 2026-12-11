import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { build } from "esbuild"
import { chromium } from "playwright"

async function main(): Promise<void> {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve("."),
      loader: "tsx",
      contents: `
import { useState } from "react"
import { createRoot } from "react-dom/client"
import { GitMultiRepositoryCommitDialog } from "./src/renderer/src/components/panels/GitMultiRepositoryCommitDialog"
import { GitPanelRepositoryPicker } from "./src/renderer/src/components/panels/GitPanelRepositoryPicker"
const workspace = { path: "/repo", branch: "main", source: "workspace" }
const external = { path: "/outside", branch: "review", source: "authorized" }
const untouched = { path: "/untouched", branch: "main", source: "workspace" }
const state = window.fixture = { writes: [], hold: false, fail: true, reads: {}, refreshes: 0 }
let started = performance.now()
const observer = new MutationObserver(() => {
  const rows = document.querySelectorAll('[role="group"][aria-label="仓库 /repo"] input[aria-label^="选择文件 "]')
  if (rows.length !== 50) return
  rows[49].getBoundingClientRect()
  state.firstLayoutMs = Math.round(performance.now() - started)
  observer.disconnect()
})
observer.observe(document.body, { childList: true, subtree: true })
window.api = {
  taskCards: { list: async () => ({ success: true, cards: [] }) },
  gitPanel: { getCommitHistory: async () => ({ success: true, records: [] }) },
  workspace: {
    onFilesChanged: listener => { state.notify = () => listener({threadIds:["t"]}); return () => {} },
    getGitPanelFileDiff: async (_thread, path, options) => {
      state.diff = { path, options }
      state.diffCount = (state.diffCount || 0) + 1
      await new Promise(resolve => { state.finishDiff = resolve })
      if (state.showDetail) return { taskId: "t", success: true, file: { path, diff: "" } }
      return { taskId: "t", success: false, error: "stale detail from revoked repo" }
    },
    getManualCommitFiles: async (_thread, options) => {
      const key = options.worktreePath
      state.reads[key] = (state.reads[key] ?? 0) + 1
      if (state.deferScan && key === "/outside") await new Promise(resolve => { state.finishScan = resolve })
      const common = [{ path: "same.txt", xy: " M", status: "modified" }]
      const files = key === "/repo" ? [...common, ...Array.from({length: 9999}, (_, i) => ({
        path: "large/file-" + i + ".ts", status: "modified", xy: " M"
      }))] : [...common, ...(state.reads[key] > 1 ? [{ path: "appeared.txt", xy: "??", status: "untracked" }] : [])]
      return { success: true, files, branch: key === "/repo" ? "main" : "review",
        panelCardNumber: key === "/outside" ? (state.card || "CARD-A") : undefined,
        panelRevision: window.panelFixture ? "stable-branch-head" : "rev-" + state.reads[key], panelBindingVersion: key === "/repo" ? undefined : "v" }
    },
    commitWorktree: async (_thread, message, files, options) => {
      state.writes.push({message, files, options})
      if (state.hold && options.worktreePath === "/repo") await new Promise(resolve => { state.release = resolve })
      if (options.worktreePath === "/outside" && state.fail) {
        state.fail = false
        return { success: false, error: "hook rejected selection" }
      }
      return { success: true, commitSha: options.worktreePath === "/repo" ? "abc000111222333" : "def333444555666" }
    }
  }
}
function Harness() {
  const [revision, setRevision] = useState(0)
  const [overview, setOverview] = useState(false)
  const [revoked, setRevoked] = useState(false)
  state.revoke = () => { setRevoked(true); setRevision(n => n + 1) }
  state.rebind = () => { state.card = "CARD-B"; setRevision(n => n + 1) }
  const catalog = revoked ? [workspace] : window.panelFixture === "authorized" ? [external] : [workspace, external]
  const picker = <GitPanelRepositoryPicker repositories={catalog} selected={overview ? null : external}
    onOpen={() => {}} allSelected={overview} onSelectAll={() => { started = performance.now(); setOverview(true) }} onSelect={() => setOverview(false)} />
  if (window.panelFixture && !overview) return picker
  return <GitMultiRepositoryCommitDialog threadId="t" workspacePath={null}
    catalog={window.panelFixture ? catalog : revision ? [workspace, untouched] : [workspace, external, untouched]} bindingRevision={revision}
    panelPicker={window.panelFixture ? picker : undefined}
    initialDraft={{cardNumber:window.panelFixture ? "" : "CARD",commitMessage:"message",commitType:"fix",history:[]}}
    onCommitted={() => { state.refreshes++ }} onClose={() => {}} />
}
createRoot(document.getElementById("root")).render(<Harness />)
`
    },
    alias: { "@": resolve("src/renderer/src") },
    bundle: true,
    write: false,
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' }
  })
  const browser = await chromium.launch({
    headless: true,
    ...(existsSync(chromium.executablePath()) ? {} : { channel: "chrome" })
  })
  try {
    const samples: number[] = []
    const repetitions = process.env.CMB_GIT_PANEL_STATUS_PERF === "1" ? 4 : 1
    for (let repetition = 0; repetition < repetitions; repetition++) {
      for (const mode of ["retry", "revoke", "all"]) {
        const page = await browser.newPage()
        try {
          page.setDefaultTimeout(10000)
          await page.setContent('<main id="root"></main>')
          if (process.env.CMB_GIT_PANEL_BENCH_CSS)
            await page.addStyleTag({ path: process.env.CMB_GIT_PANEL_BENCH_CSS })
          await page.addScriptTag({ content: outputFiles[0].text })
          const workspace = page.getByRole("group", { name: "仓库 /repo", exact: true })
          const external = page.getByRole("group", { name: "仓库 /outside", exact: true })
          const global = page.getByRole("checkbox", { name: "选择全部仓库的文件" })
          await workspace.getByRole("checkbox", { name: "选择文件 same.txt" }).waitFor()
          samples.push(await page.evaluate("window.fixture.firstLayoutMs"))
          assert.equal(await workspace.getByRole("checkbox", { name: /^选择文件 / }).count(), 50)
          await workspace.getByRole("textbox", { name: "筛选此仓库文件" }).fill("file-9998")
          await workspace
            .getByRole("checkbox", { name: "选择文件 large/file-9998.ts", exact: true })
            .waitFor()
          assert.equal(await workspace.getByRole("checkbox", { name: /^选择文件 / }).count(), 1)
          await workspace.getByRole("textbox", { name: "筛选此仓库文件" }).fill("")
          await global.check()
          await workspace.getByText("已选 10000/10000", { exact: true }).waitFor()
          await global.uncheck()
          const groupFile = { name: "选择文件 same.txt", exact: true }
          await workspace.getByRole("checkbox", groupFile).check()
          await external.getByRole("checkbox", groupFile).check()
          if (mode === "revoke") await page.evaluate("window.fixture.hold = true")
          if (mode === "all") await page.evaluate("window.fixture.fail = false")
          await page.locator("#git-commit-button").click()
          if (mode === "all") {
            await page.getByText("已完成本次提交（2 个仓库）", { exact: true }).waitFor()
            assert.equal(await page.evaluate("window.fixture.refreshes"), 1)
            assert.equal(await page.evaluate("window.fixture.writes.length"), 2)
          } else if (mode === "revoke") {
            await page.waitForFunction("!!window.fixture.release")
            await page.evaluate("window.fixture.revoke()")
            await external.waitFor({ state: "hidden" })
            await page.evaluate("window.fixture.release()")
            await workspace.getByText("已提交 abc000111222", { exact: true }).waitFor()
            await external.waitFor({ state: "hidden" })
            await page
              .getByText("/outside — 仓库或授权已变化，尚未提交，请重新确认。", { exact: true })
              .waitFor()
            assert.equal(await page.evaluate("window.fixture.writes.length"), 1)
          } else {
            await external.getByText("hook rejected selection", { exact: true }).waitFor()
            await workspace.getByText("已提交 abc000111222", { exact: true }).waitFor()
            await external.getByRole("button", { name: "重新加载此仓库" }).click()
            await external.getByRole("checkbox", { name: "选择文件 appeared.txt" }).waitFor()
            assert.equal(await external.getByRole("checkbox", groupFile).isChecked(), true)
            assert.equal(
              await external.getByRole("checkbox", { name: "选择文件 appeared.txt" }).isChecked(),
              false
            )
            await page.locator("#git-commit-button").click()
            await external.getByText("已提交 def333444555", { exact: true }).waitFor()
            await page.getByText("已完成本次提交（2 个仓库）", { exact: true }).waitFor()
            assert.equal(await page.locator("#git-commit-button").count(), 0)
            const writes = await page.evaluate("window.fixture.writes")
            assert.deepEqual(
              writes.map((w) => [w.options.worktreePath, w.files, w.options.panelRevision]),
              [
                ["/repo", ["same.txt"], "rev-1"],
                ["/outside", ["same.txt"], "rev-1"],
                ["/outside", ["same.txt"], "rev-2"]
              ]
            )
            assert(
              writes.every(
                (w) =>
                  w.message === "CARD #comment fix:message #CMBDevClaw" &&
                  w.options.manualCommitSelection
              )
            )
            assert.equal(writes[1].options.panelBindingVersion, "v")
            assert.equal(writes[1].options.panelRepository, true)
          }
        } finally {
          await page.close()
        }
      }
    }
    if (repetitions > 1) console.log("MANUAL_COMMIT_LAYOUT_10000", JSON.stringify(samples))
    const panelSamples: number[] = []
    for (const fixture of [...Array<string>(repetitions).fill("mixed"), "authorized"]) {
      const page = await browser.newPage()
      try {
        await page.setContent('<main id="root"></main>')
        if (process.env.CMB_GIT_PANEL_BENCH_CSS)
          await page.addStyleTag({ path: process.env.CMB_GIT_PANEL_BENCH_CSS })
        await page.evaluate((mode) => {
          Object.assign(window, { panelFixture: mode })
        }, fixture)
        await page.addScriptTag({ content: outputFiles[0].text })
        await page.getByRole("button", { name: /^操作仓库/ }).click()
        await page.getByRole("button", { name: "全部仓库", exact: true }).click()
        if (fixture === "mixed") {
          await page.waitForFunction("Number.isFinite(window.fixture.firstLayoutMs)")
          panelSamples.push(await page.evaluate("window.fixture.firstLayoutMs"))
          const workspace = page.getByRole("group", { name: "仓库 /repo", exact: true })
          assert.equal(await workspace.getByRole("checkbox", { name: /^选择文件 / }).count(), 50)
        }
        const external = page.getByRole("group", { name: "仓库 /outside", exact: true })
        await external.getByRole("checkbox", { name: "选择文件 same.txt" }).waitFor()
        await page.evaluate("window.fixture.deferScan = true")
        await page.getByRole("button", { name: "刷新", exact: true }).click()
        await page.waitForFunction("!!window.fixture.finishScan")
        await external.getByRole("checkbox", { name: "选择文件 same.txt" }).check()
        await page.evaluate("window.fixture.notify()")
        await page.waitForTimeout(300)
        assert.equal(await page.evaluate("window.fixture.reads['/outside']"), 2)
        assert(await external.getByRole("checkbox", { name: "选择文件 same.txt" }).isChecked())
        await page.evaluate("window.fixture.deferScan = false; window.fixture.finishScan()")
        await page.waitForFunction("window.fixture.reads['/outside'] >= 3")
        await external.getByRole("checkbox", { name: "选择文件 appeared.txt" }).waitFor()
        assert(await external.getByRole("checkbox", { name: "选择文件 same.txt" }).isChecked())
        assert(
          !(await external.getByRole("checkbox", { name: "选择文件 appeared.txt" }).isChecked())
        )
        await page.evaluate("window.fixture.rebind()")
        await external.getByRole("checkbox", { name: "选择文件 same.txt" }).waitFor()
        await page.getByRole("button", { name: "Commit", exact: true }).click()
        await page.getByRole("dialog").getByText("CARD-B", { exact: true }).first().waitFor()
        await page.keyboard.press("Escape")
        await external.getByRole("button", { name: "查看 same.txt 的 diff" }).click()
        await page.waitForFunction("!!window.fixture.finishDiff")
        const request = await page.evaluate("window.fixture.diff")
        assert.equal(request.options.worktreePath, "/outside")
        assert.equal(request.options.panelBindingVersion, "v")
        for (let index = 0; index < 3; index++) {
          const before = await page.evaluate("window.fixture.reads['/outside']")
          await page.evaluate("window.fixture.notify()")
          await page.waitForFunction(`window.fixture.reads['/outside'] > ${Number(before)}`)
        }
        assert.equal(await page.evaluate("window.fixture.diffCount"), 1)
        await page.evaluate("window.fixture.showDetail = true; window.fixture.finishDiff()")
        const preview = page.getByRole("region", { name: "文件差异预览", exact: true })
        await preview.getByText("无文本差异", { exact: true }).waitFor()
        assert.equal(await external.getByText("无文本差异", { exact: true }).count(), 0)
        await page.waitForFunction("window.fixture.diffCount === 2")
        await page.evaluate("window.fixture.showDetail = false")
        await page.evaluate("window.fixture.revoke()")
        await external.waitFor({ state: "hidden" })
        await preview.getByText("查看文件变更", { exact: true }).waitFor()
        await page.evaluate("window.fixture.finishDiff()")
        assert.equal(await page.getByText("stale detail from revoked repo").count(), 0)
      } finally {
        await page.close()
      }
    }
    if (repetitions > 1) console.log("ALL_REPOSITORIES_LAYOUT_10000", JSON.stringify(panelSamples))
  } finally {
    await browser.close()
  }
  console.log("PASS multi-repository commit selection, bounded DOM, revision change and retry")
}
void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
