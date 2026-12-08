// Run after npm run build. Exercise the shipped synchronous bootstrap in real Electron processes.
// Most cases stop at admission. The late-open case runs the isolated business entry.
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { access, copyFile, mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import { dirname, join, toNamespacedPath } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

if (process.platform !== "win32") process.exit(0)
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const bundled = process.env.CMB_STORAGE_TEST_ENTRY || join(root, "out", "main", "index.js")
await access(bundled.match(/^(.+?\.asar)(?:[\\/]|$)/i)?.[1] ?? bundled)
const electron = process.env.CMB_STORAGE_TEST_ELECTRON || createRequire(import.meta.url)("electron")
const execute = promisify(execFile)
const fixture = await realpath(await mkdtemp(join(tmpdir(), "cmb-electron-storage-startup-")))
try {
  const home = join(fixture, "user")
  const parent = join(fixture, "a".repeat(120), "b".repeat(120), "工作 #100%")
  const control = join(fixture, "local")
  const electronProfile = join(fixture, "electron")
  await Promise.all(
    [home, parent, control, electronProfile].map((dir) => mkdir(dir, { recursive: true }))
  )
  const harness = join(fixture, "main.cjs")
  const report = join(fixture, "observed.json")
  await writeFile(
    harness,
    `
const { app, dialog } = require("electron")
const { writeFileSync, renameSync } = require("node:fs")
const Module = require("node:module")
const messages = []
const save = () => writeFileSync(process.env.STORAGE_TEST_REPORT, JSON.stringify(messages))
save()
const remember = value => { messages.push(value); save() }
const load = Module._load
Module._load = function (id) {
  if (id === "./application.js") {
    remember("business")
    if (process.env.STORAGE_TEST_LATE_OPEN) {
      const db = process.env.STORAGE_TEST_LATE_OPEN
      renameSync(db, db + ".unavailable")
      return load.apply(this, arguments)
    }
    app.whenReady().then(() => app.exit(0))
    return {}
  }
  return load.apply(this, arguments)
}
app.setPath("userData", process.env.STORAGE_TEST_ELECTRON_PROFILE)
app.setPath("sessionData", process.env.STORAGE_TEST_ELECTRON_PROFILE)
if (process.env.STORAGE_TEST_LATE_OPEN) {
  app.commandLine.appendSwitch("host-resolver-rules", "MAP * ~NOTFOUND, EXCLUDE localhost")
  global.fetch = async () => { throw new Error("External fetch disabled for isolated storage smoke") }
}
dialog.showMessageBox = async opts => {
  remember(opts.title)
  const repair = process.env.STORAGE_TEST_REPAIR && opts.title === "数据存储恢复"
  return {response: opts.title === "应用数据位置" ? 1 : repair ? opts.buttons.indexOf("定位原数据目录") : opts.cancelId}
}
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [process.env.STORAGE_TEST_REPAIR || process.env.STORAGE_TEST_PARENT] })
app.relaunch = () => remember("relaunch")
require(process.env.STORAGE_TEST_ENTRY)
`
  )
  const env = {
    ...process.env,
    USERPROFILE: home,
    HOME: home,
    LOCALAPPDATA: control,
    APPDATA: join(fixture, "roaming"),
    CMB_COWORK_AGENT_HOME: "",
    STORAGE_TEST_ENTRY: bundled,
    STORAGE_TEST_REPORT: report,
    STORAGE_TEST_PARENT: parent,
    STORAGE_TEST_ELECTRON_PROFILE: electronProfile
  }
  delete env.ELECTRON_RUN_AS_NODE
  const run = async (extra = {}) => {
    await execute(electron, [`--user-data-dir=${electronProfile}`, harness], {
      env: { ...env, ...extra },
      windowsHide: true,
      timeout: 120000
    })
    return JSON.parse(await readFile(report, "utf8"))
  }
  assert.ok(parent.length > 260)
  assert.deepEqual(await run(), ["应用数据位置", "relaunch"])
  const selected = join(parent, "CmbCoworkAgentData")
  const locator = JSON.parse(
    await readFile(join(control, "CmbCoworkAgent", "storage", "location.json"), "utf8")
  )
  assert.equal(locator.root, selected)
  assert.deepEqual(await run(), ["business"])
  const lateOpen = join(selected, "cmbcoworkagent.sqlite")
  assert.deepEqual(await run({ STORAGE_TEST_LATE_OPEN: lateOpen, CMB_TASK_CARDS_MOCK: "1" }), [
    "business", "数据存储恢复"
  ])
  await assert.rejects(access(lateOpen), { code: "ENOENT" })
  await rename(lateOpen + ".unavailable", lateOpen)
  const pointer = join(control, "CmbCoworkAgent", "storage", "location.json")
  await writeFile(pointer, "{")
  assert.deepEqual(await run({ STORAGE_TEST_REPAIR: selected }), ["数据存储恢复", "relaunch"])
  assert.equal(JSON.parse(await readFile(pointer, "utf8")).datasetId, locator.datasetId)
  assert.deepEqual(await run(), ["business"])
  await rename(selected, selected + "-offline")
  assert.deepEqual(await run(), ["数据存储恢复"])
  await assert.rejects(access(selected), { code: "ENOENT" })
  assert.deepEqual(await run({ CMB_COWORK_AGENT_HOME: join(fixture, "independent") }), ["business"])
  await rename(selected + "-offline", selected)
  const mainFile = join(selected, "cmbcoworkagent.sqlite")
  const openFixtureDb = path => new DatabaseSync("file:" + encodeURIComponent(toNamespacedPath(path)) + "?vfs=win32-longpath")
  const first = openFixtureDb(mainFile)
  first.prepare("INSERT INTO threads(thread_id,created_at,updated_at) VALUES('first-history',1,1)").run()
  first.close()
  assert.deepEqual(await run(), ["business"])
  await rename(mainFile, mainFile + ".saved")
  assert.deepEqual(await run(), ["数据存储恢复"])
  await assert.rejects(access(mainFile), { code: "ENOENT" })
  await writeFile(mainFile, "damaged")
  assert.deepEqual(await run(), ["数据存储恢复"])
  assert.equal(await readFile(mainFile, "utf8"), "damaged")
  await rm(mainFile)
  const empty = openFixtureDb(mainFile)
  empty.exec("CREATE TABLE threads(thread_id TEXT PRIMARY KEY)")
  empty.close()
  assert.deepEqual(await run(), ["数据存储恢复"])
  await rename(mainFile + ".saved", mainFile + ".bak")
  assert.deepEqual(await run(), ["business"])
  await rm(mainFile + ".bak")
  await rm(mainFile)
  const migrated = JSON.stringify({
    ...locator,
    generation: 2,
    lastTransactionId: "synthetic-move"
  })
  await Promise.all([pointer, pointer + ".authority"].map((file) => writeFile(file, migrated)))
  const sqlite = openFixtureDb(mainFile)
  sqlite.exec(
    "PRAGMA page_size=1024; CREATE TABLE threads(thread_id TEXT PRIMARY KEY); " +
      "CREATE TABLE other(data BLOB); INSERT INTO other VALUES(zeroblob(5000))"
  )
  const row = sqlite.prepare("SELECT rootpage FROM sqlite_schema WHERE name='other'").get()
  sqlite.close()
  const proofSchema = "CREATE TABLE storage_migration_proofs_v1(transaction_id TEXT PRIMARY KEY)"
  await copyFile(mainFile, mainFile + ".bak")
  const staleBackup = openFixtureDb(mainFile + ".bak")
  try {
    staleBackup.exec(proofSchema)
    staleBackup.prepare("INSERT INTO storage_migration_proofs_v1 VALUES(?)").run("prior-move")
  } finally {
    staleBackup.close()
  }
  // Both DBs have healthy pages and a real threads table. Neither belongs to this generation.
  const replacement = await readFile(mainFile)
  assert.deepEqual(await run(), ["数据存储恢复"])
  assert.deepEqual(await readFile(mainFile), replacement)
  const published = openFixtureDb(mainFile)
  try {
    published.exec(proofSchema)
    published.prepare("INSERT INTO storage_migration_proofs_v1 VALUES(?)").run("synthetic-move")
  } finally {
    published.close()
  }
  assert.deepEqual(await run(), ["business"])
  const damaged = await readFile(mainFile)
  damaged[(Number(row.rootpage) - 1) * 1024] = 255
  await writeFile(mainFile, damaged)
  assert.deepEqual(await run(), ["数据存储恢复"])
  assert.deepEqual(await readFile(mainFile), damaged)
  console.log(
    "PASS Windows Electron startup: first selection, relaunch, offline recovery, isolated deployment, published/foreign/corrupt database admission"
  )
} finally {
  await rm(fixture, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 })
}
