import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { build } from "esbuild"
import { _electron as electron, type ElectronApplication } from "playwright"

import { buildDesignPreload, designElectronEnv } from "./support/design-electron"

const root = process.cwd()
const cache = resolve("node_modules/.cache")
await mkdir(cache, { recursive: true })
const fixture = await mkdtemp(join(cache, "design-settings-electron-"))
let application: ElectronApplication | undefined
try {
  const preload = join(fixture, "preload.cjs")
  await buildDesignPreload(preload)
  await build({
    bundle: true,
    platform: "browser",
    alias: { "@": resolve("src/renderer/src") },
    outfile: join(fixture, "draft.js"),
    stdin: {
      resolveDir: root,
      contents: `
        import { createDesignDraft, ensureDraftSession } from "./src/renderer/src/components/design/use-design-draft"
        window.submitDraft = async () => {
          const api = window.api.design.sessions
          const changes = []
          const off = api.onGroupsChanged(event => changes.push(event))
          const group = await api.createGroup({ title: "设置测试", defaults: { defaultModelId: "builtin:test" } })
          const draft = createDesignDraft(group)
          draft.state.inputValue = "保留附件和偏好"
          draft.state.outputMode = "vector"
          draft.state.attachedFiles = [{ filename: "brief.md", filePath: "/brief.md", content: "Brief", size: 5, mimeType: "text/markdown" }]
          draft.settings = { memoryEnabled: true, outputStyle: "concise" }
          draft.state.outputMode = "html"
          const before = await api.list()
          let creates = 0
          const client = { create: request => { creates++; return api.create(request) } }
          const send = () => ensureDraftSession(draft, null, client)
          const [first, second] = await Promise.all([send(), send()])
          const after = await api.list()
          const directory = await api.listGroups()
          off()
          return { before, after, creates, first, second, changes, group, directory }
        }
      `
    }
  })
  const entry = join(fixture, "main.cjs")
  const htmlPath = join(fixture, "index.html")
  await writeFile(
    htmlPath,
    '<!doctype html><meta charset="utf-8"><title>Design settings</title><script src="draft.js"></script>'
  )
  await build({
    outfile: entry,
    bundle: true,
    format: "cjs",
    platform: "node",
    packages: "external",
    stdin: {
      resolveDir: root,
      contents: `
      const { app, BrowserWindow, ipcMain } = require("electron");
      const { DatabaseSync } = require("node:sqlite");
      const { NativeSqliteAdapter } = require("./src/main/db/native-sqlite-adapter");
      const { DesignSessionStore } = require("./src/main/services/design/session-store");
      const { DesignRunManager } = require("./src/main/services/design/run-manager");
      const { registerDesignSessionSettingsHandler } = require("./src/main/ipc/design-session-settings");
      const { createDesignState } = require("./src/shared/managed-design-session");
      app.setPath("userData", ${JSON.stringify(join(fixture, "profile"))});
      app.whenReady().then(async () => {
        const db = new NativeSqliteAdapter(new DatabaseSync(${JSON.stringify(join(fixture, "design.sqlite"))}));
        const store = new DesignSessionStore(db);
        const win = new BrowserWindow({ show: false, webPreferences: { preload: ${JSON.stringify(preload)}, contextIsolation: true } });
        const manager = new DesignRunManager(store, {
          abort: () => {}, finalize: (event) => event,
          execute: async (_request, _id, emit, snapshot) => {
            global.observed = snapshot.settings;
            emit({ type: "done", html: "<!DOCTYPE html><html><body>Design</body></html>" });
          },
          publishGroups: (change) => win.webContents.send("design:groups-changed", change),
          publish: (change) => win.webContents.send("design:sessions-changed", change)
        });
        manager.create({ id: "ds_settings", meta: { id: "ds_settings", title: "Design", createdAt: 1 },
          workspacePath: null, state: createDesignState() });
        registerDesignSessionSettingsHandler(ipcMain, (event, id) => {
          if (id !== "ds_settings" || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame)
            throw new Error("unsubscribed");
        }, (request) => manager.patchSettings(request));
        ipcMain.handle("design:groups-list", () => manager.listGroups());
        ipcMain.handle("design:group-create", (_, request) => manager.createGroup(request));
        ipcMain.handle("design:sessions-list", () => manager.list());
        ipcMain.handle("design:session-create", (_, request) => manager.create({ ...request, workspacePath: null }));
        ipcMain.handle("design:session-open", (_, id) => manager.get(id));
        ipcMain.handle("design:session-start", (_, request) => manager.start(request));
        global.readPersisted = () => new DesignSessionStore(db).get("ds_settings").settings;
        await win.loadFile(${JSON.stringify(htmlPath)});
      });
    `
    }
  })
  application = await electron.launch({ args: [entry], env: designElectronEnv() })
  const page = await application.firstWindow()
  await page.waitForFunction(() => typeof Reflect.get(window, "submitDraft") === "function")
  const result = await page.evaluate(() => Reflect.get(window, "submitDraft")())
  assert.equal(result.before.length, 1)
  assert.equal(result.after.length, 2)
  assert.equal(result.creates, 1)
  assert.equal(result.first.id, result.second.id)
  assert.equal(result.first.meta.groupId, result.group.id)
  assert.equal(result.changes[0].groups[0].id, result.group.id)
  assert.equal(result.directory.groups[0].childCount, 1)
  const persisted = await page.evaluate(
    (id) => window.api.design.sessions.open(id),
    result.first.id
  )
  assert.deepEqual(persisted.settings, { outputStyle: "concise", memoryEnabled: true })
  assert.equal(persisted.state.selectedModelId, "builtin:test")
  assert.equal(persisted.state.attachedFiles?.[0].filename, "brief.md")
  assert.equal(persisted.state.inputValue, "保留附件和偏好")
  await page.evaluate(async () => {
    const sessions = window.api.design.sessions
    await sessions.open("ds_settings")
    if (!sessions.patchSettings) throw new Error("Design settings preload is missing")
    await sessions.patchSettings({
      id: "ds_settings",
      expectedRevision: 0,
      patch: { outputStyle: "concise", memoryEnabled: true }
    })
    await sessions.start({
      requestId: "test",
      designSessionId: "ds_settings",
      prompt: "Generate",
      kind: "agent"
    })
  })
  assert.deepEqual(
    await application.evaluate(() =>
      (globalThis as unknown as { readPersisted(): unknown }).readPersisted()
    ),
    { outputStyle: "concise", memoryEnabled: true }
  )
  assert.deepEqual(
    await application.evaluate(() => (globalThis as unknown as { observed?: unknown }).observed),
    { outputStyle: "concise", memoryEnabled: true }
  )
  console.log("Design settings passed through production preload, IPC, storage and the managed run")
} finally {
  try {
    await application?.close()
  } finally {
    await rm(fixture, { recursive: true, force: true })
  }
}
