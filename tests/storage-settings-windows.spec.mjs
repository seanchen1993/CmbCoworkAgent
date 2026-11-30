// npm run build, then run with Node. All business, browser and OS profile paths are synthetic.
import assert from "node:assert/strict"
import { access, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { _electron } from "playwright"

if (process.platform !== "win32") process.exit(0)
const project = dirname(dirname(fileURLToPath(import.meta.url)))
const fixture = await mkdtemp(join(tmpdir(), "cmb-storage-ui-"))
const profile = join(fixture, "应用数据")
const screenshot = process.env.CMB_STORAGE_SCREENSHOT
const packagedExecutable = process.env.CMB_STORAGE_PACKAGED_EXE
const executable = packagedExecutable || createRequire(import.meta.url)("electron")
let app
try {
  if (packagedExecutable) {
    // Empty namesakes in a shortcut's working directory must not hide bundled catalogs.
    await mkdir(join(fixture, "design-systems"))
    await mkdir(join(fixture, "design-templates"))
  }
  const env = {}
  for (const key of ["PATH", "Path", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT"]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  for (const key of ["USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"]) {
    env[key] = join(fixture, key)
    await mkdir(env[key], { recursive: true })
  }
  env.CMB_COWORK_AGENT_HOME = profile
  const legacyAgents = join(env.USERPROFILE, ".cmbcoworkagent", "agents")
  await mkdir(legacyAgents, { recursive: true })
  await writeFile(join(legacyAgents, "usage-fixture.txt"), "1234567")
  env.CMB_TASK_CARDS_MOCK = "1"
  const snapshot = join(profile, "git-hooks", "events", "a".repeat(40), "skipped", "1-2-12345678")
  await mkdir(snapshot, { recursive: true })
  const meta = join(snapshot, "meta.json")
  await writeFile(meta, "{}")
  const protectedFile = join(profile, "git-hooks", "retained-ledger.json")
  await writeFile(protectedFile, "{}")
  const fixtureUser = { sapId: "storage-fixture", ystId: "storage-fixture", userName: "Storage QA" }
  await writeFile(join(profile, "userinfo-models.json"), JSON.stringify(fixtureUser))
  const old = new Date(Date.now() - 45 * 86400000)
  await utimes(meta, old, old)
  await utimes(snapshot, old, old)
  app = await _electron.launch({
    executablePath: executable,
    args: [
      ...(packagedExecutable ? [] : [join(project, "out", "main", "index.js")]),
      `--user-data-dir=${join(fixture, "electron")}`,
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost"
    ],
    cwd: packagedExecutable ? fixture : project,
    env,
    timeout: 90000
  })
  await app
    .context()
    .route("**/cowork/login-info", (route) =>
      route.fulfill({ json: { returnCode: "SUC0000", body: fixtureUser } })
    )
  const page = await app.firstWindow({ timeout: 90000 })
  page.setDefaultTimeout(45000)
  await page.getByRole("tab", { name: "产品模式" }).click()
  await page.getByRole("button", { name: "需求特性", exact: true }).waitFor()
  await page.getByRole("button", { name: "原型设计", exact: true }).click()
  const handlers = await app.evaluate(({ session }) =>
    Promise.all(
      ["cmb-preview", "design-asset"].map((scheme) =>
        session.defaultSession.protocol.isProtocolHandled(scheme)
      )
    )
  )
  assert.deepEqual(handlers, [true, true])
  const product = await page.evaluate(async () => {
    const [requirements, systems, templates] = await Promise.all([
      window.api.requirements.list(),
      window.api.design.listSystems(),
      window.api.design.listTemplates()
    ])
    return {
      requirements: requirements.length,
      system: systems.find((s) => s.id === "wplus"),
      templates: templates.length
    }
  })
  assert.equal(product.requirements, 0)
  assert.ok(product.system)
  assert.ok(product.templates > 0)
  await page.getByRole("tab", { name: "对话模式" }).click()
  await page.getByRole("button", { name: "自定义设置", exact: true }).click()
  await page.getByRole("button", { name: "存储管理", exact: true }).click()
  await page.getByText("由部署环境变量 CMB_COWORK_AGENT_HOME 管理。", { exact: true }).waitFor()
  assert.equal(await page.getByRole("button", { name: "更改位置并迁移" }).count(), 0)
  await page.getByText(profile, { exact: true }).waitFor()
  await page.getByRole("button", { name: "统计用量" }).click()
  await page.getByText("Git 事件", { exact: true }).waitFor()
  await page.getByText(legacyAgents, { exact: true }).waitFor()
  await page.getByText(/用户智能体.*7 B.*跳过 0 项/).waitFor()
  await page.getByRole("button", { name: "预览可清理归档" }).click()
  await page.getByText(/本批可清理 1 项/).waitFor()
  await access(meta)
  if (screenshot) await page.screenshot({ path: screenshot, animations: "disabled" })
  // Only automate the native answer. The renderer, main IPC, preview token and deletion are real.
  await app.evaluate(({ dialog }) => {
    let response = 0
    dialog.showMessageBox = async () => ({ response: response++, checkboxChecked: false })
  })
  const clean = page.getByRole("button", { name: "清理本批归档" })
  await clean.click()
  await page.waitForFunction(() =>
    [...document.querySelectorAll("button")].some(
      (button) => button.textContent?.trim() === "清理本批归档" && !button.disabled
    )
  )
  await access(meta)
  await clean.click()
  await page.getByRole("status").filter({ hasText: "已移除 1 项" }).waitFor()
  await assert.rejects(access(meta), { code: "ENOENT" })
  await access(protectedFile)
  assert.equal(await readFile(join(legacyAgents, "usage-fixture.txt"), "utf8"), "1234567")
  console.log("PASS product mode, bundled design catalogs, requirements IPC and storage settings")
} finally {
  if (app) await app.close()
  await rm(fixture, { force: true, recursive: true, maxRetries: 6, retryDelay: 150 })
}
