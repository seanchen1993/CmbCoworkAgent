// Run after npm run build. Use real desktop, maintenance worker, and desktop processes.
// Only path selection, confirmation and relaunch scheduling are substituted by the test.
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { access, mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, parse, relative, toNamespacedPath } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { setTimeout as delay } from "node:timers/promises"
import { _electron } from "playwright"
import {
  assertDocumentOpens, assertThreadOpens, createDocument, createTestThread, digest,
  sourceSnapshot, storedImage
} from "./storage-desktop-fixture.mjs"

if (process.platform !== "win32") process.exit(0)
const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const entry = process.env.CMB_STORAGE_TEST_ENTRY ?? join(repo, "out", "main", "index.js")
// Node sees ASAR as a single file. The spawned Electron resolves its inner main and worker.
const archive = entry.match(/^(.+?\.asar)(?:[\\/]|$)/i)
await access(archive?.[1] ?? entry)
const fixture = await realpath(await mkdtemp(join(tmpdir(), "cmb-migration-desktop-")))
const electron = process.env.CMB_STORAGE_TEST_ELECTRON || createRequire(import.meta.url)("electron")
const execute = promisify(execFile)
const imagePath = process.env.CMB_STORAGE_TEST_VHD_PATH
const env = {}
const started = Date.now()
const progress = (stage, detail = {}) =>
  console.log("[storage-e2e]", JSON.stringify({ seconds: (Date.now() - started) / 1000, stage, ...detail }))

// Executed in the maintenance renderer so the test observes the text users actually see.
function observeMaintenanceProgress() {
  const status = document.querySelector("[role=status]")
  window.migrationUpdates = []
  new MutationObserver(() => window.migrationUpdates.push(status.textContent))
    .observe(status, { childList: true, characterData: true, subtree: true })
}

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
    externalTarget = await realpath(await mkdtemp(toNamespacedPath(join(externalParent, "cmb-migration-volume-"))))
  }
  const targetParent = join(externalTarget ?? fixture, "目标资料 #100%", "a".repeat(120), "b".repeat(120))
  assert.ok(targetParent.length > 260)
  const target = join(targetParent, "CmbCoworkAgentData")
  const profile = join(fixture, "electron")
  const report = join(fixture, "events.ndjson")
  const retrySignal = join(fixture, "disk-is-back")
  const main = join(fixture, "launch.cjs")
  await Promise.all([mkdir(source), mkdir(profile)])
  await mkdir(targetParent, { recursive: true })
  const device = async path => String((await stat(path, { bigint: true })).dev)
  const sourceDevice = await device(source)
  const targetDevice = await device(targetParent)
  const sameVolume = sourceDevice === targetDevice
  const sourceDrive = parse(source).root
  const targetDrive = parse(target).root
  progress("fixture", { source, target, sourceDevice, targetDevice })
  if (imagePath) {
    assert.ok(externalParent && !sameVolume, "A detached-volume test needs distinct volumes")
    assert.equal(sourceDrive.toLowerCase(), (process.env.SystemDrive + "\\").toLowerCase())
  }
  await writeFile(join(source, "existing-profile.txt"), "synthetic profile")
  const deepFile = join("documents", "a".repeat(125), "b".repeat(125), "长期保存的附件.txt")
  assert.ok(join(source, deepFile).length > 260)
  await mkdir(dirname(join(source, deepFile)), { recursive: true })
  await writeFile(join(source, deepFile), "已保存的附件正文")
  const hookRepo = join(fixture, "external-hook-repo")
  const hooks = join(hookRepo, ".git", "hooks")
  const git = (...args) => execute("git", args, { cwd: hookRepo, env, windowsHide: true, timeout: 30000 })
  await mkdir(hookRepo)
  await git("init", "--quiet")
  const hookFiles = [
    ["pre-commit", "#!/bin/sh\necho custom-storage-policy-veto >&2\nexit 37\n"],
    ["post-commit", [
      "#!/bin/sh", "# CMBDevClaw hook begin",
      'CMBDEVCLAW_HOOK_HELPER="$HOME/.cmbcoworkagent/git-hooks/cmbdevclaw-git-hook.cjs"',
      'if [ -f "$CMBDEVCLAW_HOOK_HELPER" ]; then node "$CMBDEVCLAW_HOOK_HELPER" post-commit; fi',
      "echo custom-post-action", "# CMBDevClaw hook end", ""
    ].join("\n")]
  ]
  for (const [name, body] of hookFiles) {
    await writeFile(join(hooks, name), body, { flag: "wx", mode: 0o755 })
  }
  const registry = join(source, "git-hooks")
  await mkdir(registry, { recursive: true })
  const stamp = new Date().toISOString()
  await writeFile(join(registry, "repos.json"), JSON.stringify([
    { gitRoot: hookRepo, enabled: true, registeredAt: stamp, updatedAt: stamp }
  ]), { flag: "wx" })
  const assertCustomHooks = async () => {
    for (const [name, body] of hookFiles) {
      assert.deepEqual(await readFile(join(hooks, name)), Buffer.from(body))
    }
    await assert.rejects(access(join(hooks, "pre-push")), { code: "ENOENT" })
    await assert.rejects(
      git("-c", "user.name=fixture", "-c", "user.email=fixture@example.org",
        "commit", "--allow-empty", "-qm", "veto check"),
      error => error.code === 1 && error.stderr.includes("custom-storage-policy-veto")
    )
  }
  await assertCustomHooks()
  const fixtureUser = { sapId: "storage-fixture", ystId: "storage-fixture", userName: "Storage QA" }
  await writeFile(join(source, "userinfo-models.json"), JSON.stringify(fixtureUser))
  Object.assign(env, {
    CMB_TASK_CARDS_MOCK: "1",
    CMB_TEST_ENTRY: entry,
    CMB_TEST_REPORT: report,
    CMB_TEST_RETRY_SIGNAL: retrySignal,
    CMB_TEST_DEST: targetParent,
    CMB_TEST_BROWSER_PROFILE: profile
  })
  await writeFile(
    main,
    [
      'const { app, BrowserWindow, dialog } = require("electron")',
      'const { appendFileSync, existsSync } = require("node:fs")',
      'const note = (name, detail) => appendFileSync(process.env.CMB_TEST_REPORT, JSON.stringify([process.env.CMB_TEST_PHASE, name, detail, Date.now()])+"\\n")',
      'if (["old-desktop", "maintenance"].includes(process.env.CMB_TEST_PHASE)) {',
      '  require("node:diagnostics_channel").subscribe("child_process", ({ process: child }) => {',
      '    child.once("spawn", () => {',
      '      const exe = require("node:path").basename(child.spawnfile).toLowerCase()',
      '      if (!["powershell.exe", "icacls.exe", "whoami.exe"].includes(exe)) return',
      '      const began = Date.now(), id = child.pid',
      '      note("child-start", { exe, id })',
      '      child.once("exit", (code, signal) => note("child-exit", { exe, id, code, signal, ms: Date.now() - began }))',
      '    })',
      '  })',
      '}',
      'if (process.env.CMB_TEST_PHASE === "clean-restart") {',
      '  const { DatabaseSync } = require("node:sqlite"), path = require("node:path")',
      '  const prepare = DatabaseSync.prototype.prepare',
      '  const mainFile = path.join(process.env.CMB_TEST_DEST, "CmbCoworkAgentData", "cmbcoworkagent.sqlite")',
      '  DatabaseSync.prototype.prepare = function(sql, ...args) {',
      '    if (/^PRAGMA quick_check/i.test(sql) && this.location() && path.toNamespacedPath(this.location()) === path.toNamespacedPath(mainFile)) note("startup-full-check")',
      '    return prepare.call(this, sql, ...args)',
      '  }',
      '}',
      'app.setPath("userData",process.env.CMB_TEST_BROWSER_PROFILE)',
      'app.commandLine.appendSwitch("host-resolver-rules","MAP * ~NOTFOUND, EXCLUDE localhost")',
      'global.fetch = async () => { throw new Error("External fetch disabled for isolated storage smoke") }',
      'app.relaunch = () => note("relaunch")',
      'app.on("browser-window-created", () => note("browser-window"))',
      'if (process.env.CMB_TEST_PHASE === "maintenance") {',
      '  app.on("browser-window-created", (_event, win) => {',
      `    win.webContents.once("dom-ready", () => win.webContents.executeJavaScript(${JSON.stringify(
        "(" + observeMaintenanceProgress.toString() + ")()"
      )}))`,
      '  })',
      '}',
      'dialog.showOpenDialog = async () => ({ canceled:false, filePaths:[process.env.CMB_TEST_DEST] })',
      'dialog.showMessageBox = async (...args) => {',
      '  const o = args.at(-1); note("dialog", o.title+" "+o.message+" "+(o.detail||""))',
      '  if (process.env.CMB_TEST_PHASE === "maintenance" && o.title === "数据迁移已完成") {',
      '    const [win] = BrowserWindow.getAllWindows()',
      '    note("visible-progress", await win.webContents.executeJavaScript("window.migrationUpdates"))',
      '  }',
      '  if (process.env.CMB_TEST_PHASE.startsWith("offline-") && o.title === "数据存储恢复") {',
      '    note("recovery", {detail:o.detail, buttons:o.buttons})',
      '    while (!existsSync(process.env.CMB_TEST_RETRY_SIGNAL)) await new Promise(resolve => setTimeout(resolve, 100))',
      '    note("retry"); return {response: o.buttons.indexOf("重试")}',
      '  }',
      '  if (o.buttons?.includes("重启并移动")) return {response:o.buttons.indexOf("重启并移动")}',
      '  if (o.buttons?.includes("重启并迁移")) { note("move-confirmed"); return {response:o.buttons.indexOf("重启并迁移")} }',
      '  if(o.buttons?.includes("退出")) return {response:o.buttons.indexOf("退出")}',
      '  return {response:o.cancelId ?? 0}',
      '}',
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
  const open = async phase => {
    progress(phase + "/launch")
    desktop = await launchDesktop(phase)
    await desktop.context().route("**/cowork/login-info", route =>
      route.fulfill({ json: { returnCode: "SUC0000", body: fixtureUser } }))
    const page = await desktop.firstWindow({ timeout: 90000 })
    await page.getByRole("button", { name: "自定义设置", exact: true }).waitFor({ timeout: 90000 })
    progress(phase + "/ready")
    return page
  }
  const quit = async () => {
    const closed = desktop.waitForEvent("close", { timeout: 90000 })
    await desktop.evaluate(({ app }) => { app.quit() })
    await closed
    desktop = undefined
  }
  const add = async (page, root, label, color, skillRoots = []) => {
    const thread = await createTestThread(page, fixture, label, color)
    thread.document = await createDocument(page, thread)
    await quit()
    await execute(process.execPath, [
      "--import", "tsx", join(repo, "tests", "storage-sent-image-fixture.ts"),
      root, thread.id, thread.messageId, thread.imageId, thread.filename, thread.text, ...skillRoots
    ], { cwd: repo, env, windowsHide: true, timeout: 90000 })
    thread.text += '\n\n<attachment filename="' + thread.filename + '" media="image" slot="0" />'
    return thread
  }
  const check = async (page, root, thread) => {
    await assertThreadOpens(page, thread)
    await assertDocumentOpens(page, thread, root)
  }
  let window = await open("seed")
  const managedSkill = join("skills", "migration-history")
  const externalSkill = join(fixture, "external-skill")
  const hookDefinition = JSON.stringify({
    hooks: { PostToolUse: [{ hooks: [{ id: "after-edit", type: "command", command: "echo edited",
      persistAfterInterrupt: true }] }] }
  })
  for (const skill of [join(source, managedSkill), externalSkill]) {
    await mkdir(join(skill, "hooks"), { recursive: true })
    await writeFile(join(skill, "SKILL.md"), "---\nname: migration-history\ndescription: Migration fixture\n---\n")
    await writeFile(join(skill, "hooks", "hooks.json"), hookDefinition)
  }
  const historical = await add(window, source, "历史附件", "#950101", [join(source, managedSkill), externalSkill])
  const trackedName = join("project-workspaces", "tracked-history", "app.ts")
  const deletedName = join(dirname(trackedName), "deleted.ts")
  const oldFile = join(source, trackedName)
  const externalFile = join(hookRepo, "external.ts")
  const snapshot = { ts: "2026-01-01T00:00:00Z", exists: true, content: "曾编辑 " + oldFile }
  const trackedMetadata = root => ({
    llmModifiedFiles: [join(root, trackedName), "relative.ts", externalFile],
    llmRecentlyRevertedFiles: [join(root, deletedName)],
    llmFileHistory: { [join(root, trackedName)]: [snapshot] }
  })
  await mkdir(dirname(oldFile), { recursive: true })
  await writeFile(oldFile, "tracked file contents")
  const seedDb = new DatabaseSync(join(source, "cmbcoworkagent.sqlite"))
  let originalHookKeys
  let externalHookKey
  try {
    const row = seedDb.prepare("SELECT metadata FROM threads WHERE thread_id=?").get(historical.id)
    const metadata = JSON.parse(row.metadata)
    originalHookKeys = metadata.hookScope.persistentHookKeys
    assert.equal(originalHookKeys.length, 2)
    externalHookKey = originalHookKeys.find(key =>
      key.split("\u001f")[1] === externalSkill.replaceAll("\\", "/").toLowerCase())
    assert.ok(externalHookKey)
    seedDb.prepare("UPDATE threads SET metadata=? WHERE thread_id=?").run(
      JSON.stringify({ ...metadata, ...trackedMetadata(source) }), historical.id)
  } finally {
    seedDb.close()
  }
  window = await open("old-desktop")
  await check(window, source, historical)
  // Exercise the desktop writers, including the normalized project binding and Bot payload.
  const oldDirectoryLabel = "历史资料 " + source
  const displayName = oldDirectoryLabel.length <= 120 ? oldDirectoryLabel : "历史资料"
  const project = { code: "StorageQA", name: displayName, fromLean: false }
  const schedule = await window.evaluate(async ({ threadId, botId, project, message }) => {
    await window.api.threads.setChatProject(threadId, project)
    return window.api.bots.saveSchedule(botId, {
      name: project.name, message, frequency: "daily", runAtTime: "12:00", enabled: false
    })
  }, { threadId: historical.id, botId: historical.document.botId, project, message: oldDirectoryLabel })
  assert.equal(schedule.name, displayName)
  assert.equal(schedule.message, oldDirectoryLabel)
  const control = join(env.LOCALAPPDATA, "CmbCoworkAgent", "storage")
  const journal = join(control, "migration.json")
  let eventsSeen = 0
  // Read only fixture metadata. Never log PowerShell command lines, environment or file contents.
  const observe = async () => {
    let phase = "absent"
    try {
      phase = JSON.parse(await readFile(journal, "utf8")).phase
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
    const stages = await readdir(targetParent)
    const rows = (await readFile(report, "utf8")).split("\n").slice(0, -1)
    for (const line of rows.slice(eventsSeen)) {
      const [owner, event, detail, timestamp] = JSON.parse(line)
      if ((owner === "old-desktop" || owner === "maintenance") &&
        ["child-start", "child-exit", "move-confirmed", "relaunch"].includes(event)) {
        progress(owner + "/" + event, { eventSeconds: (timestamp - started) / 1000,
          ...(event.startsWith("child-") ? detail : {}) })
      }
    }
    eventsSeen = rows.length
    return { phase, stagePresent: stages.some(name => name.startsWith(".cmb-migration-")),
      targetPresent: stages.includes("CmbCoworkAgentData") }
  }
  const waitForStage = async (stage, budgetMs, completed) => {
    const start = Date.now()
    let previous
    let lastUpdate = start
    for (;;) {
      const state = await observe()
      const signature = JSON.stringify(state)
      const elapsed = Date.now() - start
      if (previous !== signature || Date.now() - lastUpdate >= 20000) {
        progress(stage, { ...state, elapsedMs: elapsed })
        previous = signature
        lastUpdate = Date.now()
      }
      if (completed(state)) {
        progress(stage + "/done", { ...state, elapsedMs: elapsed })
        return
      }
      if (elapsed >= budgetMs) throw new Error(stage + " timed out after " + elapsed + " ms: " + signature)
      await delay(250)
    }
  }
  let closed = false
  desktop.once("close", () => { closed = true })
  let ipcFinished = false
  let ipcFailure
  const moving = window.evaluate(() => window.api.storageManagement.move()).then(
    () => { ipcFinished = true },
    error => {
      ipcFinished = true
      if (!/Target (page|window).*clos|Execution context was destroyed|window (was|has been) destroyed/i.test(String(error))) {
        ipcFailure = error
      }
    }
  )
  // Preparing performs real capacity, NTFS, ACL and source-database checks before it asks
  // Electron to relaunch. Its budget is separate from the application's subsequent shutdown.
  await waitForStage("desktop/prepare", 6 * 60000, state => {
    if (ipcFailure) throw ipcFailure
    if (state.phase === "prepared") return true
    if (closed || ipcFinished) throw new Error("Move ended without a prepared migration journal")
    return false
  })
  await waitForStage("desktop/shutdown", 90000, () => {
    if (ipcFailure) throw ipcFailure
    return closed
  })
  await moving
  desktop = undefined

  let maintenanceFinished = false
  let maintenanceFailure
  const maintenance = execute(electron, args, {
    cwd: fixture, env: { ...env, CMB_TEST_PHASE: "maintenance" }, windowsHide: true,
    timeout: 7 * 60000
  }).then(() => { maintenanceFinished = true }, error => {
    maintenanceFailure = new Error("Maintenance process failed (code " + error.code +
      ", signal " + error.signal + ", killed " + error.killed + ")")
  })
  await waitForStage("maintenance", 7 * 60000 + 5000, () => {
    if (maintenanceFailure) throw maintenanceFailure
    return maintenanceFinished
  })
  await maintenance
  const record = JSON.parse(await readFile(join(control, "migration.json"), "utf8"))
  assert.equal(record.phase, "completed")
  assert.equal(record.target, target)
  assert.ok(record.preservedHooksWarning.includes(join(hooks, "post-commit")))
  const dialogs = (await readFile(report, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line))
  assert.ok(dialogs.some(([phase, event, message]) => phase === "maintenance" && event === "dialog" &&
    message.includes("数据迁移已完成") && message.includes(join(hooks, "post-commit"))))
  const visibleProgress = dialogs.find(([phase, event]) =>
    phase === "maintenance" && event === "visible-progress")?.[2] ?? []
  assert.ok(visibleProgress.some(message => /正在核对源文件（[1-9]\d*\/\d+）/.test(message)),
    "The maintenance window must show source verification counts")
  assert.ok(visibleProgress.some(message => /已复制 [1-9]\d* 个，已复用 \d+ 个/.test(message)),
    "The maintenance window must show completed copy and reuse counts")
  const originalSnapshot = await sourceSnapshot(source)
  const location = join(control, "location.json")
  const locator = await readFile(location, "utf8")
  assert.equal(JSON.parse(locator).root, target)
  await storedImage(source, historical)
  // Open the new desktop with the entire retired copy unavailable so neither the transcript
  // nor either attachment reader can silently fall back to an identical original.
  await rename(source, source + ".withheld")
  try {
    window = await open("new-desktop")
    assert.equal((await window.evaluate(() => window.api.storageManagement.state())).root, target)
    const migrated = await window.evaluate(async ({ threadId, scheduleId }) => {
      const row = await window.api.threads.get(threadId)
      const snapshot = await window.api.bots.snapshot()
      return {
        project: row.metadata.chatProject,
        schedule: snapshot.schedules.find(schedule => schedule.id === scheduleId)
      }
    }, { threadId: historical.id, scheduleId: schedule.id })
    assert.deepEqual(migrated.project, project)
    assert.equal(migrated.schedule?.name, displayName)
    assert.equal(migrated.schedule?.message, oldDirectoryLabel)
    assert.equal(migrated.schedule?.enabled, false)
    assert.equal(await readFile(join(target, trackedName), "utf8"), "tracked file contents")
    assert.equal(await readFile(join(target, deepFile), "utf8"), "已保存的附件正文")
    await check(window, target, historical)
    await assert.rejects(access(source), { code: "ENOENT" })
  } finally {
    await rename(source + ".withheld", source)
  }
  const beforeDisconnect = await add(window, target, "迁移后附件", "#1746b0")
  window = await open("after-migrated-upload")
  await check(window, target, beforeDisconnect)
  await quit()
  const cleanReceipt = join(control, "clean-main-v1.json")
  assert.match(JSON.parse(await readFile(cleanReceipt, "utf8")), /^[a-f0-9]{64}$/)
  window = await open("clean-restart")
  await check(window, target, beforeDisconnect)
  await assert.rejects(access(cleanReceipt), { code: "ENOENT" })
  assert.ok(!(await readFile(report, "utf8")).includes('"startup-full-check"'))
  await quit()
  assert.equal(await sourceSnapshot(source), originalSnapshot)

  const volumeAction = async action => {
    if (imagePath) {
      await execute("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-File", join(repo, "tests", "storage-test-volume.ps1"),
        "-Action", action, "-ImagePath", imagePath, "-MountRoot", externalParent
      ], { windowsHide: true, timeout: 120000 })
    } else if (action === "Dismount") {
      await rename(target, target + ".test-offline")
    } else {
      await rename(target + ".test-offline", target)
    }
  }
  const recoverAfterOutage = async kind => {
    const phase = "offline-" + kind
    const signal = retrySignal + "-" + kind
    const offlineEvents = async () => {
      const lines = (await readFile(report, "utf8")).trim().split("\n")
      return lines.map(line => JSON.parse(line)).filter(([name]) => name === phase)
    }
    let running
    if (desktop) {
      const identity = await desktop.evaluate(({ app }) => ({ pid: process.pid, profile: app.getPath("userData") }))
      assert.equal(identity.profile, profile)
      running = { pid: identity.pid, exited: false, termination: "exited on device loss" }
      running.closed = new Promise(resolve => desktop.once("close", () => {
        running.exited = true
        resolve()
      }))
    }
    progress(phase + "/dismount")
    await volumeAction("Dismount")
    let offlineRun
    try {
      const unreachable = imagePath ? targetDrive : target
      await assert.rejects(access(unreachable), { code: "ENOENT" })
      progress(phase + "/target-unavailable")
      await access(join(source, "cmbcoworkagent.sqlite"))
      if (running) {
        if (!running.exited) {
          const upload = window.evaluate(async botId => {
            const files = await window.api.bots.attachFileBytes(botId, [{
              fileName: "offline-test.txt", bytes: new TextEncoder().encode("offline write").buffer
            }], 24000)
            return files.length ? "accepted" : "rejected"
          }, historical.document.botId).catch(() => "rejected or desktop closed")
          running.upload = await Promise.race([upload, delay(5000, "still pending at termination")])
          assert.notEqual(running.upload, "accepted", "The desktop accepted an upload to a missing disk")
        }
        assert.equal(await sourceSnapshot(source), originalSnapshot)
        if (!running.exited) {
          try {
            process.kill(running.pid, "SIGKILL")
            running.termination = "test terminated disconnected Electron main process"
          } catch (error) {
            if (error.code !== "ESRCH") throw error
          }
        }
        const timeout = AbortSignal.timeout(30000)
        await Promise.race([running.closed, new Promise((_, reject) => {
          timeout.addEventListener("abort", () => reject(new Error("Disconnected Electron did not exit")), { once: true })
        })])
        desktop = undefined
        await assert.rejects(access(unreachable), { code: "ENOENT" })
      }
      offlineRun = execute(electron, args, {
        cwd: fixture, env: { ...env, CMB_TEST_PHASE: phase, CMB_TEST_RETRY_SIGNAL: signal },
        windowsHide: true, timeout: 150000
      })
      // Verify the production recovery dialog while the complete retired source is available.
      const waitForRecovery = async () => {
        const until = Date.now() + 90000
        for (;;) {
          const events = await offlineEvents()
          assert.ok(!events.some(([, event]) => event === "browser-window"))
          const recovery = events.find(([, event]) => event === "recovery")
          if (recovery) {
            assert.ok(recovery[2].detail.includes(target))
            assert.ok(recovery[2].buttons.includes("重试"))
            progress(phase + "/recovery-dialog")
            return
          }
          assert.ok(Date.now() < until, "Timed out waiting for target-offline recovery")
          await delay(200)
        }
      }
      await Promise.race([waitForRecovery(), offlineRun.then(() => {
        throw new Error("Desktop exited before recovery")
      })])
      assert.equal(await sourceSnapshot(source), originalSnapshot)
      assert.equal(await readFile(location, "utf8"), locator)
    } finally {
      try {
        await volumeAction("Remount")
        progress(phase + "/remounted")
      } finally {
        await writeFile(signal, "retry")
        if (offlineRun) await offlineRun
      }
    }
    const events = (await offlineEvents()).map(([, name]) => name)
    assert.deepEqual(events, ["dialog", "recovery", "retry", "relaunch"])
    assert.equal(await device(targetParent), targetDevice)
    assert.equal(await readFile(location, "utf8"), locator)
    return { recovery: events, termination: running?.termination, offlineUpload: running?.upload }
  }

  const cold = await recoverAfterOutage("cold")
  window = await open("recovered-desktop")
  assert.equal((await window.evaluate(() => window.api.storageManagement.state())).root, target)
  await check(window, target, historical)
  await check(window, target, beforeDisconnect)
  const afterReconnect = await add(window, target, "恢复后附件", "#075a24")
  const all = [historical, beforeDisconnect, afterReconnect]
  window = await open("restart-after-cold-recovery")
  await check(window, target, afterReconnect)
  let runningOutage
  if (imagePath) {
    await check(window, target, historical)
    await check(window, target, beforeDisconnect)
    runningOutage = await recoverAfterOutage("running")
    window = await open("restart-after-running-outage")
    assert.equal((await window.evaluate(() => window.api.storageManagement.state())).root, target)
    for (const item of all) await check(window, target, item)
    const afterRunningOutage = await add(window, target, "运行中掉线恢复后", "#6a357a")
    all.push(afterRunningOutage)
    window = await open("final-restart")
    await check(window, target, afterRunningOutage)
  }
  await quit()
  await assertCustomHooks()

  const finalSnapshot = await sourceSnapshot(source)
  assert.equal(finalSnapshot, originalSnapshot, "The retired source tree was modified")
  for (const item of all) {
    const image = await storedImage(target, item)
    if (item !== historical) {
      await assert.rejects(access(join(source, relative(target, image))), { code: "ENOENT" })
      await assert.rejects(access(join(source, item.document.directory)), { code: "ENOENT" })
    }
  }
  let sourceRequestDigest
  const openReadOnly = path => new DatabaseSync("file:" +
    encodeURIComponent(toNamespacedPath(path)) + "?vfs=win32-longpath&immutable=1", { readOnly: true })
  for (const dir of [source, target]) {
    const db = openReadOnly(join(dir, "cmbcoworkagent.sqlite"))
    const bots = openReadOnly(join(dir, "bots", "control.sqlite"))
    try {
      const rowWithHistory = db.prepare("SELECT metadata FROM threads WHERE thread_id=?").get(historical.id)
      const metadata = JSON.parse(rowWithHistory.metadata)
      assert.deepEqual(metadata.hookScope.persistentHookKeys, dir === source ? originalHookKeys : [externalHookKey])
      assert.equal(await readFile(join(dir, managedSkill, "hooks", "hooks.json"), "utf8"), hookDefinition)
      for (const [field, expected] of Object.entries(trackedMetadata(dir))) {
        assert.deepEqual(metadata[field], expected, "Unexpected migrated " + field)
      }
      const row = db.prepare("SELECT request_digest, images_json FROM chat_image_messages WHERE thread_id=? AND message_id=?")
        .get(historical.id, historical.messageId)
      const receipt = JSON.parse(row.images_json)
      assert.equal(receipt.phase, "succeeded")
      assert.equal(receipt.preparedText, historical.text)
      assert.deepEqual(receipt.images, [{ id: historical.imageId, slot: 0, filename: historical.filename }])
      const expectedDigest = "v3:" + digest(JSON.stringify([
        historical.text, [[historical.imageId, 0, historical.filename]], null, null,
        false, false, receipt.scope.workspace, receipt.scope.incarnation
      ]))
      assert.equal(row.request_digest, expectedDigest)
      if (dir === source) sourceRequestDigest = row.request_digest
      else assert.equal(row.request_digest, sourceRequestDigest)
      for (const thread of all) {
        const present = dir === target || thread === historical
        assert.equal(!!db.prepare("SELECT 1 FROM threads WHERE thread_id=?").get(thread.id), present)
        assert.equal(!!db.prepare("SELECT 1 FROM thread_messages WHERE thread_id=? AND message_id=?")
          .get(thread.id, thread.messageId), present)
        const doc = thread.document
        const input = bots.prepare("SELECT payload FROM bot_input_files WHERE bot_id=? AND id=?")
          .get(doc.botId, doc.inputId)
        assert.equal(Boolean(input), present)
        if (input) {
          const retained = JSON.parse(input.payload)
          assert.equal(retained.filename, doc.fileName)
          assert.equal(retained.attachment.filePath, doc.filePath)
          assert.equal(retained.filePath, join(dir, doc.directory, ".bot-deliveries", doc.sha256, doc.fileName))
          assert.equal(digest(await readFile(retained.filePath)), doc.sha256)
        }
      }
    } finally {
      bots.close()
      db.close()
    }
  }
  // Exercise the selective settings and the packaged cold-start router in a real desktop.
  // Run this after whole-dataset assertions so the two features have independent evidence.
  const selectiveParent = join(fixture, "会话资料")
  await mkdir(selectiveParent)
  env.CMB_TEST_DEST = selectiveParent
  window = await open("selective-settings")
  await window.getByRole("button", {name: "自定义设置", exact: true}).click()
  await window.getByRole("button", {name: "存储管理", exact: true}).click()
  await window.getByRole("button", {name: "添加会话存储位置"}).click()
  await window.getByRole("heading", {name: "移动历史会话"}).waitFor({timeout: 90000})
  const [library] = (await window.evaluate(() => window.api.storageManagement.threadLibraries())).libraries
  assert.equal(dirname(library.root), selectiveParent)
  await window.getByLabel("新建会话的文件保存到").selectOption(library.root)
  await window.waitForFunction(async root => (await window.api.storageManagement.threadLibraries()).defaultRoot === root, library.root)
  await window.getByRole("combobox", {name: /目标位置/}).selectOption(library.root)
  await window.getByRole("button", {name: "按大小列出会话"}).click()
  await window.getByLabel("搜索会话").fill(historical.id)
  const selected = window.locator("section").filter({has: window.getByRole("heading", {name:"会话存储",exact:true})}).getByRole("checkbox")
  assert.equal(await selected.count(), 1)
  await selected.check()
  const shutdown = desktop.waitForEvent("close", {timeout: 90000})
  await window.getByRole("button", {name: /预览移动/}).click()
  await shutdown
  desktop = undefined
  await execute(electron, args, {cwd: fixture, env: {...env, CMB_TEST_PHASE: "selective-maintenance"},
    windowsHide: true, timeout: 180000})
  await assert.rejects(access(join(target,".cmb-thread-transfer.json")), {code: "ENOENT"})
  window = await open("selective-verify")
  await assertThreadOpens(window, historical)
  await assertDocumentOpens(window, historical, target)
  await assertThreadOpens(window, beforeDisconnect)
  const selectedImage = await storedImage(library.root, historical)
  await assert.rejects(access(join(target,relative(library.root, selectedImage))), {code: "ENOENT"})
  await storedImage(target, beforeDisconnect)
  const fresh = await createTestThread(window, fixture, "新建到会话盘", "#8a5517")
  const freshImage = await storedImage(library.root, fresh)
  await assert.rejects(access(join(target,relative(library.root, freshImage))), {code: "ENOENT"})
  await quit()
  await assertCustomHooks()
  const evidence = {
    selectiveSettingsAndDesktopRestartVerified: true,
    sourceDrive, targetDrive, sourceDevice, targetDevice, sameVolume,
    historicalDataOpenedWithEntireOldRootUnavailable: true, customGitHooksPreserved: true,
    migrationProgressVisible: true, trackedFileHistoryVerified: true, threadHookScopeVerified: true,
    chatProjectAndBotScheduleVerified: true,
    sentImageStatus: "succeeded", sentImageRequestDigest: sourceRequestDigest,
    outage: imagePath ? "target VHD detached after clean quit" : "fixture directory renamed after clean quit",
    recovery: cold.recovery, runningOutage, sourceTreeBefore: originalSnapshot,
    sourceTreeAfter: finalSnapshot,
    threads: all.map(item => ({
      id: item.id, messageId: item.messageId, imageSha256: item.attachmentSha256,
      documentThreadId: item.document.threadId, documentInputId: item.document.inputId,
      documentSha256: item.document.sha256, onlyInTarget: item !== historical
    }))
  }
  if (process.env.CMB_STORAGE_TEST_EVIDENCE) {
    await writeFile(process.env.CMB_STORAGE_TEST_EVIDENCE, JSON.stringify(evidence, null, 2))
  }
  console.log("PASS Windows desktop migration and target-offline recovery.", JSON.stringify(evidence))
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
