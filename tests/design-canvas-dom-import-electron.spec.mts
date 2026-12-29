import { designElectronEnv } from "./support/design-electron"
import assert from "node:assert/strict"
import { defaultSplitOptions, type CanvasBoardChoice } from "../src/shared/design-canvas-split"
import { appendFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { build } from "esbuild"
import { _electron, type ElectronApplication, type Page } from "playwright"
import sharp from "sharp"
import {
  CANVAS_API,
  DESIGN_CANVAS_CHANNELS,
  DESIGN_CANVAS_CAPTURE_SCHEME,
  DESIGN_CANVAS_SCHEME,
  DESIGN_CANVAS_PROTOCOL,
  type CanvasAvailabilityStatus,
  type CanvasDomCommitResult,
  type CanvasDomImportStage,
  type CanvasDomInsertResult,
  type CanvasDomSource,
  type CanvasNodeSummary,
  type CanvasViewportState
} from "../src/shared/design-canvas"
import { writeZipFromDirectoryStreaming } from "../src/main/services/design/streaming-zip"

import type { DesignCanvasController } from "../src/main/ipc/design-canvas"
import type { DesignCanvasEditorHost } from "../src/main/services/design/canvas/editor-host"
import type { DesignSessionSeed, DesignSessionSnapshot } from "../src/shared/managed-design-session"
import type { BrowserWindow } from "electron"

declare global {
  var domFixture: {
    groupId: string
    controller: DesignCanvasController
    host: DesignCanvasEditorHost
    window: BrowserWindow
    viewport?: CanvasViewportState
    replayStarts: number[]
    select(path: string): void
    current(url: string): Promise<void>
    recordPopup(): Promise<number>
    generation(): number
    stagePackage(path: string): Promise<{ stageId: string }>
    seedConversion(seed: DesignSessionSeed): DesignSessionSnapshot
    readSession(id: string): DesignSessionSnapshot
  }
  interface Window {
    call(name: string, payload: unknown): Promise<unknown>
  }
}

type CommitResult = CanvasDomCommitResult<DesignSessionSnapshot>
type LayerRef = {
  id: string
  type: string
  name: string
  parentId: string
  childIds: string[]
  componentId?: string
  boundVariables?: Record<string, string>
  pluginData?: { pluginId: string; value: string }[]
}

const require = createRequire(import.meta.url)
const directory = await realpath(await mkdtemp(join(tmpdir(), "cmb-dom-import-")))
const cache = resolve("node_modules/.cache")
await mkdir(cache, { recursive: true })
const bundle = await mkdtemp(join(cache, "canvas-dom-import-"))
const entry = join(bundle, "main.cjs")
const preload = join(directory, "preload.cjs")
const html = join(directory, "window.html")
const requestLog = join(directory, "fixture-requests")
const site = join(directory, "中文站点")
const zip = join(directory, "package.zip")
const out = resolve("out")
let app: ElectronApplication | undefined
const siteHits: string[] = []
const assetHits: string[] = []
let authenticatedImages = 0
const png = await sharp({ create: { width: 20, height: 20, channels: 4, background: "#2288ff" } })
  .png()
  .toBuffer()
const markup = (
  asset: string,
  extra = ""
): string => `<!doctype html><title>Intranet dashboard</title>
  <style>:root{--color-card:#17335a;--font-size-label:14px;--color-private-key:red}
  body{margin:0} section{display:flex;gap:8px;width:300px;height:24px;align-items:center}
  section div{width:20px;height:20px;background:rgb(50,60,70)}
  .order-grid{display:grid;grid-template-columns:45px 45px;grid-template-rows:20px;column-gap:10px;width:100px}
  .order-grid div{grid-column:1/span 2;background:#ddd}.status::before{content:"状态："}
  .product-card{width:144px;height:32px;line-height:32px;padding-left:8px;background:var(--color-card);color:white;font-size:var(--font-size-label)}
  .stack{position:relative;isolation:isolate;height:20px}.stack div{position:absolute;width:22px;height:16px;background:#ddd}
  .stack .under{z-index:-2}.stack .over{z-index:2}table{border-collapse:collapse}td,th{border:1px solid #888}</style>
  <section><div></div><div></div></section><p>Editable dashboard</p><img width="20" height="20" src="${asset}">
  <nav><div><button>提交</button></div></nav><div><p>你好 <strong>🌍世界</strong><br>下一行</p></div>
  <div class="order-grid"><div class="status">已完成</div></div>
  <article class="product-card">Alpha</article><article class="product-card">Beta</article>
  <table><thead><tr><th colspan="2">订单</th></tr></thead><tbody><tr><td>一</td><td>二</td></tr></tbody></table>
  <div class="stack" aria-label="堆叠示例"><div class="over" aria-label="顶层"></div><div class="under" aria-label="底层"></div></div>
  <input aria-label="负责人" value="采购组"><textarea>交付说明</textarea><select><option selected>公开</option></select>
  <input type="hidden" value="hidden-secret"><input type="file" value="file-secret"><input type="password" style="display:none" value="password-secret">
  <svg width="16" height="16" viewBox="0 0 16 16"><path fill="#aa1122" d="M0 0h16v16z"/></svg>
  <svg width="16" height="16" viewBox="0 0 16 16"><defs><clipPath id="dot"><circle cx="8" cy="8" r="6"/></clipPath></defs>
  <rect width="16" height="16" fill="#aa1122" clip-path="url(#dot)"/></svg>${extra}`
const assetServer = createServer((request, response) => {
  const path = request.url ?? ""
  assetHits.push(path)
  appendFileSync(requestLog, "d")
  if (path === "/dashboard" || path === "/private.png") {
    if (!request.headers.cookie?.includes("fixture_sso=active")) {
      response.writeHead(401).end("Sign-in required")
      return
    }
    if (path === "/private.png") {
      authenticatedImages++
      response.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" }).end(png)
      return
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
      markup(origin(siteServer) + "/asset-redirect", `
        <link rel="stylesheet" href="/missing.css?token=query-secret">
        <style>@import "/missing-import.css?token=query-secret";p{color:#222}</style>
        <img width="20" height="20" src="/missing.png?token=query-secret">
        <img width="20" height="20" src="/slow.png">
        <iframe width="200" height="80" src="/broken-frame"></iframe>
      `)
    )
    return
  }
  if (path === "/slow.png") return
  if (path === "/broken-frame") {
    request.socket.destroy()
    return
  }
  response.writeHead(404, { "cache-control": "no-store" }).end("Resource unavailable")
})
const origin = (server: ReturnType<typeof createServer>): string => {
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing fixture address")
  return "http://127.0.0.1:" + address.port
}
const siteServer = createServer((request, response) => {
  const path = request.url ?? ""
  siteHits.push(path)
  appendFileSync(requestLog, "a")
  if (path === "/workflow-list") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    const rows = Array.from({ length: 30 }, (_, i) => `<li style="height:105px">
      <a href="/run/${i}">Build #${i}</a>
      <button aria-haspopup="menu" aria-controls="m${i}" aria-describedby="tip${i}">•••</button>
      <tool-tip popover="manual" id="tip${i}" style="top:${i * 90}px">More actions for workflow run</tool-tip>
      <anchored-position popover="auto" id="m${i}" style="position:absolute;left:${i * 3}px;top:${i * 80}px;width:${175 + i % 3}px;background:white"><div role="menu">
        <div role="menuitem">View logs</div><div role="menuitem">${i === 29 ? "Cancel run" : "Re-run jobs"}</div>
      </div></anchored-position></li>`).join("")
    response.end(`<!doctype html><title>Build Electron App · Workflows</title>
      <header style="height:60px">Repository</header>
      <div role="tooltip" hidden>Appearance</div><span class="ant-tooltip" hidden>Search</span>
      <main><h1>Build Electron App</h1><ul aria-label="Workflow runs">${rows}</ul></main>
      <footer style="height:80px">Footer</footer>`)
    return
  }
  if (path === "/split-related") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    response.end(`<!doctype html><title>用户详情</title>
      <button aria-controls="same-menu" aria-haspopup="menu">详情操作</button>
      <div id="same-menu" role="menu" hidden style="position:absolute;top:80px;left:32px;width:180px;background:white">
        <div role="menuitem">导出用户</div></div>`)
    return
  }
  if (path === "/split") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    response.end(`<!doctype html><title>用户管理</title>
      <style>body{margin:0}section{height:240px}dialog{width:280px}
      #menu{position:absolute;top:50px;left:16px;width:180px;background:white}</style>
      <header style="height:64px">管理后台</header><main>
      <section><h2>用户列表</h2><button aria-controls="dialog" aria-haspopup="dialog">新增用户</button>
      <button aria-controls="menu" aria-haspopup="menu">操作</button><a href="/split-related">详情</a>
      <select aria-label="角色"><option value="internal-value">管理员</option><option>财务</option></select></section>
      <section><h2>用户统计</h2>活跃人数</section></main>
      <dialog id="dialog" aria-label="新增用户"><h3>新用户表单</h3><button>确定</button></dialog>
      <div id="menu" role="menu" hidden><div role="menuitem">导出用户</div></div>
      <details><summary>高级设置</summary>更多字段</details>
      <button id="dynamic" style="position:fixed;top:5px;left:5px;width:120px;height:40px">动态浮层</button>
      <script>document.querySelector("button").onclick=()=>fetch("/unexpected-action")
      document.querySelector("#dynamic").onclick=()=>{
        const old = document.querySelector("#dynamic-menu")
        if(old) old.remove()
        else document.body.insertAdjacentHTML("beforeend",'<div id="dynamic-menu" role="menu" style="position:fixed;top:100px;width:180px;background:white">动态导出菜单</div>')
      }</script>`)
    return
  }
  if (path === "/image.png") {
    response.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" })
    response.end(png)
    return
  }
  if (path === "/redirect") {
    response.writeHead(302, { Location: origin(assetServer) + "/dashboard" })
    response.end()
    return
  }
  if (path === "/ok-redirect") {
    response.writeHead(302, { Location: "/web" })
    response.end()
    return
  }
  if (path === "/asset-redirect") {
    response.writeHead(302, { Location: origin(assetServer) + "/private.png" })
    response.end()
    return
  }
  if (path === "/restricted") {
    response.writeHead(403, { "content-type": "text/html" }).end("<p>Restricted dashboard</p>")
    return
  }
  if (path === "/sign-in") response.setHeader("Set-Cookie", "fixture_sso=active; Path=/; HttpOnly")
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
  response.end(markup("/image.png"))
})
const listen = (server: ReturnType<typeof createServer>): Promise<void> =>
  new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolvePromise)
  })
async function pageInvoke<T>(page: Page, channel: string, request: unknown): Promise<T> {
  return (await page.evaluate(({ name, payload }) => window.call(name, payload), {
    name: channel,
    payload: request
  })) as T
}

async function withoutHttp<T>(phase: string, run: () => Promise<T>): Promise<T> {
  const allowedBefore = siteHits.length
  const disallowedBefore = assetHits.length
  const result = await run()
  assert.deepEqual(
    { siteServer: siteHits.slice(allowedBefore), assetServer: assetHits.slice(disallowedBefore) },
    { siteServer: [], assetServer: [] },
    `Unexpected HTTP requests during ${phase}`
  )
  return result
}

try {
  await writeFile(requestLog, "")
  await writeFile(html, "<meta charset=utf-8><title>DOM import fixture</title>")
  await writeFile(
    preload,
    `const { contextBridge, ipcRenderer } = require("electron");
    contextBridge.exposeInMainWorld("call", (channel, value) => ipcRenderer.invoke(channel, value));`
  )
  await build({
    platform: "node",
    target: "node22",
    bundle: true,
    format: "cjs",
    packages: "external",
    external: ["electron"],
    outfile: entry,
    stdin: {
      resolveDir: process.cwd(),
      contents: `
      const { app, BrowserWindow, dialog, protocol } = require("electron");
      const { statSync } = require("node:fs");
      const { DatabaseSync } = require("node:sqlite");
      const { NativeSqliteAdapter } = require("./src/main/db/native-sqlite-adapter");
      const { DesignSessionStore } = require("./src/main/services/design/session-store");
      const { DesignRunManager } = require("./src/main/services/design/run-manager");
      const { DesignPackageService } = require("./src/main/services/design/design-package");
      const { createDesignState } = require("./src/shared/managed-design-session");
      const { CanvasDocumentService } = require("./src/main/services/design/canvas/document-service");
      const { DesignCanvasEditorHost } = require("./src/main/services/design/canvas/editor-host");
      const { registerDesignCanvasHandlers } = require("./src/main/ipc/design-canvas");
      const { BrowserService } = require("./src/main/browser/core/browser-service");
      const { controlDesignFrameInteractionRecording } = require("./src/main/services/design/interaction-recording");
      const { setGlobalBrowserService } = require("./src/main/browser/core/browser-service-registry");
      protocol.registerSchemesAsPrivileged([
        {scheme:${JSON.stringify(DESIGN_CANVAS_SCHEME)},privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true}},
        {scheme:${JSON.stringify(DESIGN_CANVAS_CAPTURE_SCHEME)},privileges:{standard:true,secure:true}}
      ]);
      // The fixture servers write one byte per received request before replying.
      // Sample at replay navigation so the assertion has no IPC timing dependency.
      const replayStarts = [];
      app.on("web-contents-created", (_event, contents) => {
        contents.on("did-start-navigation", (details) => {
          if (details.isMainFrame && details.url.startsWith(${JSON.stringify(DESIGN_CANVAS_CAPTURE_SCHEME + "://")})) {
            replayStarts.push(statSync(${JSON.stringify(requestLog)}).size);
          }
        });
      });
      app.setPath("userData", ${JSON.stringify(join(directory, "profile"))});
      app.setPath("sessionData", ${JSON.stringify(join(directory, "profile"))});
      app.whenReady().then(async () => {
        const sqlite = new NativeSqliteAdapter(new DatabaseSync(${JSON.stringify(join(directory, "canvas.sqlite"))}));
        const store = new DesignSessionStore(sqlite);
        const manager = new DesignRunManager(store, {execute:async()=>{},abort:()=>{},finalize:x=>x,publish:()=>{}});
        const documents = new CanvasDocumentService(store, manager, undefined, undefined, preferred => preferred ?? null);
        const groupId = (store.listGroups()[0] ?? manager.createGroup({ title: "导入工作台" })).id;
        const host = new DesignCanvasEditorHost({
          resourcesDir:${JSON.stringify(out)},preloadPath:${JSON.stringify(join(out, "preload/design-canvas.js"))}
        });
        const window = new BrowserWindow({ width:1000,height:700,show:false,
          webPreferences:{sandbox:true,preload:${JSON.stringify(preload)}} });
        let selected = ${JSON.stringify(zip)};
        dialog.showOpenDialog = async () => ({canceled:false,filePaths:[selected]});
        const packages = new DesignPackageService();
        const controller = registerDesignCanvasHandlers({
          withGroupCreation: async (id, work) => {
            if (id != null && !store.getGroup(id)) throw new Error("分组不存在");
            return work();
          },
          readSessionGroup: id => manager.get(id).meta.groupId ?? null,

          copyStagedEntry: packages.copyStagedEntry.bind(packages),
          readHtmlSession: source => {
            const snapshot = manager.get(source.sessionId);
            if (snapshot.state.artifactRevision !== source.expectedArtifactRevision) throw new Error("设计内容已更新");
            return snapshot;
          },
          documents,host,decoderOptions:{resourcesDir:${JSON.stringify(out)},preloadPath:${JSON.stringify(join(out, "preload/design-canvas-import.js"))}},
          workspace:()=>${JSON.stringify(directory)},canOpen:(sender)=>sender===window.webContents.id,
          isOwner:owner=>owner===window,
          resolveDesignSystem:id=>id==="fixture-system"
            ? {id,name:"Fixture system",description:"",category:"Test",path:"/fixture"} : undefined
        });
        const browser = new BrowserService(() => window);
        globalThis.domFixture = { groupId,
          controller, host, window, documents, replayStarts,
          select: path => { selected = path },
          generation: () => browser.getState().documentGeneration,
          recordPopup: async () => {
            const contents = browser.getWebContents();
            const bounds = { x: 0, y: 0, width: 800, height: 600 };
            browser.setBounds(bounds, true);
            const attached = contents.debugger.isAttached();
            if (!attached) contents.debugger.attach();
            try {
              // The fixture is a newly resized view inside a hidden window. Wait for its first
              // painted frame and a successful hit test before dispatching trusted mouse input.
              await contents.capturePage();
              const point = await contents.executeJavaScript('(() => { const button = document.getElementById("dynamic"); const r = button.getBoundingClientRect(); const x = r.x + r.width / 2, y = r.y + r.height / 2; return document.elementFromPoint(x,y) === button ? {x,y} : null })()');
              if (!point) throw new Error("Fixture button is not ready for input");
              await controlDesignFrameInteractionRecording(contents, "start");
              for (const expected of [true, false]) {
                for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
                  await contents.debugger.sendCommand("Input.dispatchMouseEvent", { type, ...point,
                    button: type === "mouseMoved" ? "none" : "left", clickCount: type === "mouseMoved" ? 0 : 1 });
                const open = await contents.executeJavaScript('!!document.getElementById("dynamic-menu")');
                if (open !== expected) throw new Error("Fixture menu did not " + (expected ? "open" : "close"));
              }
              return (await controlDesignFrameInteractionRecording(contents, "stop")).count;
            } finally {
              if (!attached) contents.debugger.detach();
              browser.setBounds(bounds, false);
            }
          },
          stagePackage: path => packages.stageImport(window.webContents.id, path, ${JSON.stringify(directory)}),
          seedConversion: seed => manager.create({...seed, state: {...createDesignState(), ...seed.state}}),
          readSession: id => manager.get(id),
          current: async url => {
            await browser.prepareTarget({visible:false});
            await browser.navigate(url);
            setGlobalBrowserService(browser);
          }
        };
        await window.loadFile(${JSON.stringify(html)});
      }).catch(error=>{console.error(error);app.exit(1);});
    `
    }
  })

  await Promise.all([listen(siteServer), listen(assetServer)])
  await mkdir(site)
  await writeFile(join(site, "image.png"), png)
  await writeFile(
    join(site, "index.html"),
    markup(
      "image.png",
      `<img src="${origin(siteServer)}/offline-miss.png"><img src="${origin(assetServer)}/miss.png?private=query-secret"><script>fetch("${origin(assetServer)}/script")</script>`
    )
  )
  await writeFile(join(site, "detail.html"), "<h1>Second page</h1>")
  await writeZipFromDirectoryStreaming(site, zip)

  async function boot(): Promise<Page> {
    const env = designElectronEnv()
    const noSandbox = env.CMB_DESIGN_CANVAS_TEST_NO_SANDBOX === "1"
    app = await _electron.launch({
      executablePath: require("electron") as string,
      args: noSandbox ? ["--no-sandbox", entry] : [entry],
      env,
      chromiumSandbox: true,
      timeout: 25_000
    })
    assert.equal(await app.evaluate(({ app }) => app.commandLine.hasSwitch("no-sandbox")), noSandbox)
    const page = await app.firstWindow()
    await page.waitForFunction(() => typeof window.call === "function")
    assert.match(await app.evaluate(() => process.versions.electron), /^39\./)
    return page
  }
  let page = await boot()
  assert.ok(app)
  const groupId = await app.evaluate(() => globalThis.domFixture.groupId)
  const call = <T,>(channel: string, request: unknown): Promise<T> =>
    pageInvoke<T>(page, channel, request)
  const stage = (requestId: string, source: CanvasDomSource): Promise<CanvasDomImportStage> =>
    call<CanvasDomImportStage>(CANVAS_API.stageDomImport, { requestId, source })
  async function stageWeb(
    requestId: string,
    source: Extract<CanvasDomSource, { type: "url" | "current-browser" }>
  ): Promise<Extract<CanvasDomImportStage, { status: "ready" }>> {
    const before = await app!.evaluate(() => globalThis.domFixture.replayStarts.length)
    const staged = await stage(requestId, source)
    assert.equal(staged.status, "ready")
    const starts = await app!.evaluate(
      (_electron, index) => globalThis.domFixture.replayStarts.slice(index),
      before
    )
    assert.deepEqual(
      starts,
      [siteHits.length + assetHits.length],
      `Expected one offline replay with zero HTTP requests for ${requestId}`
    )
    return staged
  }
  const splitPage = async (requestId: string, source: CanvasDomSource): Promise<CanvasBoardChoice[]> => {
    const stage = await call<CanvasDomImportStage>(CANVAS_API.stageDomImport, { requestId, source, split: defaultSplitOptions })
    assert(stage.status === "ready" && stage.boards?.length)
    return stage.boards
  }
  const splitBoards = await splitPage("split", { type: "url", url: origin(siteServer) + "/split" })
  for (const kind of ["page", "dialog", "menu", "module", "state"])
    assert(splitBoards.some(board => board.kind === kind), JSON.stringify(splitBoards.map(({ kind, name }) => [kind, name])))
  assert(splitBoards.some(board => board.name.includes("原生选项重建")))
  assert(splitBoards.some(board => board.preview?.length))
  assert(!siteHits.includes("/unexpected-action"))
  await app.evaluate((_electron, url) => globalThis.domFixture.current(url), origin(siteServer) + "/split-related")
  const second = await splitPage("second", { type: "current-browser" })
  const sharedMenu = second.find(board => board.kind === "menu")
  assert(sharedMenu && splitBoards.some(board => board.signature === sharedMenu.signature))
  const splitSelected = splitBoards.filter(board => board.kind !== "module")
  const splitResult = await withoutHttp("multi-page board selection", () => call<CommitResult>(CANVAS_API.commitDomImport, {
    mode: "new", jobId: "split", commandId: "split", groupId, designSystemId: "fixture-system",
    initialSettings: { memoryEnabled: true, outputStyle: "concise" }, selections: [
      { jobId: "split", ids: splitSelected.map(board => board.id) }, { jobId: "second", ids: [second[0].id] }
    ]
  }))
  assert(splitResult.status === "created")
  for (const session of [splitResult.session, ...(splitResult.additionalSessions ?? [])]) {
    assert.equal(session.meta.groupId, groupId)
    assert.equal(session.state.selectedDesignSystemId, "fixture-system")
    assert.equal(session.settings?.outputStyle, "concise")
  }
  const splitJson = await readFile(join(directory, ".cmb-design", splitResult.session.id, "revisions/0.json"), "utf8")
  const splitScene = JSON.parse(splitJson).scene
  const splitNodes = new Map<string, LayerRef>(splitScene.graph.nodes.entries)
  const splitRoots = splitNodes.get(splitScene.pageId)!.childIds
  assert.equal(splitRoots.length, splitSelected.length + 1)
  assert(splitRoots.every(id => splitNodes.get(id)?.type === "FRAME"))
  assert.match(splitJson, /新用户表单/)
  assert.match(splitJson, /导出用户/)
  assert.match(splitJson, /财务/)
  assert.doesNotMatch(splitJson, /internal-value|unexpected-action/)
  const prototypeLinks = [...splitNodes.values()].flatMap(node => node.pluginData || []).filter(item => item.pluginId === "design.web.prototype")
  assert(prototypeLinks.length > 0 && prototypeLinks.every(item => splitRoots.includes(item.value)))
  assert(prototypeLinks.some(item => item.value === splitRoots[1]), "link to second page")
  const sharedIndex = splitSelected.findIndex(board => board.signature === sharedMenu.signature) + 1
  const secondPageNodes = [...splitNodes.get(splitRoots[1])!.childIds]
  for (const id of secondPageNodes) secondPageNodes.push(...(splitNodes.get(id)?.childIds ?? []))
  assert(secondPageNodes.some(id => splitNodes.get(id)?.pluginData?.some(item =>
    item.pluginId === "design.web.prototype" && item.value === splitRoots[sharedIndex]
  )), "the second page retains its link to the deduplicated menu")
  console.log("PASS offline auto-split, selection, multi-page import and local prototype links")
  const workflows = await splitPage("workflows", { type: "url", url: origin(siteServer) + "/workflow-list" })
  const actions = workflows.filter(board => board.kind === "menu")
  assert.equal(actions.length, 2, JSON.stringify(workflows.map(b => b.name)))
  assert(actions.some(board => board.name.includes("Re-run jobs")))
  assert(actions.some(board => board.name.includes("Cancel run")))
  assert.equal(workflows.filter(board => board.kind === "state").length, 2)
  assert(workflows.some(board => board.kind === "module" && board.name.includes("Workflow runs")))
  assert(workflows.every(board => board.preview?.length), "missing workflow thumbnail")
  const workflowResult = await call<CommitResult>(CANVAS_API.commitDomImport, {
    mode: "new", jobId: "workflows", commandId: "workflows",
    selections: [{ jobId: "workflows", ids: workflows.filter(b => b.kind !== "state").map(b => b.id) }]
  })
  assert(workflowResult.status === "created")
  const workflowJson = await readFile(join(directory, ".cmb-design", workflowResult.session.id, "revisions/0.json"), "utf8")
  assert.doesNotMatch(workflowJson, /More actions for workflow run/)
  assert.match(workflowJson, /Re-run jobs/)
  assert.match(workflowJson, /Cancel run/)
  assert.match(workflowJson, /Build #29/)
  const workflowScene = JSON.parse(workflowJson).scene
  const workflowNodes = new Map<string, LayerRef>(workflowScene.graph.nodes.entries)
  const workflowLinks = [...workflowNodes.values()].flatMap(node => node.pluginData ?? [])
    .filter(item => item.pluginId === "design.web.prototype")
  assert(workflowLinks.length >= 30 && new Set(workflowLinks.map(link => link.value)).size === 2)
  console.log("PASS 30 workflow rows, two distinct menus, linked triggers and no duplicate tooltips")
  // Eight tall states exceed a single canvas' layout bounds, with little actual data.
  // This exercises the real batch compiler, durable commits and idempotent IPC reply.
  const tallSession = "ds_tall_workflow"
  const tallHtml = '<title>多状态</title><main style="height:27000px">公共页头' +
    Array.from({ length: 7 }, (_, i) => `<button aria-controls="act${i}">触发 ${i}</button>
      <div id="act${i}" role="menu" hidden style="position:absolute;top:80px;background:white;width:200px">动作 ${i}</div>`).join("") + "</main>"
  await app.evaluate((_electron, seed) => globalThis.domFixture.seedConversion(seed), {
    id: tallSession, workspacePath: directory,
    meta: { id: tallSession, title: "长页面", createdAt: 1, updatedAt: 1 },
    state: { artifactRevision: 1, html: tallHtml }
  } as DesignSessionSeed)
  const tall = await call<CanvasDomImportStage>(CANVAS_API.stageDomImport, {
    requestId: "tall", split: { ...defaultSplitOptions, module: false, menu: false, dialog: false },
    source: { type: "html-session", sessionId: tallSession, variationId: null, expectedArtifactRevision: 1 }
  })
  assert(tall.status === "ready" && tall.boards?.length === 8)
  assert(tall.boards.every(b => b.preview?.length && b.initiallySelected !== false))
  assert(tall.diagnostics.some(d => d.code === "split_preview_limit"))
  const tallRequest = {
    mode: "new",
    jobId: "tall",
    commandId: "tall",
    groupId,
    preferredModelId: "builtin:test",
    initialSettings: { outputStyle: "concise" },
    selections: [{ jobId: "tall", ids: tall.boards.map((b) => b.id) }]
  }
  const tallResult = await call<CommitResult>(CANVAS_API.commitDomImport, tallRequest)
  assert(tallResult.status === "created" && tallResult.additionalSessions?.length === 1)
  assert.deepEqual(await call<CommitResult>(CANVAS_API.commitDomImport, tallRequest), tallResult)
  const savedNames: string[] = []
  for (const [i, part] of [tallResult.session, ...tallResult.additionalSessions].entries()) {
    assert.equal(part.meta.groupId, groupId)
    assert.equal(part.settings?.outputStyle, "concise")
    assert.equal(part.state.selectedModelId, "builtin:test")
    assert.equal(part.meta.title, "长页面（" + (i + 1) + "/2）")
    const json = await readFile(join(directory, ".cmb-design", part.id, "revisions/0.json"), "utf8")
    assert.match(json, /"\$canvasBase"/)
    const scene = JSON.parse(json).scene
    const nodes = new Map<string, LayerRef>(scene.graph.nodes.entries)
    savedNames.push(...nodes.get(scene.pageId)!.childIds.map(id => nodes.get(id)!.name))
  }
  assert.deepEqual(savedNames, tall.boards.map(b => b.name))
  console.log("PASS auto-split eight tall artboards into two durable canvases with shared layers and retry")
  const recordSession = "ds_recorded_split"
  await app.evaluate((_electron, { id, workspacePath }) => globalThis.domFixture.seedConversion({
    id, workspacePath,
    meta: { id, title: "历史页面", createdAt: 1, updatedAt: 1 },
    state: { artifactRevision: 1, html: `<title>历史页面</title><button data-design-recorded-node="r_2">查看记录</button>
    <template data-design-interaction="click" data-trigger="r_2">
    <template data-state="before"><div><button data-design-recorded-node="r_2">查看记录</button></div></template>
    <template data-state="after"><div><button data-design-recorded-node="r_2">查看记录</button>
    <aside role="dialog" style="position:fixed;width:320px;height:200px;background:white">
    <h2>历史记录明细</h2><input type="password" value="recorded-password"><script>fetch('/unexpected-action')</script>
    </aside></div></template></template>` }
  } as DesignSessionSeed), { id: recordSession, workspacePath: directory })
  const historyBoards = await withoutHttp("recorded HTML replay", () => splitPage("recorded", {
    type: "html-session", sessionId: recordSession, variationId: null, expectedArtifactRevision: 1
  }))
  const dialog = historyBoards.find(board => board.kind === "dialog")
  assert(dialog && historyBoards.some(board => board.kind === "state"))
  const historyResult = await call<CommitResult>(CANVAS_API.commitDomImport, {
    mode: "new", jobId: "recorded", commandId: "recorded", selections: [{ jobId: "recorded", ids: [dialog.id] }]
  })
  assert(historyResult.status === "created")
  const historyJson = await readFile(join(directory, ".cmb-design", historyResult.session.id, "revisions/0.json"), "utf8")
  assert.match(historyJson, /历史记录明细/)
  assert.doesNotMatch(historyJson, /recorded-password|unexpected-action|查看记录/)
  const stagedPackage = await app.evaluate((_electron, file) => globalThis.domFixture.stagePackage(file), zip)
  const localPackage = await withoutHttp("reuse staged ZIP", () => stage("staged-detail", {
    type: "staged-package", stageId: stagedPackage.stageId, entryPath: "detail.html"
  }))
  assert.equal(localPackage.status, "ready")
  const localPackageResult = await withoutHttp("commit staged ZIP", () => call<CommitResult>(CANVAS_API.commitDomImport, {
    mode: "new", jobId: "staged-detail", commandId: "staged-detail"
  }))
  assert(localPackageResult.status === "created")
  assert.match(await readFile(join(directory, ".cmb-design", localPackageResult.session.id, "revisions/0.json"), "utf8"), /Second page/)

  for (const layout of ["flat", "package", "standalone"] as const) {
    const sessionId = `ds_convert_${layout}`
    const root = layout === "package"
      ? join(directory, ".cmb-design", `${sessionId}_design-main`, "packages/pkg_test/files")
      : join(directory, ".cmb-design", `${sessionId}_design-main`)
    const entry = layout === "package" ? "pages/detail.html" : "index.html"
    const artifactPath = layout === "standalone" ? undefined : join(root, entry)
    const remote = origin(assetServer) + "/conversion-remote"
    const localMarkup = `<h1>Latest ${layout}</h1><img src="${remote}"><div data-design-host-runtime="editor">HOST EDITOR</div>`
    if (artifactPath) {
      const localRoot = layout === "package" ? join(root, "pages") : root
      await mkdir(join(localRoot, "assets"), { recursive: true })
      await writeFile(join(localRoot, "assets", "hero.png"), png)
      await writeFile(artifactPath, "<h1>Old disk version</h1>")
    }
    const before = await app.evaluate((_electron, seed) => globalThis.domFixture.seedConversion(seed as DesignSessionSeed), {
      id: sessionId, workspacePath: directory,
      meta: { id: sessionId, title: `Original ${layout}`, designSystemId: "fixture-system",
        designSystemName: "Fixture system", createdAt: 1, updatedAt: 1 },
      state: {
        html: layout === "standalone" ? `<main></main><script>fetch("${remote}")</script>`
          : `<title>Unrelated HTML title</title>${localMarkup}<img src="assets/hero.png">`,
        artifactPath, artifactRevision: 7, selectedDesignSystemId: "fixture-system",
        artifactPackage: layout === "package" ? { version: "pkg_test", entryPath: entry, assetCount: 1, sourceKind: "zip" } : undefined
      }
    })
    const requestId = `convert-${layout}`
    const conversion: Extract<CanvasDomSource, { type: "html-session" }> = {
      type: "html-session", sessionId, variationId: null, expectedArtifactRevision: 7,
      renderedPreview: layout === "standalone" ? { html: localMarkup, width: 800, height: 600 } : undefined
    }
    assert.equal((await withoutHttp("HTML session replay", () => stage(requestId, conversion))).status, "ready")
    const commit = (): Promise<CommitResult> => call<CommitResult>(CANVAS_API.commitDomImport, { mode: "new", jobId: requestId, commandId: requestId })
    const converted = await withoutHttp("HTML session commit", commit)
    assert(converted.status === "created")
    assert.deepEqual(await commit(), converted)
    assert.equal(converted.session.meta.title, before.meta.title)
    assert.equal(converted.session.meta.designSystemId, before.meta.designSystemId)
    assert.equal(converted.session.workspacePath, before.workspacePath)
    const saved = await readFile(join(directory, ".cmb-design", converted.session.id, "revisions/0.json"), "utf8")
    assert.match(saved, new RegExp(`Latest ${layout}`))
    assert.doesNotMatch(saved, /HOST EDITOR|Old disk version/)
    if (artifactPath) assert.ok(Object.keys(JSON.parse(saved).assets).length > 0)
    assert.deepEqual(await app.evaluate((_electron, id) => globalThis.domFixture.readSession(id), sessionId), before)
  }
  // Captured dashboards often keep the whole page inside a fixed scroll
  // surface. Check rendered pixels, not just the presence of editable layers.
  const dashboardId = "ds_convert_dashboard"
  const dashboardHtml = `<!doctype html><meta name="design-capture" content="static">
    <style>body{margin:0;overflow:hidden}header{height:64px;overflow:hidden}
      main{position:fixed;top:64px;bottom:0;left:50%;margin-left:-450px;width:900px;overflow:auto}
      article{width:900px;height:800px;background:#2468ac;color:white;font:16px/20px sans-serif}
      aside{width:160px;height:60px;overflow:hidden;position:relative}
      aside div{width:100%;height:300px;background:#ef5423}</style>
    <header>Navigation<main><article>Search history<aside><div>Short list</div></aside>
      <div style="margin-top:550px">Business analysis</div></article></main></header>`
  await app.evaluate((_electron, seed) => globalThis.domFixture.seedConversion(seed as DesignSessionSeed), {
    id: dashboardId, workspacePath: directory,
    meta: { id: dashboardId, title: "Captured dashboard", createdAt: 1, updatedAt: 1 },
    state: { html: dashboardHtml, artifactRevision: 2 }
  })
  const dashboard = await withoutHttp("captured dashboard", () => stage("dashboard", {
    type: "html-session", sessionId: dashboardId, variationId: null, expectedArtifactRevision: 2,
    renderedPreview: { html: dashboardHtml, width: 800, height: 544 }
  }))
  assert.equal(dashboard.status, "ready")
  assert.equal(dashboard.previewKind, "canvas")
  assert.deepEqual([dashboard.width, dashboard.height], [900, 864])
  const pixels = await sharp(Buffer.from(Object.values(dashboard.preview))).removeAlpha().raw().toBuffer()
  const pixel = (x: number, y: number): number[] => {
    const at = (y * dashboard.width + x) * 3
    return [...pixels.subarray(at, at + 3)]
  }
  assert.deepEqual(pixel(120, 125), [239, 84, 35])
  assert.deepEqual(pixel(10, 125), [239, 84, 35])
  assert.deepEqual(pixel(120, 220), [36, 104, 172])
  assert.deepEqual(pixel(850, 800), [36, 104, 172])
  const hasText = (top: number): boolean => {
    for (let y = top; y < top + 24; y++) {
      for (let x = 0; x < 120; x++) {
        if (pixel(x, y).every(channel => channel > 200)) return true
      }
    }
    return false
  }
  assert.ok(hasText(64), "Search history must be painted below the fixed header")
  assert.ok(hasText(694), "Business analysis must be painted below the initial viewport")
  await call(CANVAS_API.cancelDomImport, { jobId: "dashboard" })
  const selected = await stage("zip", { type: "local" })
  assert.equal(selected.status, "choose-entry")
  assert.deepEqual(selected.entries, ["index.html", "detail.html"])
  const local = await withoutHttp("ZIP replay", () =>
    call<CanvasDomImportStage>(CANVAS_API.renderDomImport, {
      jobId: "zip",
      entry: "index.html"
    })
  )
  assert.equal(local.status, "ready")
  assert.ok(local.summary && local.summary.editableTexts >= 3 && local.summary.collapsedWrappers >= 2)
  assert.ok(local.summary.rasterizedNodes >= 1, JSON.stringify(local.diagnostics))
  assert.ok((local.summary.components ?? 0) >= 1 && (local.summary.instances ?? 0) >= 2)
  assert.ok((local.summary.variables ?? 0) >= 2 && (local.summary.variableBindings ?? 0) >= 4)
  assert.ok(local.previewKind === "canvas" || local.previewKind === "screenshot")
  assert.ok(Object.keys(local.preview).length > 0)
  assert.ok(
    local.diagnostics.some((item: { code: string }) => item.code === "missing_external_asset")
  )
  assert.doesNotMatch(JSON.stringify(local.diagnostics), /query-secret|private=/)
  assert.equal(assetHits.length, 0)

  const created = await withoutHttp("ZIP commit", () =>
    call<CommitResult>(CANVAS_API.commitDomImport, {
      jobId: "zip",
      commandId: "new-local",
      mode: "new",
      designSystemId: "fixture-system"
    })
  )
  assert(created.status === "created")
  assert.equal(created.session.meta.canvas?.source, "html")
  assert.equal(created.session.state.selectedDesignSystemId, "fixture-system")
  const id = created.session.id
  const durable = join(directory, ".cmb-design", id)
  const raw = await readFile(join(durable, "revisions/0.json"), "utf8")
  assert.doesNotMatch(raw, /hidden-secret|file-secret|password-secret|query-secret/)
  assert.match(raw, /Editable dashboard/)
  assert.match(raw, /主导航/)
  assert.match(raw, /按钮 · 提交/)
  assert.match(raw, /"text":"你好 🌍世界\\n下一行"/u)
  assert.match(raw, /"styleRuns":\[\{"start":3,"length":4,.*?"fontWeight":700/)
  assert.match(raw, /"layoutMode":"GRID"/)
  assert.match(raw, /"text":"状态：已完成"/)
  assert.match(raw, /"text":"采购组"/)
  assert.match(raw, /"text":"交付说明"/)
  assert.match(raw, /"name":"表头单元格"/)
  assert.doesNotMatch(raw, /--color-private-key/)
  function links(json: string): {
    nodes: Map<string, LayerRef>
    variables: Map<string, { codeSyntax?: { WEB?: string } }>
  } {
    const graph = JSON.parse(json).scene.graph
    const nodes = new Map<string, LayerRef>(graph.nodes.entries)
    const variables = new Map<string, { codeSyntax?: { WEB?: string } }>(graph.variables.entries)
    for (const layer of nodes.values()) {
      if (layer.type === "INSTANCE") assert.equal(nodes.get(layer.componentId!)?.type, "COMPONENT")
      for (const id of Object.values(layer.boundVariables ?? {})) assert.ok(variables.has(id))
    }
    return { nodes, variables }
  }
  const firstLinks = links(raw)
  const firstInstanceCount = [...firstLinks.nodes.values()].filter(node => node.type === "INSTANCE").length
  assert.ok([...firstLinks.variables.values()].some(variable => variable.codeSyntax?.WEB === "--color-card"))
  const stack = [...firstLinks.nodes.values()].find(layer => layer.name === "堆叠示例")!
  assert.deepEqual(stack.childIds.map(id => firstLinks.nodes.get(id)?.name), ["底层", "顶层"])
  assert.match(raw, /"type":"VECTOR"/)
  assert.match(raw, /"layoutMode":"HORIZONTAL"/)
  assert.equal(Object.keys(JSON.parse(raw).assets).length >= 1, true)
  assert.ok((await readFile(join(durable, "previews/0.png"))).length > 100)

  const bounds = { x: 0, y: 0, width: 900, height: 650 }
  await app.evaluate(({ ipcMain }, channel) => {
    ipcMain.on(channel, (event, change) => {
      const fixture = globalThis.domFixture
      if (event.sender === fixture.host.webContents && change.type === "viewport")
        fixture.viewport = change.viewport
    })
  }, DESIGN_CANVAS_CHANNELS.change)
  const attached = await withoutHttp("initial canvas attach", () =>
    call<CanvasAvailabilityStatus>(CANVAS_API.attach, {
      sessionId: id,
      bounds: { ...bounds, width: 1, height: 1 },
      viewportSeq: 1
    })
  )
  assert.equal(attached.status, "ready")
  const attachment = { sessionId: id, attachmentId: attached.attachmentId }
  await call(CANVAS_API.setViewport, { ...attachment, bounds, viewportSeq: 2, visible: true })
  async function expectCentered(inserted: boolean): Promise<void> {
    const sample = await app!.evaluate(async (_electron, inserted) => {
      const { host } = globalThis.domFixture
      const state = await host.command({ type: "get_state" })
      if (!("canUndo" in state) || !("nodes" in state) || !state.nodes) throw new Error("Missing imported scene")
      const frame = state.nodes.find(
        (node) =>
          node.parentId === state.pageId &&
          node.type === "FRAME" &&
          (!inserted || node.id.startsWith("dom_insert-single_"))
      )
      if (!frame) throw new Error("Missing imported artboard")
      const size = await host.webContents!.executeJavaScript(`(async () => {
        const canvas = document.querySelector(".design-canvas")
        const dock = document.querySelector(".canvas-tool-dock")
        for (let i = 0; i < 100 && canvas.clientWidth <= 1; i++)
          await new Promise(resolve => setTimeout(resolve, 50))
        return { width: canvas.clientWidth,
          height: dock.getBoundingClientRect().top - canvas.getBoundingClientRect().top }
      })()`)
      return { frame, size, viewport: globalThis.domFixture.viewport }
    }, inserted)
    const { frame, size, viewport } = sample
    assert.ok(viewport && size.width > 1 && size.height > 1, JSON.stringify(sample))
    const centerX = (frame.x + frame.width / 2) * viewport.zoom + viewport.x
    const centerY = (frame.y + frame.height / 2) * viewport.zoom + viewport.y
    assert.ok(Math.abs(centerX - size.width / 2) <= 1, JSON.stringify(sample))
    assert.ok(Math.abs(centerY - size.height / 2) <= 1, JSON.stringify(sample))
    assert.ok(frame.width * viewport.zoom <= size.width - 63)
    assert.ok(frame.height * viewport.zoom <= size.height - 63)
  }
  await expectCentered(false)
  const initialEdit = await app!.evaluate(
    (_electron, input) => {
      const fixture = globalThis.domFixture
      fixture.select(input.local)
      return fixture.controller.applyBatch(fixture.window, input.attachment, {
        baseRevision: 0,
        protocol: input.protocol,
        commandId: "prior-edit",
        operations: [
          {
            type: "create_frame",
            parentId: input.pageId,
            properties: { name: "Prior edit", x: 2500 }
          }
        ]
      })
    },
    {
      local: join(site, "index.html"),
      attachment,
      protocol: DESIGN_CANVAS_PROTOCOL,
      pageId: JSON.parse(raw).scene.pageId
    } as const
  )
  assert.equal(initialEdit.status, "committed", JSON.stringify(initialEdit))
  assert.equal(initialEdit.revision, 1)
  const insertStage = await withoutHttp("local HTML replay", () =>
    stage("single", { type: "local" })
  )
  assert.equal(insertStage.status, "ready")
  const insert = (baseRevision: number): Promise<CanvasDomInsertResult> =>
    call<CanvasDomInsertResult>(CANVAS_API.commitDomImport, {
      ...attachment,
      mode: "insert",
      jobId: "single",
      commandId: "insert-single",
      baseRevision
    })
  assert.deepEqual(await insert(0), { status: "conflict", revision: 1 })
  assert.deepEqual(await withoutHttp("artboard insert", () => insert(1)), {
    status: "inserted",
    revision: 2
  })
  await expectCentered(true)
  assert.deepEqual(await insert(1), { status: "inserted", revision: 2 })
  const layers = async (): Promise<CanvasNodeSummary[]> => {
    const state = await app!.evaluate(() =>
      globalThis.domFixture.host.command({ type: "get_state" })
    )
    if (!("canUndo" in state) || !("nodes" in state) || !state.nodes) throw new Error("Missing editor layers")
    return state.nodes
  }
  const textCount = async (): Promise<number> =>
    (await layers()).filter((node) => node.text === "Editable dashboard").length
  const instanceCount = async (): Promise<number> =>
    (await layers()).filter((node) => node.type === "INSTANCE").length
  assert.equal(await textCount(), 2)
  assert.ok(await instanceCount() >= 4)
  const insertedLinks = links(await readFile(join(durable, "revisions/2.json"), "utf8"))
  assert.ok(insertedLinks.variables.size > firstLinks.variables.size)
  assert.ok([...insertedLinks.nodes.values()].some(node => node.type === "INSTANCE" && node.componentId?.startsWith("dom_insert-single_")))
  await call(CANVAS_API.history, {
    ...attachment,
    action: "undo",
    commandId: "undo",
    baseRevision: 2
  })
  assert.equal(await textCount(), 1)
  assert.equal(await instanceCount(), firstInstanceCount)
  await call(CANVAS_API.history, {
    ...attachment,
    action: "redo",
    commandId: "redo",
    baseRevision: 3
  })
  assert.equal(await textCount(), 2)
  const redoneInstances = await instanceCount()
  assert.ok(redoneInstances >= 4)
  assert.equal(assetHits.length, 0)

  const imagesBefore = siteHits.filter((path) => path === "/image.png").length
  await stageWeb("url", { type: "url", url: origin(siteServer) + "/ok-redirect" })
  assert.ok(siteHits.includes("/ok-redirect"))
  const imageRequests = siteHits.filter((path) => path === "/image.png").length - imagesBefore
  // A no-store image may be fetched once more while Chromium clones the document for capture.
  assert.ok(
    imageRequests >= 1 && imageRequests <= 3,
    `Unexpected capture image count: ${imageRequests}`
  )
  const webSession = await withoutHttp("URL commit", () =>
    call<CommitResult>(CANVAS_API.commitDomImport, {
      jobId: "url",
      commandId: "web",
      mode: "new"
    })
  )
  assert(webSession.status === "created")
  assert.equal(webSession.session.meta.canvas?.source, "url")
  await app!.evaluate(
    (_electron, url) => globalThis.domFixture.current(url),
    origin(siteServer) + "/web"
  )
  await stageWeb("browser", { type: "current-browser" })
  await call(CANVAS_API.cancelDomImport, { jobId: "browser" })
  await app!.evaluate((_electron, url) => globalThis.domFixture.current(url), origin(siteServer) + "/sign-in")
  const authenticated = await stageWeb("sso", { type: "url", url: origin(siteServer) + "/redirect" })
  assert.ok(siteHits.includes("/redirect"))
  assert.ok(siteHits.includes("/asset-redirect"))
  assert.ok(assetHits.includes("/dashboard"))
  assert.ok(authenticatedImages >= 2, "live navigation and asset localization both send the SSO cookie")
  for (const path of ["missing.css", "missing-import.css", "missing.png"]) {
    assert.ok(authenticated.diagnostics.some((item) =>
      item.code === "resource_missing" && item.message.includes(path)), path)
  }
  assert.ok(assetHits.filter((path) => path.startsWith("/missing.css?")).length >= 2,
    "Canvas retries the failed linked stylesheet during asset localization")
  assert.ok(authenticated.diagnostics.some(({ code }) => code === "resource_load_timeout"))
  assert.ok(authenticated.diagnostics.some(({ code }) => code === "frame_unavailable" || code === "embedded_content"))
  assert.doesNotMatch(JSON.stringify(authenticated.diagnostics), /query-secret/)
  const sso = await withoutHttp("authenticated URL commit", () =>
    call<CommitResult>(CANVAS_API.commitDomImport, {
      jobId: "sso",
      commandId: "authenticated-web",
      mode: "new"
    })
  )
  assert(sso.status === "created")
  const capturedScene = await readFile(join(directory, ".cmb-design", sso.session.id, "revisions/0.json"), "utf8")
  assert.match(capturedScene, /嵌入内容暂不可读取/)
  await app!.evaluate((_electron, url) => globalThis.domFixture.current(url), origin(siteServer) + "/restricted")
  const restrictedNavigations = siteHits.filter(path => path === "/restricted").length
  const restrictedGeneration = await app!.evaluate(() => globalThis.domFixture.generation())
  assert.deepEqual(await stage("browser-restricted", { type: "current-browser", documentGeneration: restrictedGeneration }),
    { status: "needs_user_action", error: "页面返回 HTTP 403，请在浏览器中检查登录或访问限制。" })
  assert.equal((await stage("browser-restricted-confirmed", {
    type: "current-browser", documentGeneration: restrictedGeneration, allowRestrictedPage: true
  })).status, "ready")
  assert.equal(siteHits.filter(path => path === "/restricted").length, restrictedNavigations)
  await app!.evaluate((_electron, url) => globalThis.domFixture.current(url), origin(siteServer) + "/web")
  await assert.rejects(stage("browser-restricted-stale", {
    type: "current-browser", documentGeneration: restrictedGeneration, allowRestrictedPage: true
  }), /网页已切换/)
  await stageWeb("browser-recovered", { type: "current-browser" })
  const browserCreated = await call<CommitResult>(CANVAS_API.commitDomImport, {
    jobId: "browser-recovered", commandId: "browser-recovered", mode: "new",
    designSystemId: "fixture-system"
  })
  assert.equal(browserCreated.status, "created")
  assert.equal(browserCreated.session.meta.designSystemName, "Fixture system")
  const browserCanvasId = browserCreated.session.id
  const browserCanvas = await call<CanvasAvailabilityStatus>(CANVAS_API.attach, {
    sessionId: browserCanvasId, bounds, viewportSeq: 1
  })
  assert.equal(browserCanvas.status, "ready")
  const browserAttachment = { sessionId: browserCanvasId, attachmentId: browserCanvas.attachmentId }
  await call(CANVAS_API.setViewport, { ...browserAttachment, bounds, viewportSeq: 2, visible: true })
  await call(CANVAS_API.setViewport, { ...browserAttachment, bounds, viewportSeq: 3, visible: false })
  assert.equal(await app!.evaluate(() => globalThis.domFixture.host.visible), false)
  await stageWeb("browser-insert", { type: "current-browser" })
  assert.deepEqual(await call<CanvasDomInsertResult>(CANVAS_API.commitDomImport, {
    ...browserAttachment, jobId: "browser-insert", commandId: "browser-insert", mode: "insert",
    baseRevision: 0, expectedWorkspacePath: browserCreated.session.workspacePath
  }), { status: "inserted", revision: 1 })
  await call(CANVAS_API.setViewport, { ...browserAttachment, bounds, viewportSeq: 4, visible: true })
  assert.equal(await app!.evaluate(() => globalThis.domFixture.host.visible), true)
  assert.equal(await textCount(), 2)
  await app.evaluate((_electron, url) => globalThis.domFixture.current(url), origin(siteServer) + "/split")
  assert((await app.evaluate(() => globalThis.domFixture.recordPopup())) >= 2)
  const insertBoards = await splitPage("multi-insert", { type: "current-browser" })
  const splitIds = insertBoards.filter(board => ["page", "menu", "dialog"].includes(board.kind)).map(board => board.id)
  assert.deepEqual(await call<CanvasDomInsertResult>(CANVAS_API.commitDomImport, {
    ...browserAttachment, jobId: "multi-insert", commandId: "multi-insert", mode: "insert",
    selections: [{ jobId: "multi-insert", ids: splitIds }], baseRevision: 1
  }), { status: "inserted", revision: 2 })
  const merged = await readFile(join(directory, ".cmb-design", browserCanvasId, "revisions/2.json"), "utf8")
  assert.match(merged, /动态导出菜单/)
  const mergedScene = JSON.parse(merged).scene
  const nodes = new Map<string, LayerRef>(mergedScene.graph.nodes.entries)
  const importedRoots = nodes.get(mergedScene.pageId)!.childIds.filter(id => id.startsWith("dom_multi-insert_"))
  assert.equal(importedRoots.length, splitIds.length)
  const targets = await app.evaluate(async () => globalThis.domFixture.host.webContents!.executeJavaScript(`(async () => {
    const toggle = document.querySelector(".prototype-controls button")
    if (!toggle) return 0
    toggle.click()
    await new Promise(resolve => requestAnimationFrame(resolve))
    const links = document.querySelectorAll(".prototype-link")
    links[0]?.click()
    await new Promise(resolve => requestAnimationFrame(resolve))
    return document.querySelector(".prototype-controls")?.textContent.includes("返回上一画板") ? links.length : 0
  })()`))
  assert(targets > 0, "remapped prototype links must be navigable after insertion")
  console.log("PASS recorded popup, insertion of multiple editable boards and prototype navigation")
  await assert.rejects(
    stage("main-failure", { type: "url", url: origin(assetServer) + "/404" }),
    /HTTP 404|ERR_HTTP_RESPONSE_CODE_FAILURE/
  )
  await app!.close()
  app = undefined

  page = await boot()
  const reopened = await withoutHttp("canvas attach after restart", () =>
    call<CanvasAvailabilityStatus>(CANVAS_API.attach, {
      sessionId: id,
      bounds,
      viewportSeq: 1
    })
  )
  assert.equal(reopened.status, "ready")
  assert.equal(reopened.revision, 4)
  assert.equal(await textCount(), 2)
  assert.equal(await instanceCount(), redoneInstances)
  console.log(
    "Electron 39 DOM import, shared SSO, cross-origin redirects, resource warnings, offline replay, and durable undo/redo passed"
  )
} finally {
  await app?.close()
  siteServer.closeAllConnections()
  assetServer.closeAllConnections()
  await Promise.all(
    [siteServer, assetServer].map(
      (server) => new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
    )
  )
  await rm(bundle, { recursive: true, force: true, maxRetries: 5 })
  await rm(directory, { recursive: true, force: true, maxRetries: 5 })
}
