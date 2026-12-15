/** Verify native WebContentsView bounds against the real browser confirmation bar and segmented controls. */
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { build } from "esbuild"
import { compile } from "@tailwindcss/node"
import { Scanner } from "@tailwindcss/oxide"
import { _electron as electron, type ElectronApplication } from "playwright"
import type { BrowserWindow, Rectangle } from "electron"
import type { BrowserService } from "../src/main/browser/core/browser-service"
import type { BrowserState } from "../src/shared/browser-types"

declare global {
  var layoutTest: { window: BrowserWindow; service: BrowserService; visibilityHistory: boolean[] }
}

type NativeState = Pick<BrowserState, "visible" | "url" | "error"> & { bounds: Rectangle }

const root = process.cwd()
await fs.mkdir(path.join(root, "node_modules/.cache"), { recursive: true })
const directory = await fs.mkdtemp(path.join(root, "node_modules/.cache/design-confirmation-"))
const profile = await fs.mkdtemp(path.join(os.tmpdir(), "design-confirmation-"))
let application: ElectronApplication | undefined
try {
  const cssBase = path.join(root, "src/renderer/src")
  const compiler = await compile(await fs.readFile(path.join(cssBase, "index.css"), "utf8"), {
    base: cssBase,
    onDependency: () => {},
    shouldRewriteUrls: true
  })
  const scanner = new Scanner({
    sources: [{ base: cssBase, pattern: "**/*.{tsx,ts}", negated: false }]
  })
  const css = compiler
    .build(scanner.scan())
    .replace(/url\((['"]?)([^)'"\s]+)\1\)/g, (original, _quote, url) =>
      /^(?:data:|https?:|file:|#|\/)/i.test(url)
        ? original
        : `url("${pathToFileURL(path.resolve(cssBase, url)).href}")`
    )
  await fs.writeFile(path.join(directory, "style.css"), css)
  await build({
    stdin: {
      resolveDir: root,
      loader: "tsx",
      contents: `
        import React, {useState} from 'react';
        import {createRoot} from 'react-dom/client';
        import {BrowserPanel} from './src/renderer/src/components/browser/BrowserPanel';
        import {OverlayDrawer} from './src/renderer/src/components/panels/OverlayDrawer';
        import {useBrowserViewLifecycle} from './src/renderer/src/components/browser/useBrowserViewLifecycle';
        import {setBrowserPageConfirmation,clearBrowserPageConfirmation,updateBrowserPageConfirmation} from './src/renderer/src/lib/browser-page-confirmation';
        function Fixture(){
          const [open,setOpen]=useState(true);
          useBrowserViewLifecycle({currentThreadId:null,harnessSessionThreadId:null,mainView:'design',
            rightPanelCollapsed:true,isAgentFocusActive:false,overlayModule:open?'browser':null,onRequestBrowserPanel:()=>{}});
          const close=()=>{clearBrowserPageConfirmation('layout');setOpen(false)};
          const showConfirmation=()=>setBrowserPageConfirmation({id:'layout',phase:'ready',
            title:'选择当前网页的用途',selectedTarget:'edit',
            targets:[
              {id:'edit',label:'基于此页编辑',confirmLabel:'确认页面并编辑',busyLabel:'编辑中…',hint:'确认编辑网页'},
              {id:'reference',label:'添加为页面参考',confirmLabel:'确认并添加参考',busyLabel:'添加中…',
                hint:'确认后会保留当前已打开页面的快照以及本地资源。'.repeat(8)}
            ],
            message:'',onConfirm:()=>{},onCancel:close,
            onSelectTarget:selectedTarget=>updateBrowserPageConfirmation('layout',{selectedTarget})});
          return <div style={{height:'100vh',position:'relative'}}><div style={{height:48}}>
            <button onClick={showConfirmation}>开始确认</button>
            <button onClick={()=>setOpen(true)}>打开浏览器</button></div>
            <OverlayDrawer open={open} title="内置浏览器" onClose={close}>
              <BrowserPanel workspacePath={${JSON.stringify(directory)}} initialUrl={${JSON.stringify(pathToFileURL(path.join(directory, "page.html")).href)}}/>
            </OverlayDrawer>
            </div>;
        }
        createRoot(document.getElementById('root')).render(<Fixture/>);
      `
    },
    outfile: path.join(directory, "renderer.js"),
    bundle: true,
    platform: "browser",
    jsx: "automatic",
    alias: { "@": cssBase },
    define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"test"' },
    plugins: [
      {
        name: "fixture-store",
        setup(builder) {
          builder.onLoad({ filter: /\/lib\/store\.ts$/ }, () => ({
            loader: "js",
            contents: `const state={rightModule:'browser',showCustomizeView:false};export function useAppStore(select){return select?select(state):state};useAppStore.getState=()=>state;`
          }))
        }
      }
    ]
  })
  await fs.writeFile(
    path.join(directory, "index.html"),
    '<link rel="stylesheet" href="style.css"><div id="root"></div><script src="renderer.js"></script>'
  )
  await fs.writeFile(
    path.join(directory, "page.html"),
    '<body style="background:#e0f2fe"><h1>原生浏览器页面</h1></body>'
  )
  const preload = path.join(directory, "preload.cjs")
  await build({
    stdin: {
      resolveDir: root,
      contents: `
        import { contextBridge } from 'electron';
        import { createBrowserApi } from './src/preload/browser';

        let recording = false;
        contextBridge.exposeInMainWorld('electron', { process: { platform: process.platform } });
        contextBridge.exposeInMainWorld('api', {
          browser: createBrowserApi(),
          design: {
            controlImportInteractions: async (action) => {
              recording = action === 'start' || (action === 'status' && recording);
              return { recording, count: 0 };
            }
          }
        });
      `
    },
    outfile: preload,
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["electron"]
  })
  const main = path.join(directory, "main.cjs")
  await build({
    stdin: {
      resolveDir: root,
      loader: "ts",
      contents: `
      import { app, BrowserWindow, ipcMain } from 'electron';
      import { BrowserService } from './src/main/browser/core/browser-service';
      import type {
        BrowserAttachOptions,
        BrowserBounds,
        BrowserCdpConfig,
        BrowserDownloadsChangedPayload,
        BrowserNavigateOptions,
        BrowserRecordingSession,
        BrowserScriptExecutionState,
        BrowserViewportUpdate
      } from './src/shared/browser-types';

      const profile = process.env.DESIGN_CONFIRMATION_PROFILE!;
      app.setPath('userData', profile);
      app.setPath('downloads', profile);
      app.whenReady().then(() => {
        const window = new BrowserWindow({
          width: 1000,
          height: 800,
          webPreferences: { preload: ${JSON.stringify(preload)} }
        });
        const service = new BrowserService(() => window);
        globalThis.layoutTest = { window, service, visibilityHistory: [] };
        ipcMain.handle('browser:attach', (_event, options?: BrowserAttachOptions) => service.attach(options));
        ipcMain.handle('browser:detach', () => service.detach());
        ipcMain.handle('browser:navigate', (_event, url: string, options?: BrowserNavigateOptions) =>
          service.navigate(url, options)
        );
        ipcMain.handle('browser:getState', () => service.getState());
        ipcMain.handle('browser:setZoomFactor', (_event, zoomFactor: number) =>
          service.setZoomFactor(zoomFactor)
        );
        ipcMain.handle('browser:setBounds', (_event, bounds: BrowserBounds, visible?: boolean) => {
          const state = service.setBounds(bounds, visible);
          globalThis.layoutTest.visibilityHistory.push(state.visible);
          return state;
        });
        ipcMain.handle('browser:setViewport', async (_event, update: BrowserViewportUpdate) => {
          const state = await service.setViewport(update);
          globalThis.layoutTest.visibilityHistory.push(state.visible);
          return state;
        });
        ipcMain.on('browser:disposeAllForRendererUnload', (event) => {
          if (!window.isDestroyed() && event.sender.id === window.webContents.id) service.disposeAll();
        });
        ipcMain.handle('browser:getDownloads', () => service.getDownloads());
        ipcMain.handle('browser:getDownloadDirectory', () => service.getDownloadDirectory());
        ipcMain.handle('browser:restoreDownloads', (_event, snapshot: BrowserDownloadsChangedPayload) =>
          service.restoreDownloads(snapshot)
        );
        ipcMain.handle('browser:markDownloadsRead', () => service.markDownloadsRead());
        ipcMain.handle('browser:getScriptRecording', (): BrowserRecordingSession => ({
          source: 'script', status: 'idle', actions: [], script: ''
        }));
        ipcMain.handle('browser:getScriptExecutionState', (): BrowserScriptExecutionState => ({
          status: 'idle'
        }));
        ipcMain.handle('browser:isProfileImportRuntimeEnabled', () => false);
        ipcMain.handle('browser:getCdpConfig', (): BrowserCdpConfig => ({
          enabled: false, profileImportEnabled: false
        }));
        window.loadFile(${JSON.stringify(path.join(directory, "index.html"))});
      });
    `
    },
    outfile: main,
    bundle: true,
    platform: "node",
    format: "cjs",
    packages: "external"
  })
  const executablePath =
    process.platform === "darwin"
      ? path.join(root, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")
      : path.join(
          root,
          "node_modules/electron/dist",
          process.platform === "win32" ? "electron.exe" : "electron"
        )
  const environment = { ...process.env, DESIGN_CONFIRMATION_PROFILE: profile }
  delete environment.ELECTRON_RUN_AS_NODE
  application = await electron.launch({ executablePath, args: [main], env: environment })
  const page = await application.firstWindow()
  page.setDefaultTimeout(10_000)
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("console", (message) => {
    if (message.type() === "error") console.log("RENDERER", message.text())
  })
  // The native view is a child of the shell's content view, separate from its DOM.
  const nativeState = (): Promise<NativeState> =>
    application!.evaluate(() => {
      const { window, service } = globalThis.layoutTest
      const view = window.contentView.children[0]
      const state = service.getState()
      return {
        visible: state.visible,
        bounds: view.getBounds(),
        url: state.url,
        error: state.error
      }
    })
  await page.waitForFunction(() => document.querySelector("input[placeholder]"))
  for (let attempt = 0; attempt < 100 && !(await nativeState()).visible; attempt++)
    await page.waitForTimeout(50)
  assert.equal(
    (await nativeState()).visible,
    true,
    JSON.stringify({
      native: await nativeState(),
      errors,
      body: (await page.locator("body").innerText()).slice(-1200)
    })
  )
  await page.getByRole("button", { name: "开始确认", exact: true }).click()
  const bar = page.getByRole("region", { name: "选择当前网页的用途" })
  assert.equal(await bar.getByRole("button", { name: "确认页面并编辑", exact: true }).count(), 1)
  const targets = bar.getByRole("group", { name: "导入目标" })
  assert.equal(
    await targets
      .getByRole("button", { name: "基于此页编辑", exact: true })
      .getAttribute("aria-pressed"),
    "true"
  )
  assert.equal(
    await targets.getByRole("button", { name: "添加为页面参考", exact: true }).count(),
    1
  )
  const barBounds = (await bar.boundingBox())!
  let native = await nativeState()
  for (
    let attempt = 0;
    attempt < 100 && native.bounds.y < barBounds.y + barBounds.height - 1;
    attempt++
  ) {
    await page.waitForTimeout(50)
    native = await nativeState()
  }
  assert.ok(
    native.bounds.y >= barBounds.y + barBounds.height - 1,
    "native page starts below the confirmation controls"
  )
  assert.match(
    await application.evaluate(async () => {
      const contents = globalThis.layoutTest.service.getWebContents()
      if (!contents) throw new Error("Expected native browser contents")
      return contents.executeJavaScript("document.body.innerText")
    }),
    /原生浏览器页面/
  )
  await bar.getByRole("button", { name: "添加为页面参考", exact: true }).click()
  await bar.getByRole("button", { name: "确认并添加参考", exact: true }).waitFor()
  assert.equal(await bar.getByRole("button", { name: "确认页面并编辑", exact: true }).count(), 0)
  assert.equal(await bar.getByRole("button", { name: "修改链接", exact: true }).count(), 0)
  const resized = (await bar.boundingBox())!
  assert.ok(resized.height > barBounds.height, "the selected target changes the native layout")
  for (
    let attempt = 0;
    attempt < 100 && (await nativeState()).bounds.y < resized.y + resized.height - 1;
    attempt++
  )
    await page.waitForTimeout(50)
  assert.ok((await nativeState()).bounds.y >= resized.y + resized.height - 1)
  assert.equal((await nativeState()).url, native.url)
  await application.evaluate(() => {
    globalThis.layoutTest.visibilityHistory = []
  })
  await page.getByRole("button", { name: "关闭面板", exact: true }).click()
  await page
    .getByRole("dialog", { name: "内置浏览器", exact: true, includeHidden: true })
    .waitFor({ state: "detached" })
  await page.waitForTimeout(350)
  assert.equal(
    (await nativeState()).visible,
    false,
    "closing the drawer must leave no native page visible after its exit animation"
  )
  await page.evaluate(() => window.dispatchEvent(new Event("resize")))
  await page.waitForTimeout(1200)
  assert.equal(
    (await nativeState()).visible,
    false,
    "late bounds updates cannot restore a closed browser"
  )
  const visibilityHistory = await application.evaluate(
    () => globalThis.layoutTest.visibilityHistory
  )
  const hiddenIndex = visibilityHistory.indexOf(false)
  assert.ok(hiddenIndex >= 0, "closing must hide the native view")
  assert.ok(
    visibilityHistory.slice(hiddenIndex).every((visible) => !visible),
    "the native view stays hidden throughout the exit animation and unmount"
  )
  await page.getByRole("button", { name: "打开浏览器", exact: true }).click()
  for (let attempt = 0; attempt < 100 && !(await nativeState()).visible; attempt++)
    await page.waitForTimeout(50)
  assert.equal((await nativeState()).visible, true, "reopening restores the retained browser page")
  assert.equal((await nativeState()).url, native.url)
  await page.getByRole("button", { name: "开始确认", exact: true }).click()
  await page
    .getByRole("region", { name: "选择当前网页的用途" })
    .getByRole("button", { name: "取消", exact: true })
    .click()
  await page
    .getByRole("dialog", { name: "内置浏览器", exact: true, includeHidden: true })
    .waitFor({ state: "detached" })
  assert.equal(
    (await nativeState()).visible,
    false,
    "cancelling page confirmation also hides the native page"
  )
  assert.deepEqual(errors, [])
  console.log(
    "PASS real Electron confirmation layout, target switching, drawer close and cancellation without native view resurrection"
  )
} finally {
  await application?.close()
  await fs.rm(directory, { recursive: true, force: true })
  await fs.rm(profile, { recursive: true, force: true })
}
