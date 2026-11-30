// Run after npm run build. Use real desktop, maintenance worker, and desktop processes.
// Only path selection, confirmation and relaunch scheduling are substituted by the test.
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { access, mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { _electron } from "playwright"

if (process.platform !== "win32") process.exit(0)
const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const entry = process.env.CMB_STORAGE_TEST_ENTRY ?? join(repo, "out", "main", "index.js")
// Node sees ASAR as a single file. The spawned Electron resolves its inner main and worker.
const archive = entry.match(/^(.+?\.asar)(?:[\\/]|$)/i)
await access(archive?.[1] ?? entry)
const fixture = await realpath(await mkdtemp(join(tmpdir(), "cmb-migration-desktop-")))
const electron = process.env.CMB_STORAGE_TEST_ELECTRON || createRequire(import.meta.url)("electron")
const env = {}
let desktop
let externalTarget
let externalParent
try {
  for (const name of ["Path", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT"]) {
    if (process.env[name]) env[name] = process.env[name]
  }
  for (const name of ["USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"]) {
    env[name] = join(fixture, name)
    await mkdir(env[name])
  }
  const source = join(env.USERPROFILE, ".cmbcoworkagent")
  if (process.env.CMB_STORAGE_TEST_TARGET_PARENT) {
    externalParent = await realpath(process.env.CMB_STORAGE_TEST_TARGET_PARENT)
    externalTarget = await mkdtemp(join(externalParent, "cmb-migration-volume-"))
  }
  const targetParent = externalTarget ?? join(fixture, "目标资料")
  const target = join(targetParent, "CmbCoworkAgentData")
  const profile = join(fixture, "electron")
  const report = join(fixture, "events.ndjson")
  const main = join(fixture, "launch.cjs")
  await Promise.all([mkdir(source), mkdir(profile)])
  if (!externalTarget) await mkdir(targetParent)
  const sameVolume =
    (await stat(source, { bigint: true })).dev === (await stat(targetParent, { bigint: true })).dev
  await writeFile(join(source, "existing-profile.txt"), "synthetic profile")
  Object.assign(env, {
    CMB_TASK_CARDS_MOCK: "1",
    CMB_TEST_ENTRY: entry,
    CMB_TEST_REPORT: report,
    CMB_TEST_DEST: targetParent,
    CMB_TEST_BROWSER_PROFILE: profile
  })
  await writeFile(
    main,
    [
      'const { app, dialog } = require("electron")',
      'const { appendFileSync } = require("node:fs")',
      'const note = (name, detail) => appendFileSync(process.env.CMB_TEST_REPORT, JSON.stringify([process.env.CMB_TEST_PHASE, name, detail])+"\\n")',
      'if (process.env.CMB_TEST_PHASE === "clean-restart") {',
      '  const { DatabaseSync } = require("node:sqlite"), path = require("node:path")',
      '  const prepare = DatabaseSync.prototype.prepare',
      '  const mainFile = path.join(process.env.CMB_TEST_DEST, "CmbCoworkAgentData", "cmbcoworkagent.sqlite")',
      '  DatabaseSync.prototype.prepare = function(sql, ...args) {',
      '    if (/^PRAGMA quick_check/i.test(sql) && this.location() && !path.relative(this.location(), mainFile)) note("startup-full-check")',
      '    return prepare.call(this, sql, ...args)',
      '  }',
      '}',
      'app.setPath("userData",process.env.CMB_TEST_BROWSER_PROFILE)',
      'app.commandLine.appendSwitch("host-resolver-rules","MAP * ~NOTFOUND, EXCLUDE localhost")',
      'global.fetch = async () => { throw new Error("External fetch disabled for isolated storage smoke") }',
      'app.relaunch = () => note("relaunch")',
      "dialog.showOpenDialog = async () => ({ canceled:false, filePaths:[process.env.CMB_TEST_DEST] })",
      'dialog.showMessageBox = async (...args) => { const o=args.at(-1); note("dialog",o.title+" "+o.message+" "+(o.detail||"")); if(o.buttons?.includes("重启并迁移")) return {response:o.buttons.indexOf("重启并迁移")}; if(o.buttons?.includes("退出")) { setTimeout(()=>app.exit(61),10); return {response:o.buttons.indexOf("退出")}; } return {response:o.cancelId ?? 0} }',
      "require(process.env.CMB_TEST_ENTRY)"
    ].join("\n")
  )
  const args = [main, "--user-data-dir=" + profile, "--disable-background-networking"]
  const launchDesktop = (phase) =>
    _electron.launch({
      executablePath: electron,
      args,
      env: { ...env, CMB_TEST_PHASE: phase },
      cwd: fixture,
      timeout: 90000
    })
  desktop = await launchDesktop("old-desktop")
  let window = await desktop.firstWindow({ timeout: 90000 })
  await window.waitForFunction(() => !!window.api?.threads?.create)
  const oldThread = await window.evaluate(
    async ({ fixture }) => {
      const row = await window.api.threads.create({ workspacePath: fixture })
      const id = row.thread_id ?? row.id
      if (!id) throw new Error("Thread IPC returned no ID")
      return id
    },
    { fixture }
  )
  const phaseDone = desktop.waitForEvent("close", { timeout: 90000 })
  const moving = window
    .evaluate(() => window.api.storageManagement.move())
    .catch((error) => {
      if (!/closed|destroyed|renderer/i.test(String(error))) throw error
    })
  await Promise.race([phaseDone, moving.then(() => phaseDone)])
  desktop = undefined
  const control = join(env.LOCALAPPDATA, "CmbCoworkAgent", "storage")
  assert.equal(
    JSON.parse(await readFile(join(control, "migration.json"), "utf8")).phase,
    "prepared"
  )
  await promisify(execFile)(electron, args, {
    cwd: fixture,
    env: { ...env, CMB_TEST_PHASE: "maintenance" },
    windowsHide: true,
    timeout: 120000
  })
  const record = JSON.parse(await readFile(join(control, "migration.json"), "utf8"))
  assert.equal(record.phase, "completed")
  assert.equal(record.target, target)
  desktop = await launchDesktop("new-desktop")
  window = await desktop.firstWindow({ timeout: 90000 })
  await window.waitForFunction(() => !!window.api?.storageManagement?.state)
  const observed = await window.evaluate(
    async ({ oldThread, fixture }) => {
      const state = await window.api.storageManagement.state()
      const old = await window.api.threads.get(oldThread)
      const fresh = await window.api.threads.create({ workspacePath: fixture })
      return { state, old: old?.thread_id ?? old?.id, fresh: fresh.thread_id ?? fresh.id }
    },
    { oldThread, fixture }
  )
  assert.equal(observed.old, oldThread)
  assert.ok(observed.fresh && observed.fresh !== oldThread)
  assert.ok(Object.values(observed.state).includes(target))
  const quit = desktop.waitForEvent("close", { timeout: 90000 })
  await desktop.evaluate(({ app }) => { app.quit() })
  await quit
  const cleanReceipt = join(control, "clean-main-v1.json")
  assert.match(JSON.parse(await readFile(cleanReceipt, "utf8")), /^[a-f0-9]{64}$/)
  desktop = await launchDesktop("clean-restart")
  window = await desktop.firstWindow({ timeout: 90000 })
  await window.waitForFunction(() => !!window.api?.threads?.get)
  assert.equal(await window.evaluate(async id => {
    const row = await window.api.threads.get(id)
    return row?.thread_id ?? row?.id
  }, observed.fresh), observed.fresh)
  await assert.rejects(access(cleanReceipt), { code: "ENOENT" })
  assert.ok(!(await readFile(report, "utf8")).includes('"startup-full-check"'))
  await desktop.close()
  desktop = undefined
  for (const [dir, present] of [
    [source, false],
    [target, true]
  ]) {
    const db = new DatabaseSync(join(dir, "cmbcoworkagent.sqlite"), { readOnly: true })
    try {
      assert.ok(db.prepare("SELECT 1 FROM threads WHERE thread_id=?").get(oldThread))
      assert.equal(
        !!db.prepare("SELECT 1 FROM threads WHERE thread_id=?").get(observed.fresh),
        present
      )
    } finally {
      db.close()
    }
  }
  console.log(
    "PASS Windows old desktop → renderer migration IPC → isolated maintenance worker → new desktop. Historical thread read through production preload; new thread only in target. " +
      (sameVolume ? "Same-volume fixture." : "Cross-volume fixture.")
  )
} catch (error) {
  console.error(error)
  try {
    console.error(await readFile(join(fixture, "events.ndjson"), "utf8"))
  } catch {
    // The first desktop can fail before its first event is recorded.
  }
  throw error
} finally {
  if (desktop) await desktop.close().catch(() => {})
  if (externalTarget) {
    const actual = await realpath(externalTarget)
    assert.equal(actual, externalTarget)
    assert.equal(dirname(actual), externalParent)
    await rm(actual, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
  }
  await rm(fixture, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
}
