/** Real Electron verification: npx tsx tests/design-url-import-electron.spec.mts */
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createServer, type Server } from "node:http"
import { once } from "node:events"
import { build } from "esbuild"
import { buildDesignPreload, designElectronEnv } from "./support/design-electron"
import { createDesignState, type DesignSessionSnapshot } from "../src/shared/managed-design-session"
import { _electron as electron, type ElectronApplication } from "playwright"
import type {
  DesignImportProgress,
  DesignImportRequest,
  DesignImportResult
} from "../src/shared/design-url-import"

type CaptureTestGlobal = typeof globalThis & {
  captureTest: {
    service: import("../src/main/services/design/url-import-service").DesignUrlImportService
    shortBudget: import("../src/main/services/design/url-import-service").DesignUrlImportService
    record: typeof import("../src/main/services/design/interaction-recording").controlDesignFrameInteractionRecording
    profile: import("electron").Session
    defaultSession: import("electron").Session
    current: import("electron").BrowserWindow
    validate: (file: string, signal: AbortSignal) => Promise<void>
    progress: Array<DesignImportProgress & { time: number }>
  }
}

const root = process.cwd()
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "design-url-electron-"))
await fs.mkdir(path.join(temporary, "profile"))
await fs.mkdir(path.join(root, "node_modules/.cache"), { recursive: true })
const bundleDirectory = await fs.mkdtemp(
  path.join(root, "node_modules/.cache/design-url-electron-")
)
let businessRequests = 0
let blockedProbeRequests = 0
const cacheRequests = new Map<string, number>()
let recoverCached404 = false
let application: ElectronApplication | undefined
const listen = async (server: Server): Promise<string> => {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`
}
function serveCacheAsset(
  pathname: string,
  request: import("node:http").IncomingMessage,
  response: import("node:http").ServerResponse
): boolean {
  if (!pathname.startsWith("/capture-cache/") || !pathname.endsWith(".svg")) return false
  cacheRequests.set(pathname, (cacheRequests.get(pathname) ?? 0) + 1)
  if (pathname.includes("/slow-")) {
    response.setHeader("cache-control", "no-store")
    return true
  }
  if (pathname.endsWith("/private.svg")) {
    response.setHeader("cache-control", "no-store")
    const hasCookie = request.headers.cookie?.includes("asset_auth=cache-probe")
    const hasSignedQuery = request.url?.endsWith("?signature=private-cache-probe")
    if (!hasCookie || !hasSignedQuery) {
      response.writeHead(403).end()
      return true
    }
  } else {
    const seconds = pathname.endsWith("/recovered.svg") ? 600 : 0
    response.setHeader("cache-control", `max-age=${seconds}`)
    response.setHeader("etag", `"${pathname}-${recoverCached404 ? "updated" : "initial"}"`)
  }
  if (pathname.endsWith("/recovered.svg") && !recoverCached404) {
    response.writeHead(404).end("missing")
    return true
  }
  response.setHeader("content-type", "image/svg+xml")
  response.end('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>')
  return true
}
const assets = createServer(async (request, response) => {
  const url = request.url || ""
  if (serveCacheAsset(new URL(url, "http://assets.test").pathname, request, response)) return
  if (url === "/interactive") {
    response.setHeader("content-type", "text/html; charset=utf-8")
    response.end(`<html><body><input id="frame-combo" type="text" value="Dropdown"><div id="frame-menu" hidden>Frame options</div>
      <button id="frame-open">Open modal</button><dialog id="frame-modal">Frame modal<button id="frame-close">Close</button></dialog>
      <script>
        document.getElementById('frame-combo').onmousedown=()=>{document.getElementById('frame-menu').hidden=!document.getElementById('frame-menu').hidden};
        document.getElementById('frame-open').onclick=()=>document.getElementById('frame-modal').showModal();
        document.getElementById('frame-close').onclick=()=>document.getElementById('frame-modal').close();
      </script></body></html>`)
  } else if (url === "/frame-cross") {
    response.setHeader("content-type", "text/html; charset=utf-8")
    response.end(`<html><body><h2>CROSS_FRAME</h2><img src="/pixel.svg"><img id="frame-blob"><script>document.getElementById('frame-blob').src=URL.createObjectURL(new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>'],{type:'image/svg+xml'}));</script></body></html>`)
  } else if (url === "/styles/main.css") {
    response.setHeader("content-type", "text/css")
    response.end(
      '@import "nested/colors.css";@font-face{font-family:CaptureFont;src:url(../font.woff2)}body{font-family:CaptureFont;background:rgb(240,245,250)}#content{background-image:url(../pixel.svg);padding:12px}'
    )
  } else if (url === "/styles/nested/colors.css") {
    response.setHeader("content-type", "text/css")
    response.end("#content{color:rgb(12,34,56)}")
  } else if (url === "/font.woff2") {
    response.setHeader("content-type", "font/woff2")
    response.end(
      await fs.readFile(
        path.join(root, "node_modules/@fontsource/inter/files/inter-latin-400-normal.woff2")
      )
    )
  } else if (url === "/pixel.svg") {
    response.setHeader("content-type", "image/svg+xml")
    response.end(
      '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#abc"/></svg>'
    )
  } else {
    response.statusCode = 404
    response.end("missing")
  }
})
let assetsOrigin: string
let origin: string
const website = createServer((request, response) => {
  const pathname = new URL(request.url || "/", "http://site.test").pathname
  if (serveCacheAsset(pathname, request, response)) return
  response.setHeader("content-type", "text/html; charset=utf-8")
  if (pathname === "/capture-cache/page") {
    response.setHeader("set-cookie", "asset_auth=cache-probe; HttpOnly; Path=/; SameSite=Lax")
    response.end(`<!doctype html><p>Cache probe</p>
      <img src="/capture-cache/renderer-same.svg">
      <img src="${assetsOrigin}/capture-cache/renderer-cross.svg">
      <template>
        <img src="/capture-cache/session-control.svg">
        <img src="/capture-cache/cold.svg">
        <img src="/capture-cache/recovered.svg">
        <img src="/capture-cache/private.svg?signature=private-cache-probe">
      </template>`)
    return
  }
  if (pathname === "/capture-cache/soft-budget") {
    response.end(`<!doctype html><p>Optional cutoff</p>
      <style>.unused{background-image:url(/capture-cache/slow-background.svg)}</style>
      <img width="8" height="8" style="margin-top:10000px" loading="lazy" src="/capture-cache/slow-image.svg">`)
    return
  }
  if (pathname === "/capture-normalization") {
    response.end(`<!doctype html><html><head>
      <link rel="Stylesheet" href="/capture-style/theme.css"></head><body style="margin:0">
      <main id="fixed" style="position:fixed;inset:0">FIXED_CONTENT
        <canvas id="empty-canvas" width="0" height="0"></canvas>
        <img id="empty-src" src=""><img id="fragment-src" src="#local">
        <div id="shadow-host"></div>
      </main>
      <script>
        document.getElementById('shadow-host').attachShadow({mode:'open'}).innerHTML=
          '<img id="shadow-lazy" loading="lazy" style="position:absolute;top:4000px" width="8" height="8" src="/capture-style/tile.svg">';
      </script></body></html>`)
    return
  }
  if (pathname === "/capture-style/theme.css") {
    response.setHeader("content-type", "text/css")
    response.end('#fixed{background-image:image-set("tile.svg" type("image/svg+xml") 1x)}')
    return
  }
  if (pathname === "/capture-style/tile.svg" || pathname === "/blocked-probe.svg") {
    if (pathname === "/blocked-probe.svg") blockedProbeRequests++
    response.setHeader("content-type", "image/svg+xml")
    response.end(
      '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="red"/></svg>'
    )
    return
  }
  if (pathname === "/interactive") {
    response.end(`<html><body><button id="toggle" aria-expanded="false">Dropdown</button><div id="menu" hidden>Options</div><iframe id="interactive-frame" src="${assetsOrigin}/interactive"></iframe><script>
      document.getElementById('toggle').onclick=()=>{const menu=document.getElementById('menu');menu.hidden=!menu.hidden;document.getElementById('toggle').setAttribute('aria-expanded',String(!menu.hidden))};
      </script></body></html>`)
    return
  }
  if (pathname === "/live") {
    response.end(`<main>LIVE_CONTENT</main><script>
      let tick = 0;
      setInterval(() => document.body.dataset.tick = String(++tick), 50);
    </script>`)
    return
  }
  if (pathname === "/parallel-frames") {
    response.end(`<iframe src="/same"></iframe><iframe src="/same"></iframe><iframe src="/same"></iframe>
      <script>
        const pending = [];
        let ready = false;
        addEventListener('message', event => {
          if (ready || event.data?.kind !== 'identify') return;
          event.stopImmediatePropagation();
          pending.push(event);
          if (pending.length !== 3) return;
          ready = true;
          for (const message of pending)
            dispatchEvent(new MessageEvent('message', {data: message.data, source: message.source}));
        }, true);
      </script>`)
    return
  }
  if (pathname === "/frames") {
    response.end(`<html><head><title>FRAME_TREE</title></head><body>
      <iframe src="/same" onload="this.contentDocument.querySelector('h2').textContent='FIRST_INSTANCE'"></iframe>
      <iframe src="/same" onload="this.contentDocument.querySelector('h2').textContent='SECOND_INSTANCE'"></iframe>
      <iframe src="${assetsOrigin}/frame-cross"></iframe>
      <iframe src="/huge"></iframe>
      <iframe srcdoc="<html><body>SRCDOC_FRAME<iframe src='${origin}/nested'></iframe></body></html>"></iframe>
      </body></html>`)
    return
  }
  if (pathname === "/huge") { response.end("<html><body>" + "<span>超出节点预算</span>".repeat(30001) + "</body></html>"); return }
  if (pathname === "/same" || pathname === "/nested") {
    response.end(`<html><body><h2>${pathname === "/same" ? "SAME_FRAME" : "NESTED_FRAME"}</h2><img src="${assetsOrigin}/pixel.svg"></body></html>`)
    return
  }
  if (pathname === "/login") {
    response.setHeader("set-cookie", "auth=shared-profile; HttpOnly; Path=/; SameSite=Lax")
    response.end("<p>登录已完成</p>")
    return
  }
  if (pathname === "/business") {
    businessRequests++
    response.end("ok")
    return
  }
  if (pathname === "/slow") return // Cancellation must destroy the unfinished capture.
  if (pathname === "/private" && !request.headers.cookie?.includes("auth=shared-profile")) {
    response.end(
      '<h1>登录</h1><input type="password" value="must-not-export"><button>登录</button>'
    )
    return
  }
  if (pathname === "/session") {
    response.end(`<h1 id="session-state">${""}</h1><input id="value">
      <dialog id="open-dialog">当前弹窗</dialog><div id="open-popover" popover="manual">当前浮层</div>
      <dialog id="closed-dialog">未展开的弹窗</dialog><div id="closed-popover" popover>未展开的浮层</div><script>
      sessionStorage.setItem('private-state','CURRENT_TAB');
      document.getElementById('session-state').textContent=sessionStorage.getItem('private-state');
      document.getElementById('value').value='USER_EDITED';
      window.inMemoryToken='must-not-export';
      document.getElementById('open-dialog').showModal();
      document.getElementById('open-popover').showPopover();</script>`)
    return
  }
  response.end(`<!doctype html><html><head><title>动态测试页面</title>
    <link rel="stylesheet" href="${assetsOrigin}/styles/main.css"><style id="runtime-style"></style></head>
    <body><main id="content">loading</main><img id="blob-image"><canvas width="20" height="20"></canvas>
    <input id="edited"><select><option>A</option><option id="chosen">B</option></select><div id="shadow"></div>
    <a id="external" href="/business">链接</a><form action="/business"><button>提交</button></form>
    <script>
      fetch('/business');
      setTimeout(()=>{
        document.getElementById('content').textContent='SIGNED_IN_DYNAMIC';
        document.getElementById('edited').value='CURRENT_VALUE';
        document.getElementById('chosen').selected=true;
        document.getElementById('runtime-style').sheet.insertRule('#edited{border:3px solid rgb(10,20,30)}');
        document.getElementById('blob-image').src=URL.createObjectURL(new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="red"/></svg>'],{type:'image/svg+xml'}));
        const context=document.querySelector('canvas').getContext('2d');context.fillStyle='blue';context.fillRect(0,0,20,20);
        const shadow=document.getElementById('shadow').attachShadow({mode:'open'});shadow.innerHTML='<style>span{color:rgb(100,50,20)}</style><span>SHADOW_CONTENT</span>';
        const sheet=new CSSStyleSheet();sheet.replaceSync('main{border-radius:7px}');document.adoptedStyleSheets=[sheet];
      },100);
    </script></body></html>`)
})
try {
  const preload = path.join(bundleDirectory, "preload.cjs")
  const shell = path.join(bundleDirectory, "workspace.html")
  await buildDesignPreload(preload)
  await fs.writeFile(shell, "<!doctype html><title>URL workspace</title>")
  const main = path.join(bundleDirectory, "main.cjs")
  await build({
    stdin: {
      resolveDir: root,
      contents: `
    import { app, BrowserWindow, session, ipcMain } from 'electron';
    import { DatabaseSync } from 'node:sqlite';
    import { readFileSync } from 'node:fs';
    import { NativeSqliteAdapter } from './src/main/db/native-sqlite-adapter';
    import { DesignSessionStore } from './src/main/services/design/session-store';
    import { DesignRunManager } from './src/main/services/design/run-manager';
    import { registerDesignUrlImportHandlers } from './src/main/ipc/design-url-import';
    import { DesignUrlImportService, validateCapturedArtifact } from './src/main/services/design/url-import-service';
    import { captureDesignPage } from './src/main/services/design/page-capture';
    import { localizeCaptureAssets } from './src/main/services/design/capture-assets';
    import { controlDesignFrameInteractionRecording } from './src/main/services/design/interaction-recording';
    import { getBuiltinBrowserSession } from './src/main/browser/core/browser-profile-session';
    import { setGlobalBrowserService } from './src/main/browser/core/browser-service-registry';
    app.setPath('userData', process.env.DESIGN_URL_TEST_PROFILE);
    app.whenReady().then(async () => {
      const workspace = ${JSON.stringify(temporary)};
      const store = new DesignSessionStore(new NativeSqliteAdapter(new DatabaseSync(":memory:")));
      const manager = new DesignRunManager(store, { execute: async () => {}, abort() {}, finalize: x => x, publish() {} });
      const owner = new BrowserWindow({ show: false, webPreferences: {
        preload: ${JSON.stringify(preload)}, contextIsolation: true, sandbox: true
      }});
      ipcMain.handle("design:sessions-list", () => manager.list());
      ipcMain.handle("design:group-create", (_, input) => manager.createGroup(input));
      registerDesignUrlImportHandlers(() => workspace, (_, commit, capture) => {
        if (commit.mode !== "create" || !capture.editingPath || !capture.baseline ||
          commit.seed.state.artifactPath !== capture.editingPath) throw new Error("缺少网页原始导入基线");
        return manager.create({ ...commit.seed, groupId: commit.groupId, initialSettings: commit.initialSettings,
          state: { ...commit.seed.state, html: readFileSync(capture.editingPath, "utf8") }
        }, false, undefined, { kind: "webpage", generationScope: "delta", baseline: capture.baseline,
          importedAt: new Date().toISOString(), messageBoundary: 0 });
      }, win => win === owner);
      await owner.loadFile(${JSON.stringify(shell)});
      const current = new BrowserWindow({show:false,webPreferences:{session:getBuiltinBrowserSession(),backgroundThrottling:false,contextIsolation:true,nodeIntegration:false,sandbox:true}});
      current.loadURL('about:blank');
      setGlobalBrowserService({getWebContents:()=>current.webContents});
      const profile = getBuiltinBrowserSession();
      const shortBudget = new DesignUrlImportService({
        capture: captureDesignPage,
        localize: (options) => localizeCaptureAssets({ ...options, optionalBudgetMs: 100 }),
        validate: validateCapturedArtifact,
        fetch: (url, init) => profile.fetch(url, init)
      });
      globalThis.captureTest={owner,service:new DesignUrlImportService(),shortBudget,validate:validateCapturedArtifact,record:controlDesignFrameInteractionRecording,current,profile,defaultSession:session.defaultSession,progress:[]};
    });
  `
    },
    bundle: true,
    outfile: main,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron", "css-tree", "parse5"]
  })
  const executablePath =
    process.platform === "darwin"
      ? path.join(root, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")
      : path.join(
          root,
          "node_modules/electron/dist",
          process.platform === "win32" ? "electron.exe" : "electron"
        )
  assetsOrigin = await listen(assets)
  origin = await listen(website)
  const environment = { ...designElectronEnv(), DESIGN_URL_TEST_PROFILE: path.join(temporary, "profile") }
  console.log("Starting Electron capture integration")
  application = await electron.launch({
    executablePath,
    args: [main],
    env: environment,
    timeout: 20_000
  })
  await application.evaluate(async () => {
    while (!(globalThis as CaptureTestGlobal).captureTest) await new Promise((resolve) => setTimeout(resolve, 10))
  })
  const run = async (
    name: string,
    extra: Partial<DesignImportRequest> = {},
    service: "service" | "shortBudget" = "service"
  ): Promise<DesignImportResult> =>
    application!.evaluate(
      async (_electron, { request, service }) => {
        const test = (globalThis as CaptureTestGlobal).captureTest
        return test[service].run(11, request, (event: DesignImportProgress) =>
          test.progress.push({ ...event, time: Date.now() })
        )
      },
      {
        service,
        request: {
          requestId: name,
          source: "url" as const,
          url: `${origin}/private?secret=not-in-manifest`,
          workspacePath: temporary,
          ...extra
        }
      }
    ) as Promise<DesignImportResult>
  const finish = (requestId: string, keep = true, service: "service" | "shortBudget" = "service"): Promise<boolean> =>
    application!.evaluate(
      async (_electron, data) =>
        (globalThis as CaptureTestGlobal).captureTest[data.service].finish(11, data.requestId, data.keep),
      { requestId, keep, service }
    )

  const owner = application.windows().find((page) => page.url().endsWith("/workspace.html"))
  assert.ok(owner)
  const groupId = await owner.evaluate(
    async () => (await window.api.design.sessions.createGroup!({ title: "网页设计" })).id
  )
  const id = "ds_cafefeed"
  const capture = (requestId: string): Promise<DesignImportResult> =>
    owner.evaluate(
      ({ requestId, url }) => window.api.design.importFromUrl({ requestId, source: "url", url }),
      { requestId, url: origin + "/live" }
    )
  const countSessions = (): Promise<number> =>
    owner.evaluate(async () => (await window.api.design.sessions.list()).length)
  const discarded = await capture("discarded-draft")
  assert.equal(discarded.success, true, JSON.stringify(discarded))
  assert.equal(await countSessions(), 0)
  await owner.evaluate(() => window.api.design.cancelUrlImport("discarded-draft"))
  assert.equal(await countSessions(), 0)
  await assert.rejects(fs.access(discarded.artifactPath!))
  const staged = await capture("grouped-draft")
  assert.equal(staged.success, true, JSON.stringify(staged))
  const prepared = await owner.evaluate(
    (id) => window.api.design.prepareUrlImportForEditing("grouped-draft", id),
    id
  )
  assert.ok(prepared.success && prepared.artifactPath, JSON.stringify(prepared))
  assert.equal(await countSessions(), 0)
  const commit = (target: string | null): Promise<DesignSessionSnapshot> =>
    owner.evaluate(
      ({ target, seed }) =>
        window.api.design.commitUrlImport("grouped-draft", {
          mode: "create",
          seed,
          groupId: target,
          initialSettings: { memoryEnabled: true, outputStyle: "concise" }
        }),
      {
        target,
        seed: {
          id,
          workspacePath: temporary,
          meta: {
            id,
            title: "网页设计稿",
            kind: "import_url" as const,
            createdAt: 1,
            updatedAt: 1,
            designSystemId: "brand"
          },
          state: {
            ...createDesignState(),
            selectedModelId: "builtin:test",
            selectedDesignSystemId: "brand",
            artifactPath: prepared.artifactPath!
          }
        }
      }
    )
  const imported = await commit(groupId)
  assert.equal(imported.meta.groupId, groupId)
  assert.equal(imported.state.selectedModelId, "builtin:test")
  assert.equal(imported.state.selectedDesignSystemId, "brand")
  assert.equal(imported.settings?.outputStyle, "concise")
  assert.match(imported.state.html, /LIVE_CONTENT/)
  assert.equal((await commit(groupId)).id, id)
  await assert.rejects(commit(null), /已绑定其他创建参数/)
  assert.equal(await countSessions(), 1)
  console.log("PASS cancellation without ghost sessions, grouped URL adoption and replay isolation")

  const cacheAsset = (name: string): string => `${origin}/capture-cache/${name}.svg`
  const requestsFor = (name: string): number => cacheRequests.get(`/capture-cache/${name}.svg`) ?? 0
  const cacheStatus = (url: string, cache: RequestCache): Promise<number> =>
    application!.evaluate(async (_electron, { url, cache }) => {
      const test = (globalThis as CaptureTestGlobal).captureTest
      const response = await test.profile.fetch(url, { cache, credentials: "include" })
      await response.arrayBuffer()
      return response.status
    }, { url, cache })

  await application.evaluate(async (_electron, url) => {
    await (globalThis as CaptureTestGlobal).captureTest.current.loadURL(url)
  }, `${origin}/capture-cache/page`)
  assert.equal(requestsFor("renderer-same"), 1)
  assert.equal(requestsFor("renderer-cross"), 1)
  assert.equal(requestsFor("cold"), 0)
  assert.equal(await cacheStatus(cacheAsset("session-control"), "default"), 200)
  assert.equal(await cacheStatus(cacheAsset("recovered"), "default"), 404)
  recoverCached404 = true
  assert.equal(await cacheStatus(cacheAsset("recovered"), "force-cache"), 404)
  assert.equal(requestsFor("recovered"), 1)

  const cached = await run("asset-cache", { source: "current-browser" })
  assert.equal(cached.status, "completed", JSON.stringify(cached))
  assert.ok(!cached.warnings.some(({ code }) => code === "resource_missing"))
  const cachedManifest = await fs.readFile(
    path.join(path.dirname(cached.artifactPath!), "capture-manifest.json"), "utf8"
  )
  assert.doesNotMatch(cachedManifest + cached.html, /private-cache-probe|asset_auth|cache-probe/)
  assert.deepEqual(
    JSON.parse(cachedManifest).resources.map(({ source }: { source: string }) => source).sort(),
    [
      `${assetsOrigin}/capture-cache/renderer-cross.svg`,
      ...["renderer-same", "session-control", "cold", "recovered", "private"].map(cacheAsset)
    ].sort()
  )
  assert.equal(requestsFor("session-control"), 1, "Session-warmed stale asset should be reused")
  assert.equal(requestsFor("cold"), 1)
  assert.equal(requestsFor("recovered"), 2, "reload should recover the cached 404")
  assert.equal(requestsFor("private"), 1, "Asset request should use HttpOnly credentials")
  const rendererCacheRequests = {
    sameOrigin: requestsFor("renderer-same") - 1,
    crossOrigin: requestsFor("renderer-cross") - 1
  }
  for (const count of Object.values(rendererCacheRequests)) assert.ok(count === 0 || count === 1)
  console.log("PASS asset cache, cached 404 recovery and authenticated fallback", {
    rendererCacheRequests, sessionWarmedRequests: requestsFor("session-control") - 1
  })
  await finish("asset-cache", false)

  const degraded = await run(
    "asset-soft-budget", { url: `${origin}/capture-cache/soft-budget` }, "shortBudget"
  )
  assert.equal(degraded.status, "completed", JSON.stringify(degraded))
  assert.equal(degraded.warnings.filter(({ code }) => code === "resource_soft_budget").length, 1)
  assert.match(degraded.html!, /src="data:image\/svg\+xml/)
  assert.match(degraded.html!, /url\(data:,\)/)
  assert.doesNotMatch(degraded.html!, /\/capture-cache\/slow-/)
  const placeholder = await application.evaluate(async ({ BrowserWindow }, filePath) => {
    const preview = new BrowserWindow({ show: false, webPreferences: { sandbox: true } })
    try {
      await preview.loadFile(filePath)
      return await preview.webContents.executeJavaScript(
        'Array.from(document.images, (img) => [img.complete, img.naturalWidth, img.naturalHeight])'
      )
    } finally {
      preview.destroy()
    }
  }, degraded.artifactPath!)
  assert.deepEqual(placeholder, [[true, 1, 1]])
  console.log("PASS real validator accepts the soft-budget image and CSS placeholders")
  await finish("asset-soft-budget", false, "shortBudget")

  const validationDirectory = path.join(temporary, "validation")
  await fs.mkdir(validationDirectory)
  await fs.writeFile(path.join(validationDirectory, "empty.html"), "<html><body></body></html>")
  await fs.writeFile(
    path.join(validationDirectory, "valid.html"),
    "<html><body>FRAME_CONTENT</body></html>"
  )
  await fs.writeFile(
    path.join(validationDirectory, "broken.html"),
    '<html><body><img src="missing.png"></body></html>'
  )
  const validateFile = (file: string): Promise<void> =>
    application!.evaluate(
      async (_electron, target) =>
        (globalThis as CaptureTestGlobal).captureTest.validate(
          target,
          new AbortController().signal
        ),
      file
    )
  for (const [name, parentStyle, frameStyle, source, valid] of [
    ["hidden", "", "visibility:hidden", "empty.html", true],
    ["inherited-hidden", "visibility:hidden", "", "empty.html", true],
    ["collapsed", "", "visibility:collapse", "empty.html", true],
    ["display-none", "", "display:none", "empty.html", true],
    ["zero-width", "", "width:0", "empty.html", true],
    ["zero-height", "", "height:0", "empty.html", true],
    ["transparent", "", "opacity:0", "empty.html", true],
    ["ancestor-transparent", "opacity:0", "opacity:1", "empty.html", true],
    ["visible-empty", "", "", "empty.html", false],
    ["visible-override", "visibility:hidden", "visibility:visible", "empty.html", false],
    ["visible-content", "", "", "valid.html", true],
    ["visible-broken-image", "", "", "broken.html", false],
    ["below-fold-broken-image", "margin-top:3000px", "", "broken.html", false]
  ] as const) {
    const filePath = path.join(validationDirectory, `${name}.html`)
    await fs.writeFile(filePath, `<html><body><p>MAIN_CONTENT</p><div style="${parentStyle}"><iframe
      width="1" height="1" style="${frameStyle}" data-design-capture-frame="f_1" src="${source}"></iframe></div></body></html>`)
    if (valid) await validateFile(filePath)
    else
      await assert.rejects(
        validateFile(filePath),
        source === "broken.html"
          ? /快照预览验证失败.*f_1.*第 1 张图片未能解码/
          : /快照预览验证失败.*f_1.*缺少可见内容/
      )
  }
  await assert.rejects(
    validateFile(path.join(validationDirectory, "missing-private-file.html")),
    (error: Error) => {
      assert.match(error.message, /快照预览验证失败.*页面加载/)
      assert.doesNotMatch(error.message, /missing-private-file/)
      return true
    }
  )
  const remoteFile = path.join(validationDirectory, "remote.html")
  await fs.writeFile(
    remoteFile,
    `<p>REMOTE_PROBE</p><img src="${origin}/blocked-probe.svg?token=private-token#fragment">`
  )
  await assert.rejects(validateFile(remoteFile), (error: Error) => {
    assert.match(error.message, /快照预览验证失败.*远程资源 image .*\/blocked-probe\.svg/)
    assert.doesNotMatch(error.message, /private-token|#fragment/)
    return true
  })
  assert.equal(blockedProbeRequests, 0)
  console.log("PASS hidden helper frames do not fail validation; visible frames still require complete content")

  const normalized = await run("normalized", { url: origin + "/capture-normalization" })
  assert.equal(normalized.success, true, JSON.stringify(normalized))
  assert.ok(normalized.warnings.some(({ code }) => code === "canvas_unreadable"))
  assert.ok(!normalized.warnings.some(({ code }) => code === "resource_missing"))
  assert.doesNotMatch(normalized.html!, /data-design-capture-sheet-base|loading="lazy"/)
  const normalizedPreview = await application.evaluate(async ({ BrowserWindow }, filePath) => {
    const preview = new BrowserWindow({
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })
    try {
      await preview.loadFile(filePath)
      return await preview.webContents.executeJavaScript(`({
        height: document.body.getBoundingClientRect().height,
        fixed: document.getElementById('fixed').innerText.trim(),
        canvas: document.getElementById('empty-canvas').tagName,
        image: document.getElementById('shadow-lazy').naturalWidth,
        empty: document.getElementById('empty-src').hasAttribute('src'),
        fragment: document.getElementById('fragment-src').hasAttribute('src'),
        background: getComputedStyle(document.getElementById('fixed')).backgroundImage
      })`)
    } finally {
      preview.destroy()
    }
  }, normalized.artifactPath!)
  const { background, ...markup } = normalizedPreview
  assert.deepEqual(markup, {
    height: 0,
    fixed: "FIXED_CONTENT",
    canvas: "CANVAS",
    image: 8,
    empty: false,
    fragment: false
  })
  assert.match(background, /image-set.*\/assets\/[a-f0-9]+\.svg/)
  await finish("normalized", false)
  console.log(
    "PASS fixed-root capture, empty canvas, lazy Shadow DOM image and inlined image-set CSS"
  )

  const login = await run("login-required")
  assert.equal(login.status, "needs_user_action")
  assert.ok(login.screenshotDataUrl)
  console.log("PASS login page requires user action")
  await application.evaluate(async (_electron, url) => {
    const test = (globalThis as CaptureTestGlobal).captureTest
    await test.defaultSession.cookies.set({ url, name: "auth", value: "wrong-profile" })
    await test.current.webContents.loadURL(url + "/login")
  }, origin)
  const result = await run("authenticated")
  assert.equal(result.success, true, JSON.stringify(result))
  assert.match(result.html!, /SIGNED_IN_DYNAMIC/)
  assert.match(result.html!, /SHADOW_CONTENT/)
  assert.match(result.html!, /CURRENT_VALUE/)
  assert.match(result.html!, /<option id="chosen" selected/)
  assert.doesNotMatch(result.html!, /fetch\('|setTimeout\(|attachShadow\(/)
  const manifest = await fs.readFile(
    path.join(path.dirname(result.artifactPath!), "capture-manifest.json"),
    "utf8"
  )
  assert.doesNotMatch(manifest, /not-in-manifest|shared-profile|wrong-profile/)
  assert.ok((await fs.readdir(path.join(path.dirname(result.artifactPath!), "assets"))).length >= 5)
  await finish("authenticated")
  const requestsAfterCapture = businessRequests
  console.log(
    "PASS shared HttpOnly cookies, dynamic DOM, CSSOM, blob, canvas, shadow and recursive resources"
  )

  const before = await application.evaluate(() =>
    (globalThis as CaptureTestGlobal).captureTest.current.webContents.getURL()
  )
  assert.equal(
    before,
    origin + "/login",
    "background capture must preserve the user's current page"
  )
  await application.evaluate(async (_electron, url) => {
    await (globalThis as CaptureTestGlobal).captureTest.current.webContents.loadURL(url)
  }, origin + "/session")
  const current = await run("current-page", { source: "current-browser" })
  assert.equal(current.success, true, JSON.stringify(current))
  assert.match(current.html!, /CURRENT_TAB/)
  assert.match(current.html!, /USER_EDITED/)
  assert.doesNotMatch(current.html!, /inMemoryToken|must-not-export/)
  const capturedLayers = await application.evaluate(async ({ BrowserWindow }, filePath) => {
    const preview = new BrowserWindow({ show: false, webPreferences: {
      contextIsolation: true, nodeIntegration: false, sandbox: true
    } })
    try {
      await preview.loadFile(filePath)
      return await preview.webContents.executeJavaScript(`({
        modal: document.getElementById('open-dialog').matches(':modal'),
        popover: document.getElementById('open-popover').matches(':popover-open'),
        closedDialog: document.getElementById('closed-dialog').open,
        closedPopover: document.getElementById('closed-popover').matches(':popover-open'),
        sourceScript: !!document.querySelector('script:not([data-design-capture-runtime])')
      })`)
    } finally {
      preview.destroy()
    }
  }, current.artifactPath!)
  assert.deepEqual(capturedLayers, {
    modal: true, popover: true, closedDialog: false, closedPopover: false, sourceScript: false
  })
  await finish("current-page", false)
  console.log("PASS current-page capture preserves tab storage, input state and open dialog/popover state")

  await application.evaluate(async (_electron, url) => {
    await (globalThis as CaptureTestGlobal).captureTest.current.webContents.loadURL(url)
  }, origin + "/live")
  const live = await run("live-current-page", { source: "current-browser" })
  assert.equal(live.success, true, JSON.stringify(live))
  assert.ok(live.warnings.some(({ code }) => code === "render_unsettled"))
  const settleTime = await application.evaluate(() => {
    const events = (globalThis as CaptureTestGlobal).captureTest.progress.filter(
      (event) => event.requestId === "live-current-page"
    )
    return (
      events.find((event) => event.stage === "extracting")!.time -
      events.find((event) => event.stage === "waiting_render")!.time
    )
  })
  assert.ok(settleTime < 6_000, `Current page took ${settleTime}ms to begin extracting`)
  await finish("live-current-page", false)
  console.log("PASS live current-page capture uses the shorter settling window")

  await application.evaluate(async (_electron, url) => {
    const test = (globalThis as CaptureTestGlobal).captureTest
    await test.current.loadURL(url)
    await test.record(test.current.webContents, "start")
  }, origin + "/interactive")
  const interactivePage = application.windows().find(page => page.url() === origin + "/interactive")
  assert.ok(interactivePage)
  await interactivePage.click("#toggle")
  await interactivePage.waitForTimeout(400)
  for (const selector of ["#frame-combo", "#frame-combo", "#frame-open", "#frame-close"]) {
    await interactivePage.frameLocator("#interactive-frame").locator(selector).click()
    await interactivePage.waitForTimeout(400)
  }
  await interactivePage.click("#toggle")
  await interactivePage.waitForTimeout(400)
  const recordingStatus = await application.evaluate(async () => {
    const test = (globalThis as CaptureTestGlobal).captureTest
    return test.record(test.current.webContents, "status")
  })
  assert.equal(recordingStatus.count, 6)
  const interactive = await run("recorded-clicks", { source: "current-browser" })
  assert.equal(interactive.success, true, JSON.stringify(interactive))
  assert.ok(interactive.warnings.some(warning => warning.code === "recorded_interactions"))
  const replayed = await application.evaluate(async ({ BrowserWindow }, file) => {
    const preview = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
    try {
      await preview.loadFile(file)
      return await preview.webContents.executeJavaScript(`(() => {
        const button=document.getElementById('toggle'),menu=document.getElementById('menu');
        button.click(); const opened=!menu.hidden; button.click();
        const frame=document.getElementById('interactive-frame').contentDocument;
        const combo=frame.getElementById('frame-combo'),frameMenu=frame.getElementById('frame-menu');
        combo.click(); const frameOpened=!frameMenu.hidden; combo.click();
        frame.getElementById('frame-open').click(); const modal=frame.getElementById('frame-modal').matches(':modal');
        frame.getElementById('frame-close').click();
        return {opened,closed:menu.hidden,sourceHandlers:button.hasAttribute('onclick'),
          frameOpened,frameClosed:frameMenu.hidden,modal,modalClosed:!frame.getElementById('frame-modal').open};
      })()`)
    } finally { preview.destroy() }
  }, interactive.artifactPath!)
  assert.deepEqual(replayed, { opened: true, closed: true, sourceHandlers: false,
    frameOpened: true, frameClosed: true, modal: true, modalClosed: true })
  await finish("recorded-clicks", false)
  console.log("PASS current-browser interaction recording survives capture, asset localization, validation and offline replay")

  const frameResult = await run("frame-tree", { url: origin + "/frames" })
  assert.equal(frameResult.success, true, JSON.stringify(frameResult))
  const frameDirectory = path.join(path.dirname(frameResult.artifactPath!), "frames")
  const frameFiles = await fs.readdir(frameDirectory)
  assert.equal(frameFiles.length, 6)
  assert.ok(frameResult.warnings.some(warning => warning.code === "frame_screenshot"))
  const allFrameHtml = (await Promise.all(frameFiles.map(file => fs.readFile(path.join(frameDirectory, file), "utf8")))).join("\n")
  for (const text of ["FIRST_INSTANCE", "SECOND_INSTANCE", "CROSS_FRAME", "SRCDOC_FRAME", "NESTED_FRAME"]) assert.ok(allFrameHtml.includes(text), text)
  assert.doesNotMatch(allFrameHtml, /createObjectURL|src="https?:/)
  await finish("frame-tree")
  console.log("PASS same URL instances, cross-origin, srcdoc, nested frame capture and per-frame blobs")

  const parallel = await run("parallel-frames", { url: origin + "/parallel-frames" })
  assert.equal(parallel.success, true, JSON.stringify(parallel))
  assert.ok(!parallel.warnings.some(({ code }) => code === "frame_unavailable"))
  assert.equal(
    (await fs.readdir(path.join(path.dirname(parallel.artifactPath!), "frames"))).length,
    3
  )
  await finish("parallel-frames", false)
  console.log("PASS child frame handshakes run concurrently after bridge installation")

  const pending = run("cancel-test", { url: origin + "/slow" })
  await new Promise((resolve) => setTimeout(resolve, 250))
  const wrongOwner = await application.evaluate(() =>
    (globalThis as CaptureTestGlobal).captureTest.service.cancel(22, "cancel-test")
  )
  assert.equal(wrongOwner, false)
  await application.evaluate(() =>
    (globalThis as CaptureTestGlobal).captureTest.service.cancel(11, "cancel-test")
  )
  assert.equal((await pending).status, "cancelled")
  const navigation = run("navigation-test", { source: "current-browser" })
  await new Promise((resolve) => setTimeout(resolve, 150))
  await application.evaluate(
    async (_electron, url) => (globalThis as CaptureTestGlobal).captureTest.current.webContents.loadURL(url),
    origin + "/login"
  )
  assert.equal((await navigation).status, "failed")
  console.log("PASS cancellation ownership and navigation races")

  website.closeAllConnections()
  assets.closeAllConnections()
  await new Promise<void>((resolve) => website.close(() => resolve()))
  await new Promise<void>((resolve) => assets.close(() => resolve()))
  const offlineFrames = path.join(temporary, "offline-frames")
  await fs.cp(path.dirname(frameResult.artifactPath!), offlineFrames, { recursive: true })
  const frameOffline = await application.evaluate(async ({ BrowserWindow }, filePath) => {
    const preview = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
    try {
      await preview.loadFile(filePath)
      return await preview.webContents.executeJavaScript(`(() => {
        const read = doc => ({ text: doc.body.innerText, images: [...doc.images].every(img => img.complete && img.naturalWidth > 0), frames: [...doc.querySelectorAll('iframe')].map(frame => read(frame.contentDocument)) });
        return read(document);
      })()`)
    } finally { preview.destroy() }
  }, path.join(offlineFrames, "index.html"))
  const offlineText = JSON.stringify(frameOffline)
  for (const text of ["FIRST_INSTANCE", "SECOND_INSTANCE", "CROSS_FRAME", "SRCDOC_FRAME", "NESTED_FRAME"]) assert.ok(offlineText.includes(text), text)
  assert.doesNotMatch(offlineText, /"images":false/)
  console.log("PASS independent offline frame tree with complete images")
  const exported = path.join(temporary, "exported")
  await fs.cp(path.dirname(result.artifactPath!), exported, { recursive: true })
  const offline = await application.evaluate(
    async ({ BrowserWindow }, filePath) => {
      const window = new BrowserWindow({
        show: false,
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
      })
      try {
        await window.loadFile(filePath)
        return await window.webContents.executeJavaScript(`(() => ({
        text:document.getElementById('content').textContent,
        color:getComputedStyle(document.getElementById('content')).color,
        radius:getComputedStyle(document.getElementById('content')).borderRadius,
        images:[...document.images].every(image=>image.complete&&image.naturalWidth>0),
        api:typeof window.api,
        scripts:[...document.scripts].map(script=>script.hasAttribute('data-design-capture-runtime'))
      }))()`)
      } finally {
        window.destroy()
      }
    },
    path.join(exported, "index.html")
  )
  assert.equal(offline.text, "SIGNED_IN_DYNAMIC")
  assert.equal(offline.color, "rgb(12, 34, 56)")
  assert.equal(offline.radius, "7px")
  assert.equal(offline.images, true)
  assert.equal(offline.api, "undefined")
  assert.deepEqual(offline.scripts, [true])
  assert.equal(businessRequests, requestsAfterCapture)
  console.log(
    "PASS independent offline export preserves appearance and never replays source business scripts"
  )
} finally {
  await application?.close()
  website.closeAllConnections()
  assets.closeAllConnections()
  website.close()
  assets.close()
  await fs.rm(temporary, { recursive: true, force: true })
  await fs.rm(bundleDirectory, { recursive: true, force: true })
}
