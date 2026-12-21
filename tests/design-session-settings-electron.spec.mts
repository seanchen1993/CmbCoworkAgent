import assert from "node:assert/strict"
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { build } from "esbuild"
import { _electron as electron, type ElectronApplication } from "playwright"

const root = process.cwd()
const preloadDir = resolve("out/preload")
const preload = await access(join(preloadDir, "index.cjs")).then(
  () => join(preloadDir, "index.cjs"),
  () => join(preloadDir, "index.js")
)
await access(preload)
const cache = resolve("node_modules/.cache")
await mkdir(cache, { recursive: true })
const fixture = await mkdtemp(join(cache, "design-settings-electron-"))
let application: ElectronApplication | undefined
try {
  const entry = join(fixture, "main.cjs")
  const htmlPath = join(fixture, "index.html")
  await writeFile(htmlPath, '<!doctype html><meta charset="utf-8"><title>Design settings</title>')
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
          publish: (change) => win.webContents.send("design:sessions-changed", change)
        });
        manager.create({ id: "ds_settings", meta: { id: "ds_settings", title: "Design", createdAt: 1 },
          workspacePath: null, state: createDesignState() });
        registerDesignSessionSettingsHandler(ipcMain, (event, id) => {
          if (id !== "ds_settings" || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame)
            throw new Error("unsubscribed");
        }, (request) => manager.patchSettings(request));
        ipcMain.handle("design:session-open", (_, id) => manager.get(id));
        ipcMain.handle("design:session-start", (_, request) => manager.start(request));
        global.readPersisted = () => new DesignSessionStore(db).get("ds_settings").settings;
        await win.loadFile(${JSON.stringify(htmlPath)});
      });
    `
    }
  })
  application = await electron.launch({ args: [entry] })
  const page = await application.firstWindow()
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
