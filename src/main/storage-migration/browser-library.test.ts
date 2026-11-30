import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  listBrowserScriptLibraryEntries,
  readBrowserScriptLibraryScript,
  resetBrowserScriptLibraryForTests,
  saveBrowserScriptLibraryEntry,
  setBrowserScriptLibraryRootForTests
} from "../browser/record/common/browser-script-library-service"
import {
  disposeSharedBrowserScriptExecutionConnection,
  executeRecordingScriptInBuiltinBrowser
} from "../browser/record/common/browser-script-execution-service"
import { migrateBrowserScriptLibrary } from "./browser-library"
import { scanStorageTree } from "./filesystem"
import { validateDataFiles } from "./validate"

const connect = vi.hoisted(() => vi.fn())
vi.mock("playwright", () => ({ chromium: { connectOverCDP: connect } }))
vi.mock("../browser/cdp/browser-cdp", () => ({ getCurrentBrowserCdpPort: () => 41417 }))
vi.mock("../browser/core/browser-service-registry", () => ({
  getGlobalBrowserService: () => ({
    requestPanel: vi.fn(),
    waitForDeviceViewport: vi.fn(),
    prepareTarget: async () => ({ sessionId: "app-browser", url: "https://example.com" })
  })
}))

let temp: string
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "cmb-browser-move-")))
})
afterEach(async () => {
  resetBrowserScriptLibraryForTests()
  await disposeSharedBrowserScriptExecutionConnection()
  await rm(temp, { recursive: true, force: true })
})

async function moveAndRetire(source: string, target: string): Promise<void> {
  const tree = await scanStorageTree(source)
  await cp(source, target, { recursive: true })
  await validateDataFiles(source, target, target, tree)
  await rename(source, source + "-offline")
}

it("replays a library upload from the published workspace after two retired roots", async () => {
  const first = join(temp, "first"),
    second = join(temp, "second"),
    third = join(temp, "third")
  const workspace = join(first, "designworkbench", "requirements", "req-77")
  const external = join(temp, "external")
  const script = "// " + workspace + '\nawait page.locator("#avatar").setInputFiles("upload.txt");'
  for (const dir of [workspace, external]) {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, "upload.txt"), dir)
  }
  const db = new DatabaseSync(join(first, "cmbcoworkagent.sqlite"))
  db.exec("CREATE TABLE threads(thread_id TEXT PRIMARY KEY)")
  db.close()
  setBrowserScriptLibraryRootForTests(join(first, "browser"))
  for (const path of [workspace, external]) {
    await saveBrowserScriptLibraryEntry({
      displayName: path,
      description: workspace,
      recordingSource: "script",
      workspacePath: path,
      script
    })
  }

  await moveAndRetire(first, second)
  await moveAndRetire(second, third)
  const published = join(third, "requirements", "req-77")
  const upload = vi.fn(async (path: string) => readFile(path, "utf8"))
  const page = {
    title: () => "Example",
    url: () => "https://example.com",
    locator: () => ({ setInputFiles: upload })
  }
  connect.mockResolvedValue({
    contexts: () => [{ pages: () => [page] }],
    isConnected: () => true,
    disconnect: vi.fn()
  })
  setBrowserScriptLibraryRootForTests(join(third, "browser"))
  const entries = await listBrowserScriptLibraryEntries()
  expect(entries).toHaveLength(2)
  for (const entry of entries) {
    const expectedPath = entry.displayName === external ? external : published
    expect(entry.workspacePath).toBe(expectedPath)
    expect(entry.description).toBe(workspace)
    const saved = await readBrowserScriptLibraryScript(entry)
    expect(saved).toBe(script)
    await executeRecordingScriptInBuiltinBrowser({ ...entry, script: saved })
    expect(upload).toHaveBeenLastCalledWith(join(expectedPath, "upload.txt"))
    expect(await upload.mock.results.at(-1)?.value).toBe(entry.displayName)
  }
})

it.each(["legacy-array", "unversioned", "v1"])("preserves opaque %s metadata", async (layout) => {
  const file = join(temp, "browser.json")
  const entry = {
    workspacePath: "old",
    fileName: "one.spec.ts",
    displayName: "old",
    createdAt: "2026-01-01",
    url: "https://example.com/old",
    extras: { workspacePath: "old", token: "old" }
  }
  const encode = (workspacePath: string) => {
    const entries = [{ ...entry, workspacePath }, { workspacePath: "old" }, null]
    return layout === "legacy-array"
      ? entries
      : {
          ...(layout === "v1" && { version: 1 }),
          entries,
          workspacePath: "old"
        }
  }
  await writeFile(file, JSON.stringify(encode("old")))
  await migrateBrowserScriptLibrary(file, (path) => (path === "old" ? "new" : path))
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual(encode("new"))
})

it("preserves unrecognized files and stops before converting a future library needing a move", async () => {
  const file = join(temp, "browser.json")
  const entry = { workspacePath: "old", createdAt: "today", displayName: "ok", fileName: "f" }
  const future = JSON.stringify({ version: 2, entries: [entry] }, null, 4)
  for (const raw of ["{", ' { "bookmarks": [] } ', future]) {
    await writeFile(file, raw)
    await migrateBrowserScriptLibrary(file, (path) => path)
    expect(await readFile(file, "utf8")).toBe(raw)
  }
  await expect(migrateBrowserScriptLibrary(file, () => "new")).rejects.toThrow("版本")
  expect(await readFile(file, "utf8")).toBe(future)
})
