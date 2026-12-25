import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { build } from "esbuild"
import { _electron } from "playwright"
import { createDesignState, type DesignSessionSnapshot } from "../src/shared/managed-design-session"
import {
  REQUIREMENT_DESIGN_HANDOFF_CHANNEL,
  type RequirementDesignHandoffResult
} from "../src/shared/requirement-design-review"

type FeatureInputProbe = RequirementDesignHandoffResult & { featureInput?: string }

const directory = await realpath(await mkdtemp(join(tmpdir(), "cmb-design-requirement-")))
const cache = resolve("node_modules/.cache")
await mkdir(cache, { recursive: true })
const bundle = await mkdtemp(join(cache, "design-to-requirement-"))
const entry = join(bundle, "main.cjs")
const preload = join(directory, "preload.cjs")
const renderer = join(directory, "renderer.js")
const index = join(directory, "index.html")
const profile = join(directory, "profile")
const requirementWorkspace = join(directory, "requirements-work")

try {
  await mkdir(profile)
  await writeFile(
    preload,
    `
    const { contextBridge, ipcRenderer } = require("electron")
    contextBridge.exposeInMainWorld("electron", { ipcRenderer: { invoke: (...args) => ipcRenderer.invoke(...args) } })
  `
  )
  await writeFile(
    index,
    '<meta charset="utf-8"><div id="root"></div><script src="renderer.js"></script>'
  )

  await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "ts",
      contents: `
      import { app, BrowserWindow, ipcMain } from "electron"
      import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
      import { join } from "node:path"
      import { initializeDatabase } from "./src/main/db"
      import { registerRequirementDesignReviewHandlers } from "./src/main/ipc/requirement-design-review"
      import { registerDesignHandlers } from "./src/main/ipc/design"
      import { registerRequirementHandlers } from "./src/main/ipc/requirements"
      import { DesignSessionStore } from "./src/main/services/design/session-store"
      import { writeDesignSourceBundle } from "./src/main/services/design/requirement-baseline"
      import { requirementDesignPageKey } from "./src/main/services/design/requirement-source"
      import { createDesignState } from "./src/shared/managed-design-session"

      app.setPath("userData", ${JSON.stringify(profile)})
      app.setPath("sessionData", ${JSON.stringify(profile)})
      void app.whenReady().then(async () => {
        const root = process.env.DESIGN_REQUIREMENT_FIXTURE
        const design = join(root, "design")
        const requirements = join(root, "requirements-work")
        const project = join(root, "project")
        const archive = join(root, "data", "requirements")
        const sessionId = "ds_handoff"
        const reqId = "req_handoff"
        const selector = { kind: "html", sessionId, variationId: null }
        const pageKey = requirementDesignPageKey(selector)
        const artifact = join(design, ".cmb-design", sessionId + "_design-main", "index.html")
        const liveHtml = "<!doctype html><html><body><main>Live original</main></body></html>"
        for (const path of [join(design, ".cmb-design", sessionId + "_design-main"), join(requirements, "prd"), project, archive]) {
          await mkdir(path, { recursive: true })
        }
        await writeFile(join(requirements, "prd", "requirements.md"), "# Accepted PRD")
        await writeFile(artifact, liveHtml)
        const database = await initializeDatabase()
        const sessions = new DesignSessionStore(database)
        sessions.save({
          id: sessionId, seq: 1, activeRunId: null, lastSeenSeq: 1, workspacePath: design,
          meta: { id: sessionId, kind: "prompt", title: "Source design", createdAt: 1, updatedAt: 1 },
          state: { ...createDesignState(), html: liveHtml, artifactPath: artifact, artifactRevision: 1 }
        }, [], undefined, undefined, undefined, undefined, undefined, { kind: "prompt", generationScope: "full" })
        const bundle = await writeDesignSourceBundle(join(archive, "design-review", reqId, "gen_accepted"), pageKey,
          "index.html", (async function* () { yield { path: "index.html", data: "<main>Accepted snapshot</main>" } })())
        await writeFile(join(archive, "index.json"), JSON.stringify({ list: [{
          reqId, requirementPath: requirements,
          source: { design: { pages: [{ pageKey, title: "Source design", selector, sessionId,
            htmlFile: artifact, origin: "prompt", generationScope: "full",
            reviewSnapshot: { generationId: "gen_accepted", sha256: bundle.sha256 } }] } },
          prdManifest: { prd: { file: "requirements.md" }, functions: [{ fr: "FR1", htmlId: sessionId, prototypeDesignPageKey: pageKey }] }
        }] }))
        const window = new BrowserWindow({ show: false, webPreferences: { preload: process.env.FIXTURE_PRELOAD, sandbox: true, contextIsolation: true } })
        const designHandlers = registerDesignHandlers((candidate) => candidate === window, () => window)
        registerRequirementHandlers(ipcMain, () => window, {
          read: designHandlers.readRequirementDesignPage, inspect: designHandlers.inspectRequirementDesignPage
        }, designHandlers.guardRequirementWorkspaceDeletion)
        registerRequirementDesignReviewHandlers(ipcMain, () => window)
        ipcMain.handle("fixture:write-design-artifact", async (_event, id) => {
          const root = sessions.get(id).workspacePath
          const directory = join(root, ".cmb-design", id + "_design-main")
          await mkdir(directory, { recursive: true })
          const file = join(directory, "index.html")
          await writeFile(file, id)
          return file
        })
        ipcMain.handle("fixture:read-feature-input", async (_event, path) => {
          // Feature sessions receive absolute paths even when their cwd is a third workspace.
          const featureInput = await readFile(path, "utf8")
          await writeFile(join(project, "feature-input.txt"), featureInput)
          return featureInput
        })
        ipcMain.handle("fixture:remove-live", () => rm(artifact))
        ipcMain.handle("fixture:remove-snapshot", () => rm(bundle.directory, { recursive: true }))
        await window.loadFile(process.env.FIXTURE_HTML)
      }).catch(error => { console.error(error); app.exit(1) })
    `
    },
    bundle: true,
    outfile: entry,
    define: { "import.meta.url": "__filename", "import.meta.env": "{}" },
    platform: "node",
    format: "cjs",
    packages: "external"
  })
  await build({
    entryPoints: ["src/main/services/design/requirement-worker.ts"],
    bundle: true,
    outfile: join(bundle, "requirement-design-worker.js"),
    platform: "node",
    format: "cjs",
    packages: "external"
  })
  await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "tsx",
      contents: `
      import { createRoot } from "react-dom/client"
      import { ProductModeView } from "./src/renderer/src/components/requirement/ProductModeView"
      import { DesignModeEntryView } from "./src/renderer/src/components/design/DesignModeEntryView"
      import { useAppStore } from "./src/renderer/src/lib/store"
      const Workspace = () => useAppStore(state => state.mainView) === "product"
        ? <ProductModeView sidebarWidth={260} sidebarCollapsed={false} onSidebarResize={() => {}} />
        : <DesignModeEntryView sidebarWidth={260} sidebarCollapsed={false} onSidebarResize={() => {}} />
      createRoot(document.getElementById("root")).render(
        <Workspace />
      )
    `
    },
    bundle: true,
    outfile: renderer,
    platform: "browser",
    jsx: "automatic",
    alias: { "@": resolve("src/renderer/src") },
    define: {
      "import.meta.env": "{}",
      "import.meta.hot": "undefined",
      "process.env.NODE_ENV": '"test"'
    },
    plugins: [
      {
        name: "product-mode-fixture",
        setup(builder) {
          builder.onLoad({ filter: /\/lib\/store\.ts$/ }, () => ({
            contents: `
          import { useEffect, useState } from "react"
          const listeners = new Set()
          const appState = {
            accountRevision: 0,
            mainView: "design",
            sidebarCollapsed: false,
            setMainView(view) { appState.mainView = view; listeners.forEach(listener => listener()) },
            setSidebarCollapsed(collapsed) { appState.sidebarCollapsed = collapsed; listeners.forEach(listener => listener()) }
          }
          export const useAppStore = Object.assign((selector) => {
            const [, rerender] = useState(0)
            useEffect(() => { const listener = () => rerender(value => value + 1); listeners.add(listener); return () => listeners.delete(listener) }, [])
            return selector(appState)
          }, { getState: () => appState, subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) } })
        `
          }))
          builder.onLoad({ filter: /\/ProductModeNavigation\.tsx$/ }, () => ({
            contents: `
          export const ProductModeNavigation = () => null
        `
          }))
          builder.onLoad({ filter: /\/RequirementEntryView\.tsx$/ }, () => ({
            loader: "tsx",
            contents: `
          import { useEffect, useState } from "react"
          import { setRequirementNavigation, useRequirementProductStore } from "@/lib/requirement-product-store"
          export function RequirementEntryView() {
            const [id, setId] = useState("")
            useEffect(() => {
              window.listReloads = (window.listReloads || 0) + 1
              const intent = useRequirementProductStore.getState().navigation
              setId(intent.requirementId)
              setRequirementNavigation(null)
            }, [])
            return <div data-testid="requirements">{id}</div>
          }
        `
          }))
          builder.onLoad({ filter: /\/DesignModeEntryView\.tsx$/ }, () => ({
            loader: "tsx",
            contents: `
          import { useState } from "react"
          import { DesignToRequirementDialog } from "./src/renderer/src/components/design/DesignToRequirementDialog"
          export function DesignModeEntryView() {
            const [open, setOpen] = useState(false)
            const selector = { kind: "html", sessionId: "ds_handoff", variationId: null }
            return <div data-testid="design">
              <button onClick={() => setOpen(true)}>打开生成需求</button>
              {open && <DesignToRequirementDialog selection={{
                title: "Source design", sessionId: selector.sessionId, selector, allCanvasPages: false,
                flush: async () => { throw new Error("测试保存失败") }
              }} sessions={[]} onClose={() => setOpen(false)} />}
            </div>
          }
        `,
            resolveDir: process.cwd()
          }))
          builder.onLoad({ filter: /\/requirement-creation\.ts$/ }, () => ({
            contents: `
          export const createRequirementWithSkills = async () => { throw new Error("意外提交") }
        `
          }))
        }
      }
    ],
    banner: {
      js: `
      localStorage.setItem("requirement:last-selected-system-id", "legacy-test-system");
      localStorage.setItem("requirement:user-settings", JSON.stringify({
        version: 1, selectedSystemId: null, lastSelectedSkillNames: [], customSystems: [],
        quickStart: { persona: "design", skipPersonaSelection: false }
      }));
      window.api = { requirements: {
        getWorkDir: async () => ${JSON.stringify(requirementWorkspace)},
        list: async () => [{
          reqId: "req_handoff", title: "Existing requirement",
          source: {}, prdManifest: { prd: { htmlId: "ds_handoff" }, functions: [] }
        }]
      }, design: {
        readRequirementDesignPage: async () => ({ success: true, pages: [{
          pageKey: "page_a", title: "Source design",
          selector: { kind: "html", sessionId: "ds_handoff", variationId: null },
          generationScope: "full", snapshotToken: "token", state: "ready"
        }] })
      } };
    `
    }
  })

  const env = {
    ...process.env,
    CMB_COWORK_AGENT_HOME: join(directory, "data"),
    DESIGN_REQUIREMENT_FIXTURE: directory,
    FIXTURE_PRELOAD: preload,
    FIXTURE_HTML: index
  }
  delete env.ELECTRON_RUN_AS_NODE
  const application = await _electron.launch({ args: [entry], env, timeout: 30_000 })
  try {
    const page = await application.firstWindow()
    await page.getByRole("button", { name: "打开生成需求" }).click()
    const dialog = page.getByRole("dialog", { name: "从设计生成需求", exact: true })
    const createAnother = dialog.getByRole("button", { name: "新建另一份", exact: true })
    await createAnother.waitFor()
    assert.equal(
      await dialog.getByRole("textbox", { name: "需求名称" }).inputValue(),
      "Source design"
    )
    await dialog.getByText(requirementWorkspace, { exact: true }).waitFor()
    assert.equal(await dialog.getByRole("checkbox", { name: /Source design/ }).isChecked(), true)
    await dialog.getByText("尚未选择系统", { exact: true }).waitFor()
    assert.equal(await createAnother.isDisabled(), true, "creation requires a system")

    await dialog.getByRole("button", { name: "选择系统", exact: true }).click()
    const systemDialog = page.getByRole("dialog", { name: "选择机构", exact: true })
    await systemDialog.getByRole("tab", { name: /手动输入/ }).click()
    await systemDialog.getByLabel("系统名称", { exact: true }).fill("设计交接测试系统")
    await systemDialog.getByRole("button", { name: "确认系统", exact: true }).click()
    await dialog.getByText("设计交接测试系统", { exact: true }).waitFor()
    assert.equal(
      await createAnother.isEnabled(),
      true,
      "creation is ready after selecting a system"
    )
    await createAnother.click()
    const saveError = dialog.getByRole("alert")
    await saveError.waitFor()
    assert.equal(await saveError.textContent(), "测试保存失败")
    assert.equal(await page.getByTestId("requirements").count(), 0)
    await page.getByRole("button", { name: "查看需求" }).click()
    await page.getByText("req_handoff", { exact: true }).waitFor()
    assert.equal(await page.getByTestId("requirements").textContent(), "req_handoff")
    assert.equal(await page.getByTestId("design").count(), 0)
    assert.equal(
      await page.evaluate(() => (window as unknown as { listReloads: number }).listReloads),
      1
    )

    const readPrototype = (): Promise<FeatureInputProbe> =>
      page.evaluate(async (channel) => {
        const api = window.electron.ipcRenderer
        const result = (await api.invoke(channel, "req_handoff")) as RequirementDesignHandoffResult
        if (!result.success) return result
        const prototype = result.prototypes[0]
        if (!prototype || prototype.revision === "missing") return result
        return {
          ...result,
          featureInput: (await api.invoke("fixture:read-feature-input", prototype.path)) as string
        }
      }, REQUIREMENT_DESIGN_HANDOFF_CHANNEL)
    const live = await readPrototype()
    assert(live.success, live.success ? undefined : live.error)
    assert.equal(live.prototypes[0].revision, "live")
    assert.match(live.featureInput ?? "", /Live original/)
    const shared = await page.evaluate(async ({ workspacePath, state }) => {
      const invoke = window.electron.ipcRenderer.invoke
      const root = await invoke("design:session-open", "ds_handoff", { preserveWorkspace: true }) as DesignSessionSnapshot
      const first = await invoke("design:session-create", {
        id: "ds_forward_first", meta: { id: "ds_forward_first", title: "First", kind: "prompt", createdAt: 1, updatedAt: 1 },
        state,
        requirementWorkspace: { source: "local", requirementId: "req_handoff", workspacePath }
      }) as DesignSessionSnapshot
      const sibling = await invoke("design:session-create", {
        id: "ds_forward_sibling", meta: { id: "ds_forward_sibling", title: "Sibling", kind: "prompt", createdAt: 1, updatedAt: 1 },
        state,
        requirementWorkspace: { source: "local", requirementId: "req_handoff", workspacePath }
      }) as DesignSessionSnapshot
      const file = await invoke("fixture:write-design-artifact", first.id) as string
      const siblingFile = await invoke("fixture:write-design-artifact", sibling.id) as string
      const protectedDeletion = await invoke("requirements:delete", "req_handoff") as { success: boolean; error: string }
      await invoke("design:session-delete", first.id)
      return { root, first, sibling, file, siblingFile, protectedDeletion }
    }, { workspacePath: requirementWorkspace, state: createDesignState() })
    assert.equal(shared.root.workspacePath, join(directory, "design"))
    assert.equal(shared.first.workspacePath, requirementWorkspace)
    assert.equal(shared.sibling.workspacePath, requirementWorkspace)
    assert.equal(shared.first.workspacePolicyVersion, 1)
    assert.match(shared.protectedDeletion.error, /仍被设计使用/)
    await assert.rejects(readFile(shared.file))
    assert.equal(await readFile(shared.siblingFile, "utf8"), "ds_forward_sibling")
    const roundTrip = await page.evaluate(async ({ workDir, state }) => {
      const invoke = window.electron.ipcRenderer.invoke
      const inspected = await invoke("design:read-requirement-design-page", {
        mode: "inspect", sessionId: "ds_handoff"
      }) as import("../src/shared/requirement-design-source").DesignRequirementSourceInspectResult
      if (!inspected.success) throw new Error(inspected.error)
      const { selector, snapshotToken } = inspected.pages[0]
      const created = await invoke("requirements:create", {
        systemId: "test", title: "设计生成需求", workDir,
        source: { type: "text", fileName: "", design: {
          commandId: "test-round-trip", duplicatePolicy: "create-another", pages: [{ selector, snapshotToken }]
        } }
      }) as Awaited<ReturnType<typeof window.api.requirements.create>>
      if (!created.success || !created.requirement) throw new Error(created.error)
      const { reqId, requirementPath } = created.requirement
      const id = "ds_round_trip"
      const empty = await invoke("design:session-create", {
        id, meta: { id, kind: "prompt", title: "Empty", createdAt: 1, updatedAt: 1 }, state
      }) as DesignSessionSnapshot
      await invoke("design:session-open", id, { preserveWorkspace: true })
      const bound = await invoke("design:session-requirement-workspace", {
        id, expectedWorkspaceRevision: empty.workspaceRevision,
        requirementWorkspace: { source: "local", requirementId: reqId, workspacePath: requirementPath }
      }) as import("../src/shared/managed-design-session").DesignRequirementWorkspaceResult
      return { requirementPath, bound, workDir: await invoke("requirements:get-work-dir") }
    }, { workDir: shared.root.workspacePath!, state: createDesignState() })
    assert.equal(roundTrip.workDir, shared.root.workspacePath)
    assert.equal(resolve(roundTrip.requirementPath, "../.."), shared.root.workspacePath)
    assert.equal(roundTrip.bound.status, "ready")
    assert.equal(roundTrip.bound.snapshot.workspacePath, roundTrip.requirementPath)
    assert.match(await readFile(join(roundTrip.requirementPath, "source/design/context.md"), "utf8"), /runs\//)
    await page.evaluate(() => window.electron.ipcRenderer.invoke("fixture:remove-live"))
    const archived = await readPrototype()
    assert(archived.success, archived.success ? undefined : archived.error)
    assert.equal(archived.prototypes[0].revision, "snapshot")
    assert.match(archived.featureInput ?? "", /Accepted snapshot/)
    await page.evaluate(() => window.electron.ipcRenderer.invoke("fixture:remove-snapshot"))
    const missing = await readPrototype()
    assert(missing.success, missing.success ? undefined : missing.error)
    assert.equal(missing.prototypes[0].revision, "missing")
    assert.equal(
      await readFile(join(directory, "requirements-work", "prd", "requirements.md"), "utf8"),
      "# Accepted PRD"
    )
    console.log(
      "design-to-requirement-electron: passed system selection, flush failure, conditional mounting, list reload and three-directory handoff"
    )
  } finally {
    await application.close()
  }
} finally {
  await rm(bundle, { recursive: true, force: true })
  await rm(directory, { recursive: true, force: true })
}
