/** Real Electron shell, React, preload, and main IPC smoke for Project Mode sidebar, view resets, and file:read-text error codes. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { _electron, type ElectronApplication, type Page } from "playwright"

const root = resolve(__dirname, "..")
const requireLocal = createRequire(join(root, "package.json"))
const binary = requireLocal("electron") as string
const isolated = mkdtempSync(join(tmpdir(), "cmb-project-mode-e2e-"))

const pass = (label: string): void => {
  console.log(`PASS ${label}`)
}

async function main(): Promise<void> {
  let app: ElectronApplication | undefined
  let page: Page | undefined
  const errors: string[] = []

  try {
    const dataRoot = join(isolated, "data")
    const externalDir = join(isolated, "external")
    mkdirSync(dataRoot, { recursive: true })
    mkdirSync(externalDir, { recursive: true })

    const externalHtml = join(externalDir, "external.html")
    const externalEnv = join(externalDir, ".env")
    writeFileSync(externalHtml, "<h1>External prototype</h1>", "utf8")
    writeFileSync(externalEnv, "API_SECRET=super-secret", "utf8")
    writeFileSync(
      join(dataRoot, "userinfo-models.json"),
      JSON.stringify({
        sapId: "project-mode-user",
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

    // 1. Project Mode sidebar, single portal host, settings overlay, and focus restoration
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
    await page.getByRole("combobox", { name: "工作模式", exact: true }).click()
    await page.getByRole("option", { name: "项目模式", exact: true }).click()
    await page.getByText("暂无项目", { exact: true }).waitFor()
    assert.equal(await page.locator("#harness-sidebar-portal").count(), 1)
    await page
      .locator("#harness-sidebar-portal")
      .getByRole("button", { name: "项目列表", exact: true })
      .waitFor()

    const projectMain = await page.locator("main").first().elementHandle()
    const projectSettingsButton = await page
      .getByRole("button", { name: "自定义设置", exact: true })
      .elementHandle()

    await page.getByRole("button", { name: "自定义设置", exact: true }).click()
    await page.getByRole("button", { name: "返回应用", exact: true }).waitFor()
    assert.equal(await page.locator("[data-workspace-surface]").getAttribute("inert"), "")
    assert.equal(await page.locator(".app-drag-region").getByRole("combobox", { name: "工作模式" }).count(), 0)

    await page.getByRole("button", { name: "返回应用", exact: true }).click()
    await page.locator("[data-workspace-surface][inert]").waitFor({ state: "detached" })

    assert(await projectMain!.evaluate((element) => element.isConnected))
    assert.equal(await page.locator("#harness-sidebar-portal").count(), 1)
    assert(
      await projectSettingsButton!.evaluate(
        (element) => element.isConnected && document.activeElement === element
      ),
      "closing settings in project mode must keep portal host mounted and restore focus to settings button"
    )
    await page.getByText("暂无项目", { exact: true }).waitFor()
    pass("project mode exposes settings button, single portal host, and focus restoration after settings")

    // 2. Mode switches use the top-level product and design routes.
    await page.evaluate(() => localStorage.setItem("requirement:user-settings", JSON.stringify({
      version: 1, selectedSystemId: null, lastSelectedSkillNames: [], customSystems: [],
      quickStart: { persona: "design", skipPersonaSelection: true }
    })))
    await page.getByRole("combobox", { name: "工作模式", exact: true }).click()
    await page.getByRole("option", { name: "产品模式", exact: true }).click()
    await page.getByRole("button", { name: "创建草稿需求", exact: true }).waitFor()
    assert.equal(await page.getByRole("button", { name: "设计模式", exact: true }).count(), 0)

    await page.getByRole("combobox", { name: "工作模式", exact: true }).click()
    await page.getByRole("option", { name: "设计模式", exact: true }).click()
    await page.getByRole("complementary", { name: "设计侧栏" }).waitFor()

    await page.getByRole("combobox", { name: "工作模式", exact: true }).click()

    await page.getByRole("option", { name: "项目模式", exact: true }).click()
    await page.getByText("暂无项目", { exact: true }).waitFor()
    assert.equal(await page.locator("#harness-sidebar-portal").count(), 1)
    assert.equal(await page.getByRole("button", { name: "创建草稿需求", exact: true }).count(), 0)

    await page.getByRole("combobox", { name: "工作模式", exact: true }).click()

    await page.getByRole("option", { name: "对话模式", exact: true }).click()
    await page.getByRole("button", { name: "新任务", exact: true }).waitFor()
    assert.equal(await page.getByRole("button", { name: "创建草稿需求", exact: true }).count(), 0)

    const scheduledButton = page.getByRole("button", { name: "自动化", exact: true })
    await scheduledButton.click()
    assert.equal(await scheduledButton.getAttribute("aria-current"), "page")
    assert.equal(await page.getByRole("button", { name: "创建草稿需求", exact: true }).count(), 0)
    pass("mode transitions preserve portal isolation and clear design view state")

    // 3. Preload + Main IPC file:read-text errorCode contract
    const deniedResult = await page.evaluate(
      (targetPath) => window.api.file.readText(targetPath),
      externalHtml
    )
    assert.equal(deniedResult.success, false)
    assert.equal(deniedResult.errorCode, "ACCESS_DENIED")

    const protectedResult = await page.evaluate(
      (targetPath) => window.api.file.readText(targetPath),
      externalEnv
    )
    assert.equal(protectedResult.success, false)
    assert.equal(protectedResult.errorCode, "PROTECTED")
    pass("file:read-text IPC exposes ACCESS_DENIED and PROTECTED errorCode via preload")

    assert.deepEqual(errors, [])
  } catch (error) {
    console.error("Renderer errors:", errors)
    throw error
  } finally {
    await app?.close()
    rmSync(isolated, { recursive: true, force: true })
  }
}

void main()
