import { DatabaseSync } from "node:sqlite"
/** Real Electron shell, React, preload, and main IPC smoke for chat sidebar and stale action guards. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { _electron, type ElectronApplication, type Page } from "playwright"

const root = resolve(__dirname, "..")
const requireLocal = createRequire(join(root, "package.json"))
const binary = requireLocal("electron") as string
const isolated = mkdtempSync(join(tmpdir(), "cmb-chat-sidebar-e2e-"))

const pass = (label: string): void => {
  console.log(`PASS ${label}`)
}

async function main(): Promise<void> {
  let app: ElectronApplication | undefined
  let page: Page | undefined
  const errors: string[] = []

  try {
    const dataRoot = join(isolated, "data")
    mkdirSync(dataRoot, { recursive: true })
    writeFileSync(
      join(dataRoot, "userinfo-models.json"),
      JSON.stringify({
        sapId: "12345678",
        ystId: "project-mode-fixture",
        userName: "Project Mode Fixture",
        originOrgId: "",
        orgName: "",
        pathName: "",
        originPathId: "",
        ystRefreshToken: "",
        ystCode: "",
        ystAccessToken: ""
      })
    )

    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key, value]) =>
          value && /^(path|systemroot|windir|comspec|pathext|display|lang|tmpdir)$/i.test(key)
      )
    ) as Record<string, string>
    Object.assign(env, {
      CMB_COWORK_AGENT_HOME: dataRoot,
      CMB_TASK_CARDS_MOCK: "1",
      CMB_E2E_DISABLE_GPU: "1",
      CMB_E2E_ELECTRON_BIN: binary,
      HTTP_PROXY: "http://127.0.0.1:9",
      HTTPS_PROXY: "http://127.0.0.1:9",
      NO_PROXY: "127.0.0.1,localhost"
    })

    app = await _electron.launch({
      executablePath:
        process.platform === "win32" ? join(root, "tests/support/electron-launcher.cmd") : binary,
      args: [join(root, "out/main/index.js"), `--user-data-dir=${join(isolated, "electron")}`],
      cwd: root,
      env,
      timeout: 60_000
    })

    await app.evaluate((_electron, sandboxHome) => {
      process.env.HOME = sandboxHome
    }, isolated)
    await app.evaluate("globalThis.__name = (value) => value")

    page = await app.firstWindow()
    page.setDefaultTimeout(15_000)
    page.on("pageerror", (error) => errors.push(error.message))

    await app.evaluate(({ ipcMain }) => {
      for (const channel of ["open-login-page", "open-login-window"]) {
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, () => undefined)
      }
      ipcMain.removeHandler("dashboard:isAllowed")
      ipcMain.handle("dashboard:isAllowed", () => true)
      ipcMain.removeHandler("featureGates:isEnabled")
      ipcMain.handle("featureGates:isEnabled", () => ({
        enabled: true,
        reason: "project-mode-e2e-fixture"
      }))
    })

    await page.addInitScript("window.__name = (value) => value")
    await page.route("**/cowork/login-info", async (route) => {
      const user = await page!.evaluate(() => window.api.models.getUserInfo())
      await route.fulfill({ json: { returnCode: "SUC0000", body: user } })
    })

    await page.getByRole("button", { name: "自定义设置", exact: true }).waitFor()
    await page.evaluate(async () => {
      const guides = [
        { guideId: "project-mode-getting-started", revision: 1, maxShowCount: 3 },
        { guideId: "workspace-project-binding", revision: 1, maxShowCount: 1 }
      ]
      for (const guide of guides) {
        await window.api.uiGuides.getState(guide)
        await window.api.uiGuides.acknowledge(guide)
      }
    })
    const older = await page.evaluate(
      async () => (await window.api.threads.create({ title: "未置顶的旧会话" })).thread_id
    )
    const first = await page.evaluate(async () => {
      const api = window.api.threads
      const a = await api.create({ title: "联调计划" })
      const b = await api.create({ title: "接口复核" })
      return [a.thread_id, b.thread_id]
    })
    await app.evaluate(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send("threads:changed")
    })
    const row = (id: string) => page!.locator(`[data-sidebar-thread-id="${id}"]:visible`)
    const pinned = page.locator('section[aria-label="已置顶"]:visible')
    const pinnedIds = () =>
      pinned
        .locator("[data-sidebar-thread-id]")
        .evaluateAll((rows) => rows.map((item) => item.getAttribute("data-sidebar-thread-id")))
    await row(first[0]).waitFor()
    await row(first[1]).waitFor()
    await row(first[0]).press("Tab")
    await row(first[0]).focus()
    await page.locator("[data-sidebar-detail]:visible").first().waitFor()
    assert.match(
      await page.locator("[data-sidebar-detail]:visible").first().innerText(),
      /创建[\s\S]*更新/
    )
    const snapshot = await page.evaluate(() => window.api.threads.sidebarPreferences())
    assert.equal(snapshot.sort, "created")
    assert.equal(snapshot.temporary, false)
    const checkMoreMenu = async (id: string) => {
      const item = row(id)
      await item.hover()
      // The modal hides everything outside its portal from the accessibility tree.
      const more = item.locator('button[aria-label="更多会话操作"]')
      const anchor = await more.boundingBox()
      assert.ok(anchor)
      await more.click()
      const menu = page!.getByRole("menu")
      await menu.waitFor()
      await menu.getByRole("menuitem").first().hover()
      // The pointer and keyboard focus have both left the row for the portal.
      const box = await menu.boundingBox()
      assert.ok(box && await more.isVisible())
      assert.ok(Math.abs(box.x + box.width - anchor.x - anchor.width) <= 2)
      assert.ok(Math.min(
        Math.abs(box.y - anchor.y - anchor.height),
        Math.abs(box.y + box.height - anchor.y)
      ) <= 8)
      assert.equal(await page!.locator("[data-sidebar-detail]:visible").count(), 0)
      await page!.keyboard.press("Escape")
      await menu.waitFor({ state: "hidden" })
      await page!.waitForFunction(
        (button) => document.activeElement === button,
        await more.elementHandle()
      )
    }
    await checkMoreMenu(first[0])
    for (const id of first) {
      await row(id).hover()
      await row(id).getByRole("button", { name: "置顶会话", exact: true }).click()
      await pinned.locator(`[data-sidebar-thread-id="${id}"]`).waitFor()
      assert.equal(await row(id).count(), 1)
    }
    assert.deepEqual(await pinnedIds(), [first[1], first[0]])
    await checkMoreMenu(first[0])
    pass("ordinary and pinned chat menus stay anchored when focus moves into the portal")
    await row(first[0]).click({ button: "right" })
    await page.getByRole("menuitem", { name: "上移" }).click()
    await page.waitForFunction(
      (id) =>
        document
          .querySelector('section[aria-label="已置顶"] [data-sidebar-thread-id]')
          ?.getAttribute("data-sidebar-thread-id") === id,
      first[0]
    )
    const openSort = async () => {
      await page!.locator('[data-sidebar-section="workspaces"]').hover()
      await page!.getByRole("button", { name: "工作区与会话排序", exact: true }).click()
    }
    await openSort()
    await page.getByRole("group", { name: "工作区内会话排序" })
      .getByRole("menuitemradio", { name: /最近更新/ }).click()
    await page.waitForFunction(async () => (await window.api.threads.sidebarPreferences()).sort === "updated")
    await row(older).click()
    await page.waitForFunction(
      async (id) => (await window.api.threads.sidebarPreferences(true)).lastChat?.id === id,
      older
    )
    await page.reload()
    await pinned.locator(`[data-sidebar-thread-id="${first[1]}"]`).waitFor()
    assert.deepEqual(await pinnedIds(), first)
    await page.locator(`[data-sidebar-thread-id="${older}"][aria-current=true]:visible`).waitFor()
    pass("reload restores the selected older chat")
    const section = (name: string) => page!.locator(`[data-sidebar-section="${name}"]:visible`)
    const shortcut = (id: string) => page!.locator(`[data-sidebar-recent-id="${id}"]:visible`)
    await shortcut(older).waitFor()
    assert.equal(await shortcut(older).getAttribute("aria-current"), null)
    for (const name of ["pins", "workspaces", "recent"]) await section(name).click()
    await page.reload()
    await section("recent").waitFor()
    for (const name of ["pins", "workspaces", "recent"]) {
      assert.equal(await section(name).getAttribute("aria-expanded"), "false")
    }
    assert.equal(await row(older).count(), 0)
    await section("recent").click()
    await shortcut(older).click()
    assert.equal(await shortcut(older).getAttribute("aria-current"), "true")
    assert.equal(await section("workspaces").getAttribute("aria-expanded"), "false")
    await shortcut(older).click({ button: "right" })
    await page.getByRole("menuitem", { name: "定位到工作区" }).click()
    await row(older).waitFor()
    await page.getByRole("menu", { includeHidden: true }).waitFor({ state: "detached" })
    await page.waitForFunction(id => document.activeElement?.getAttribute("data-sidebar-thread-id") === id, older)
    assert.equal(await row(older).getAttribute("aria-current"), "true")
    assert.equal(await shortcut(older).getAttribute("aria-current"), null)
    assert.equal(await section("pins").getAttribute("aria-expanded"), "false")
    await section("pins").click()
    pass("independent folds survive reload, recent shortcut and explicit workspace location")
    assert.equal(
      (await page.evaluate(() => window.api.threads.sidebarPreferences())).sort,
      "updated"
    )
    await row(first[1]).hover()
    await row(first[1]).getByRole("button", { name: "取消置顶会话" }).click()
    await pinned.locator(`[data-sidebar-thread-id="${first[1]}"]`).waitFor({ state: "detached" })
    await row(first[1]).waitFor()
    assert.deepEqual(await pinnedIds(), [first[0]])
    assert.equal(await row(first[1]).count(), 1)
    const invalid = await page.evaluate(async (id) => {
      const api = window.api.threads
      const { session, revision } = await api.sidebarPreferences()
      const incarnation = { token: "not-the-original", legacyCreatedAt: 0 }
      const guard = { id, session, incarnation, readOnly: false, workspace: null }
      const outcomes = await Promise.allSettled([
        api.sidebarChange({ action: "pin", target: { id, incarnation }, session, revision }),
        api.update(id, { title: "incorrect" }, guard),
        api.delete(id, { sidebarGuard: guard }),
        api.create({ workspacePath: null }, undefined, guard),
        api.setWorkspaceProject("stale", null, guard),
        api.sidebarPage({ sort: "created", ids: Array(129).fill(id) }, session)
      ])
      return outcomes.every((outcome) => outcome.status === "rejected")
    }, first[1])
    assert.equal(invalid, true)
    pass("chat sidebar pin, move, sort, restore, unpin and stale identity checks")
    const paths = ["order-alpha", "order-beta"].map((name) => join(isolated, name))
    for (const path of paths) mkdirSync(path)
    const workspaceChats = await page.evaluate(async (folders) => {
      const ids = []
      for (const workspacePath of folders) {
        ids.push((await window.api.threads.create({ title: "工作区排序验证", workspacePath })).thread_id)
      }
      return ids
    }, [...paths, paths[1]])
    await app.evaluate(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send("threads:changed")
    })
    const groups = page.locator('[data-workspace-group][data-workspace-sortable="true"]:visible')
    const handle = groups.nth(1).locator("[data-workspace-handle]")
    const heading = groups.first().locator("[data-workspace-header]")
    const waitFirst = async (name: string) => {
      await page!.waitForFunction((label) => {
        const first = document.querySelector('[data-workspace-sortable="true"] [data-workspace-handle]')
        return first?.getAttribute("data-workspace-label") === label
      }, name)
    }
    await waitFirst("order-alpha")
    const title = groups.nth(1).getByText("order-beta", { exact: true })
    await title.click()
    assert.equal(await groups.nth(1).locator("[data-sidebar-thread-id]").count(), 0)
    const activity = async (threadId: string, type: "started" | "done" | "error") => {
      await app!.evaluate(({ BrowserWindow }, event) => {
        for (const win of BrowserWindow.getAllWindows()) {
          win.webContents.send("scheduler:thread-activity", event)
        }
      }, { threadId, type })
    }
    const running = '[aria-description="有会话正在运行"]'
    const betaRunning = groups.nth(1).locator(running)
    await activity(workspaceChats[1], "started")
    await betaRunning.waitFor()
    assert.equal(await heading.locator(running).count(), 0)
    await activity(workspaceChats[2], "started")
    await activity(workspaceChats[1], "done")
    await section("workspaces").click()
    await page.locator(`[data-sidebar-section="workspaces"]${running}`).waitFor()
    await section("workspaces").click()
    await betaRunning.waitFor()
    await title.click()
    await groups.nth(1).locator("[data-sidebar-thread-id]").first().waitFor()
    assert.equal(await betaRunning.count(), 0)
    await title.click()
    await betaRunning.waitFor()
    await activity(workspaceChats[2], "error")
    await betaRunning.waitFor({ state: "detached" })
    await title.click()
    pass("collapsed workspace and section track two background runs until the last one stops")
    const dragTitle = async () => {
      await title.hover()
      const destination = await heading.boundingBox()
      assert.ok(destination)
      await page!.mouse.down()
      await page!.mouse.move(destination.x + 40, destination.y + 4, { steps: 6 })
      await page!.locator("[data-workspace-preview]").waitFor()
    }
    await dragTitle()
    await page.keyboard.press("Escape")
    await page.mouse.up()
    await waitFirst("order-alpha")
    await dragTitle()
    await page.mouse.up()
    await waitFirst("order-beta")
    await groups.first().locator("[data-sidebar-thread-id]").first().waitFor()
    pass("workspace name supports click, drag and cancellation without folding the moved group")
    // The handle of the second group can move the original first group back.
    await handle.hover()
    const target = await heading.boundingBox()
    assert.ok(target)
    await page.mouse.down()
    await page.mouse.move(target.x + 40, target.y + 4, { steps: 6 })
    await page.mouse.up()
    await waitFirst("order-alpha")
    await dragTitle()
    await page.mouse.up()
    await waitFirst("order-beta")
    await page.reload()
    await waitFirst("order-beta")
    await page.locator(`[data-sidebar-thread-id="${older}"][aria-current=true]:visible`).waitFor()
    assert.deepEqual(await pinnedIds(), [first[0]])
    await groups.first().locator("[data-workspace-handle]").press("Enter")
    await page.getByRole("menuitem", { name: "下移工作区" }).click()
    await waitFirst("order-alpha")
    await groups.first().locator("[data-workspace-handle]").focus()
    await groups.nth(1).locator("[data-workspace-header]").getByText("order-beta").click({
      button: "right"
    })
    await page.getByRole("menuitem", { name: "上移工作区" }).click()
    await waitFirst("order-beta")
    await page.getByRole("menu", { includeHidden: true }).waitFor({ state: "detached" })
    // FocusScope restores the previously active element in a timer after the exit animation.
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => {
      setTimeout(resolve, 0)
    })))
    assert.equal(
      await page.evaluate(() => document.activeElement?.matches("[data-workspace-handle]")
        ? (document.activeElement as HTMLElement).dataset.workspaceLabel : undefined),
      "order-beta"
    )
    const manualRanks = await page.evaluate(() => localStorage.getItem("threads:workspaceOrder:v1"))
    const chooseWorkspaceSort = async (name: string) => {
      await openSort()
      await page!.getByRole("group", { name: "工作区排序", exact: true })
        .getByRole("menuitemradio", { name, exact: true }).click()
      await page!.getByRole("menu").waitFor({ state: "hidden" })
    }
    const firstHeader = page.locator("[data-workspace-header]:visible").first()
    await chooseWorkspaceSort("工作区名称")
    await firstHeader.getByText("order-alpha", { exact: true }).waitFor()
    assert.equal(await page.locator("[data-workspace-handle]").count(), 0)
    await page.reload()
    await firstHeader.getByText("order-alpha", { exact: true }).waitFor()
    assert.equal(await page.locator("[data-workspace-handle]").count(), 0)
    await page.evaluate(async (id) => {
      await window.api.threads.update(id, { title: "最近更新的会话" })
    }, workspaceChats[0])
    await app.evaluate(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send("threads:changed")
    })
    await row(workspaceChats[0]).getByText("最近更新的会话", { exact: true }).waitFor()
    await chooseWorkspaceSort("最新会话创建时间")
    await firstHeader.getByText("order-beta", { exact: true }).waitFor()
    await chooseWorkspaceSort("最近更新")
    await firstHeader.getByText("order-alpha", { exact: true }).waitFor()
    await chooseWorkspaceSort("手动拖拽")
    await waitFirst("order-beta")
    assert.equal(await page.evaluate(() => localStorage.getItem("threads:workspaceOrder:v1")), manualRanks)
    assert.equal((await page.evaluate(() => window.api.threads.sidebarPreferences())).sort, "updated")
    assert.deepEqual(await pinnedIds(), [first[0]])
    pass("workspace sorting persists independently and restores the previous manual order")
    await openSort()
    await page.getByRole("menuitem", { name: "恢复默认工作区排序" }).click()
    await page.getByRole("button", { name: "恢复默认排序", exact: true }).click()
    await page.waitForFunction(() => localStorage.getItem("threads:workspaceOrder:v1") === null)
    assert.equal((await page.evaluate(() => window.api.threads.sidebarPreferences())).sort, "updated")
    pass("workspace drag, reload, keyboard move and reset preserve chat selection, pins and sort")
    const visitIds = await page.evaluate(async (folders) => {
      const ids = []
      for (let n = 0; n < 6; n++) {
        const item = await window.api.threads.create({
          title: "访问记录 " + n, workspacePath: folders[n % 2]
        })
        ids.push(item.thread_id)
      }
      return ids
    }, paths)
    await app.evaluate(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send("threads:changed")
    })
    const visitOrder = () => page!.locator("[data-sidebar-recent-id]:visible")
      .evaluateAll(items => items.map(item => item.getAttribute("data-sidebar-recent-id")))
    for (const id of visitIds) {
      await row(id).click()
      await shortcut(id).waitFor()
    }
    assert.deepEqual(await visitOrder(), visitIds.slice(1).reverse())
    await shortcut(visitIds[2]).click()
    await page.waitForFunction(id =>
      document.querySelector("[data-sidebar-recent-id]")?.getAttribute("data-sidebar-recent-id") === id,
      visitIds[2])
    assert.deepEqual(await visitOrder(), [2, 5, 4, 3, 1].map(i => visitIds[i]))
    await shortcut(visitIds[2]).hover()
    await shortcut(visitIds[2]).getByRole("button", { name: "置顶会话", exact: true }).click()
    await pinned.locator(`[data-sidebar-thread-id="${visitIds[2]}"]`).waitFor()
    assert.deepEqual(await visitOrder(), [5, 4, 3, 1, 0].map(i => visitIds[i]))
    await page.reload()
    await shortcut(visitIds[0]).waitFor()
    assert.deepEqual(await visitOrder(), [5, 4, 3, 1, 0].map(i => visitIds[i]))
    pass("five distinct recent visits across folders, pin exclusion, backfill and restart")
    await row(first[1]).click({ button: "right" })
    const rename = page.getByRole("menuitem", { name: "重命名" })
    await rename.waitFor()
    const db = new DatabaseSync(join(dataRoot, "cmbcoworkagent.sqlite"))
    try {
      db.prepare(
        `UPDATE threads SET metadata=json_set(metadata,'$.cmb_thread_incarnation',?)
        WHERE thread_id=?`
      ).run("replacement", first[1])
    } finally {
      db.close()
    }
    await app.evaluate(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send("threads:changed")
    })
    await rename.waitFor({ state: "detached" })
    await row(first[1]).waitFor()
    pass("changing incarnation dismisses the old row menu")
    await row(first[1]).click()
    await page
      .locator(`[data-sidebar-thread-id="${first[1]}"][aria-current=true]:visible`)
      .waitFor()
    const invalidRow = new DatabaseSync(join(dataRoot, "cmbcoworkagent.sqlite"))
    try {
      invalidRow
        .prepare(
          "UPDATE threads SET metadata=json_set(metadata,'$.cmb_thread_incarnation',?) WHERE thread_id=?"
        )
        .run("x".repeat(4097), first[1])
    } finally {
      invalidRow.close()
    }
    await app.evaluate(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send("threads:changed")
    })
    await row(first[1]).waitFor({ state: "detached" })
    const before = await page.evaluate(async () =>
      (await window.api.threads.list()).map((row) => row.thread_id)
    )
    await page.getByRole("button", { name: "新任务", exact: true }).first().click()
    await page.getByRole("button", { name: "新建无工作区任务" }).click()
    await page.waitForFunction(
      async (ids) =>
        (await window.api.threads.list()).some(
          (row) => !ids.includes(row.thread_id) && row.metadata?.workspacePath == null
        ),
      before
    )
    pass("an unreadable active row allows an explicit workspace-free new task")
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler("threads:sidebar-preferences")
      ipcMain.handle("threads:sidebar-preferences", () => {
        throw new Error("fixture: offline")
      })
    })
    await page.reload()
    await page.getByText("会话列表更新失败，点击重试").first().waitFor()
    assert.equal(await page.locator("[data-sidebar-thread-id]:visible").count(), 0)
    pass("initial failure never exposes the unverified public directory")
    assert.deepEqual(errors, [])
  } catch (error) {
    console.error("Renderer errors:", errors)
    console.error(
      await page
        ?.locator("aside")
        .first()
        .innerText({ timeout: 1000 })
        .catch(() => "")
    )
    throw error
  } finally {
    await app?.close()
    rmSync(isolated, { recursive: true, force: true })
  }
}

void main()
