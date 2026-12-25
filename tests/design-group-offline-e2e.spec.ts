/** Real Chromium coverage for exported multi-page groups and preview navigation.
 * Run: CHROMIUM_EXECUTABLE_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
 *   npx tsx tests/design-group-offline-e2e.spec.ts
 */
import assert from "node:assert/strict"
import http from "node:http"
import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { AddressInfo } from "node:net"
import { pathToFileURL } from "node:url"
import AdmZip from "adm-zip"
import { chromium, type Page } from "playwright"
import { GroupExportService } from "../src/main/services/design/group-export.ts"
import { DESIGN_PREVIEW_NAVIGATION_SCRIPT } from "../src/renderer/src/lib/design-preview-navigation.ts"
import {
  createDesignState,
  type DesignSessionSnapshot
} from "../src/shared/managed-design-session.ts"
import {
  resolveDesignGroupRoute,
  type DesignGroupRoute
} from "../src/shared/design-group-route.ts"

const groupId = "dg_offline_e2e"

function pageHtml(body: string, scripts: string[] = []) {
  return `<!doctype html><html><head><meta charset="utf-8"></head><body>${body}${scripts
    .map((script) => `<script src="${script}"></script>`)
    .join("")}</body></html>`
}

function makeSession(
  root: string,
  id: string,
  routePath: string,
  html: string,
  sourceFiles: Record<string, string>
): { session: DesignSessionSnapshot; route: DesignGroupRoute } {
  const version = `pkg_${id}`
  const packageRoot = path.join(
    root,
    ".cmb-design",
    `${id}_design-main`,
    "packages",
    version,
    "files"
  )
  const entryPath = routePath
  for (const [relativePath, content] of Object.entries({ [entryPath]: html, ...sourceFiles })) {
    const target = path.join(packageRoot, ...relativePath.split("/"))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
  const artifactPath = path.join(packageRoot, ...entryPath.split("/"))
  const session: DesignSessionSnapshot = {
    id,
    seq: 2,
    meta: {
      id,
      title: path.basename(routePath, path.extname(routePath)),
      kind: "import_html",
      groupId,
      groupPosition: 0,
      pinned: false,
      createdAt: 1,
      updatedAt: 1
    },
    state: {
      ...createDesignState(),
      html,
      artifactPath,
      artifactRevision: 2,
      artifactPackage: {
        version,
        entryPath,
        assetCount: Object.keys(sourceFiles).length,
        sourceKind: "zip"
      }
    },
    workspacePath: root,
    activeRunId: null,
    lastSeenSeq: 2
  }
  const route: DesignGroupRoute = {
    groupId,
    routePath,
    sessionId: id,
    pageRole: routePath === "insight.html" ? "insight" : "screen",
    sourceEntryPath: entryPath,
    revision: 2,
    createdAt: 1,
    updatedAt: 1
  }
  return { session, route }
}

async function makeExports() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "design-group-offline-e2e-"))
  const insight = makeSession(
    root,
    "ds_insight_e2e",
    "insight.html",
    pageHtml('<a id="open-list" href="./list/list.html">Open list</a>', ["./mermaid.min.js"]),
    { "mermaid.min.js": "window.mermaidLoaded = true;" }
  )
  const list = makeSession(
    root,
    "ds_list_e2e",
    "list/list.html",
    pageHtml('<a id="open-detail" href="../detail/detail.html?open=1#sec">Open detail</a>', [
      "../assets/app.js"
    ]),
    { "assets/app.js": "window.appJsLoaded = (window.appJsLoaded || 0) + 1;" }
  )
  const detail = makeSession(
    root,
    "ds_detail_e2e",
    "detail/detail.html",
    pageHtml(
      '<dialog id="review-modal"><p id="sec">Review section</p><button id="close-review" type="button" onclick="this.closest(&quot;dialog&quot;).close()">Close</button></dialog><a id="back-list" href="../list/list.html">Back</a>' +
        '<script>if (new URLSearchParams(location.search).get("open") === "1") document.getElementById("review-modal").showModal();</script>',
      ["../assets/app.js"]
    ),
    { "assets/app.js": "window.appJsLoaded = (window.appJsLoaded || 0) + 1;" }
  )
  const routes = [insight.route, list.route, detail.route]
  const sessions = [insight.session, list.session, detail.session]
  const service = new GroupExportService({
    listRoutes: () => routes,
    listSessions: () => sessions,
    fallbackRoot: root,
    listDeliverables: () => [
      {
        relativePath: "design-insight.md",
        mimeType: "text/markdown",
        contentHash: "design-insight-hash",
        content: "# Design insight\n"
      }
    ]
  })
  const folder = path.join(root, "export-folder")
  const zip = path.join(root, "export.zip")
  const folderResult = await service.export({ groupId, format: "folder", destinationPath: folder })
  assert.equal(folderResult.success, true, folderResult.error)
  const zipResult = await service.export({ groupId, format: "zip", destinationPath: zip })
  assert.equal(zipResult.success, true, zipResult.error)
  assert.equal(
    await fsp.readFile(path.join(folder, "design-insight.md"), "utf8"),
    "# Design insight\n"
  )
  const archive = new AdmZip(zip)
  assert.equal(archive.getEntry("design-insight.md")?.getData().toString(), "# Design insight\n")
  const zipRoot = path.join(root, "unzipped")
  archive.extractAllTo(zipRoot, true)
  return { root, folder, zipRoot }
}

async function waitForPageState(page: Page, expression: string) {
  await page.waitForFunction(expression)
}

async function runExportFlow(page: Page, rootUrl: string) {
  await page.goto(new URL("insight.html", rootUrl).toString(), { waitUntil: "load" })
  await waitForPageState(page, "() => window.mermaidLoaded === true")
  await page.locator("#open-list").click()
  await page.waitForURL("**/list/list.html")
  await waitForPageState(page, "() => window.appJsLoaded >= 1")
  await page.locator("#open-detail").click()
  await page.waitForURL(
    (url) =>
      url.pathname.endsWith("/detail/detail.html") &&
      url.search === "?open=1" &&
      url.hash === "#sec"
  )
  await waitForPageState(page, "() => document.querySelector('#review-modal')?.open === true")
  assert.equal(new URL(page.url()).hash, "#sec")
  await page.locator("#close-review").click()
  await waitForPageState(page, "() => document.querySelector('#review-modal')?.open === false")
  await page.locator("#back-list").click()
  await page.waitForURL("**/list/list.html")
}

async function startStaticServer(root: string) {
  const server = http.createServer(async (request, response) => {
    let pathname: string
    try {
      pathname = decodeURIComponent(new URL(request.url ?? "/", "http://127.0.0.1").pathname)
    } catch {
      response.writeHead(400).end()
      return
    }
    const candidate = path.resolve(root, `.${pathname}`)
    if (candidate !== root && !candidate.startsWith(root + path.sep)) {
      response.writeHead(400).end()
      return
    }
    try {
      const stat = await fsp.stat(candidate)
      if (!stat.isFile()) throw new Error("not a file")
      response.writeHead(200)
      fs.createReadStream(candidate).pipe(response)
    } catch {
      response.writeHead(404).end()
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const address = server.address() as AddressInfo
  return { server, origin: `http://127.0.0.1:${address.port}/` }
}

async function verifyInAppNavigation(page: Page) {
  await page.setContent("<html><body></body></html>")
  await page.evaluate((navigation) => {
    const iframe = document.createElement("iframe")
    iframe.id = "preview"
    iframe.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-downloads")
    iframe.srcdoc = `<!doctype html><html><head><base href="file:///design/index.html"></head><body>
      <a id="tab" href="https://external.invalid/tab">Tab</a>
      <form id="form" action="https://external.invalid/submit"><button>Submit</button></form>
      <a id="hash" href="#anchor">Hash</a><div style="height:1600px"></div><p id="anchor">Anchor</p>
      <p id="panel">Initial</p>
      <script>
        document.addEventListener('click', event => {
          if (event.target.closest('#tab')) { document.getElementById('panel').textContent = 'delegated'; event.preventDefault(); }
        });
        document.getElementById('anchor').scrollIntoView = () => { window.hashScrolled = true; };
      </script>
    </body></html>`
    iframe.addEventListener("load", () => {
      const script = iframe.contentDocument!.createElement("script")
      script.textContent = navigation
      iframe.contentDocument!.head.append(script)
      script.remove()
    })
    document.body.append(iframe)
  }, DESIGN_PREVIEW_NAVIGATION_SCRIPT)
  const frame = page.frameLocator("#preview")
  await frame.locator("#panel").waitFor()
  await frame.locator("#tab").click()
  assert.equal(await frame.locator("#panel").textContent(), "delegated")
  await frame.locator("#form button").click()
  await frame.locator("#hash").click()
  assert.equal(await frame.locator("body").evaluate(() => window.location.hash), "#anchor")
  assert.equal(
    await frame
      .locator("body")
      .evaluate(() => (window as Window & { hashScrolled?: boolean }).hashScrolled),
    true
  )
}

async function verifySimulatedDesignAsset(page: Page) {
  const result = await page.evaluate((navigation) => {
    const messages: unknown[] = []
    const nativeCalls: unknown[] = []
    const handlers = new Map<string, (event: Record<string, unknown>) => void>()
    const locationPrototype = {
      assign(value: unknown) {
        nativeCalls.push(["assign", value])
      },
      replace(value: unknown) {
        nativeCalls.push(["replace", value])
      }
    }
    const location = Object.create(locationPrototype) as Record<string, unknown>
    Object.assign(location, {
      protocol: "design-asset:",
      href: "design-asset://preview/pages/list/list.html",
      origin: "design-asset://preview",
      pathname: "/pages/list/list.html",
      search: "",
      hash: ""
    })
    const history = {
      pushState(...args: unknown[]) {
        nativeCalls.push(["pushState", ...args])
      },
      replaceState(...args: unknown[]) {
        nativeCalls.push(["replaceState", ...args])
      }
    }
    const document = {
      documentElement: { getAttribute: () => "preview-asset" },
      getElementById: () => null,
      getElementsByName: () => []
    }
    const fakeWindow = {
      location,
      parent: { postMessage: (message: unknown) => messages.push(message) },
      addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) =>
        handlers.set(type, listener)
    }
    new Function("window", "document", "history", "URL", navigation)(
      fakeWindow,
      document,
      history,
      URL
    )
    const dispatch = (type: string, href: string) => {
      let prevented = false
      const target = {
        localName: "a",
        parentElement: null,
        hasAttribute: (name: string) => name === "href",
        getAttribute: () => href
      }
      handlers.get(type)?.({
        target,
        defaultPrevented: false,
        preventDefault: () => {
          prevented = true
        }
      })
      return prevented
    }
    const clicked = dispatch("click", "../detail/detail.html?open=1#sec")
    const external = dispatch("click", "https://external.invalid/page")
    const traversal = dispatch("click", "../../../secret.html")
    location.assign("../detail/detail.html?from=assign")
    location.replace("../detail/detail.html?from=replace")
    history.pushState({}, "", "../detail/detail.html?from=push")
    history.replaceState({}, "", "../detail/detail.html?from=replace-state")
    const helper = (fakeWindow as { __designNavigate: (href: string) => boolean }).__designNavigate(
      "../detail/detail.html?from=helper"
    )
    location.assign("https://external.invalid/page")
    const replaceTraversalStart = messages.length
    location.replace("../../../secret.html")
    const replaceTraversalMessages = messages.slice(replaceTraversalStart)
    history.pushState({}, "", "https://external.invalid/history")
    const replaceStateTraversalStart = messages.length
    history.replaceState({}, "", "../../../secret-history.html")
    const replaceStateTraversalMessages = messages.slice(replaceStateTraversalStart)
    const rejectedHelper = (
      fakeWindow as { __designNavigate: (href: string) => boolean }
    ).__designNavigate("https://external.invalid/helper")
    return {
      messages,
      nativeCalls,
      clicked,
      external,
      traversal,
      helper,
      rejectedHelper,
      replaceTraversalMessages,
      replaceStateTraversalMessages
    }
  }, DESIGN_PREVIEW_NAVIGATION_SCRIPT)
  assert.equal(result.clicked, true)
  assert.equal(result.external, true)
  assert.equal(result.traversal, true)
  assert.equal(result.helper, true)
  assert.equal(result.rejectedHelper, false)
  assert.equal(result.nativeCalls.length, 0)
  const rejectedMessages = result.messages.filter((message) => {
    const rawHref = (message as { rawHref?: unknown }).rawHref
    if (typeof rawHref !== "string") return false
    try {
      resolveDesignGroupRoute("pages/list/list.html", rawHref)
      return false
    } catch {
      return true
    }
  })
  assert.ok(
    rejectedMessages.some(
      (message) => (message as { rawHref?: string }).rawHref === "../../../secret.html"
    )
  )
  assert.throws(
    () => resolveDesignGroupRoute("pages/list/list.html", "../../../secret.html"),
    /目标路由不能越界离开当前分组/
  )
  assert.deepEqual(
    result.replaceTraversalMessages.map((message) => (message as { rawHref?: string }).rawHref),
    ["../../../secret.html"]
  )
  assert.throws(
    () => resolveDesignGroupRoute("pages/list/list.html", "../../../secret.html"),
    /目标路由不能越界离开当前分组/
  )
  assert.deepEqual(
    result.replaceStateTraversalMessages.map((message) => (message as { rawHref?: string }).rawHref),
    ["../../../secret-history.html"]
  )
  assert.throws(
    () => resolveDesignGroupRoute("pages/list/list.html", "../../../secret-history.html"),
    /目标路由不能越界离开当前分组/
  )
  const validMessages = result.messages.filter((message) => {
    const rawHref = (message as { rawHref?: unknown }).rawHref
    if (typeof rawHref !== "string") return false
    try {
      resolveDesignGroupRoute("pages/list/list.html", rawHref)
      return true
    } catch {
      return false
    }
  })
  assert.deepEqual(
    validMessages.map((message) => (message as { search: string }).search),
    [
      "?open=1",
      "?from=assign",
      "?from=replace",
      "?from=push",
      "?from=replace-state",
      "?from=helper"
    ]
  )
}

async function main() {
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined
})
const errors: string[] = []
const root = await makeExports()
try {
  const filePage = await browser.newPage()
  filePage.on("pageerror", (error) => errors.push(`file: ${error.message}`))
  await runExportFlow(filePage, pathToFileURL(root.folder).toString() + "/")
  assert.equal(errors.length, 0, errors.join("\n"))
  await verifyInAppNavigation(filePage)
  await verifySimulatedDesignAsset(filePage)
  await filePage.close()

  const httpServer = await startStaticServer(root.zipRoot)
  try {
    const httpPage = await browser.newPage()
    const missing: string[] = []
    httpPage.on("pageerror", (error) => errors.push(`http: ${error.message}`))
    httpPage.on("response", (response) => {
      if (response.status() === 404) missing.push(response.url())
    })
    await runExportFlow(httpPage, httpServer.origin)
    assert.deepEqual(missing, [])
    assert.equal(errors.length, 0, errors.join("\n"))
    await httpPage.close()
  } finally {
    await new Promise<void>((resolve) => httpServer.server.close(() => resolve()))
  }
  console.log(
    "PASS multi-page folder and ZIP exports, file:// navigation, local HTTP navigation, and in-app navigation guards"
  )
} finally {
  await browser.close()
  await fsp.rm(root.root, { recursive: true, force: true })
}
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
