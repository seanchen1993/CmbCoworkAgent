import { EventEmitter } from "node:events"
import { DatabaseSync } from "node:sqlite"
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  realpathSync,
  mkdirSync,
  existsSync,
  readFileSync,
  readdirSync,
  truncateSync,
  symlinkSync
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { withFileOperation, withWorkspaceExecution } from "../agent/file-operation-lock"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BotBrowserService, type BotBrowserFileLock } from "./browser"
import type { AsyncKeyedLock } from "../ipc/async-keyed-lock"
import { OwnedPageAutomation } from "../browser/automation/owned-page"
import type { BotBrowserEngine, BotBrowserToolbarAction } from "./browser-engine"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { BotStore } from "./store"
import { LocalBotHost, type BotRunPort } from "./host"
import { botImBrowserScope } from "../../shared/bots/im-channel"
import { botGroupBrowserScope } from "../../shared/bots/contracts"
import { botProjectBrowserScope, botWorkBrowserScope } from "../../shared/bots/work"

const launch = vi.fn()
class TestPage extends EventEmitter {
  closed = false
  address = "about:blank"
  goto = vi.fn(async (url: string) => {
    this.address = url
  })
  goBack = vi.fn<(options: unknown) => Promise<null>>(async () => null)
  goForward = vi.fn<(options: unknown) => Promise<null>>(async () => null)
  reload = vi.fn<(options: unknown) => Promise<null>>(async () => null)
  fill = vi.fn(async () => {})
  click = vi.fn(async () => {})
  press = vi.fn(async () => {})
  setInputFiles = vi.fn<(file: string) => Promise<void>>(async () => {})
  getByLabel = vi.fn(() => ({ count: async () => 1, setInputFiles: this.setInputFiles }))
  snapshot = vi.fn(async () => '- textbox "Name"')
  ariaSnapshot = async () => await this.snapshot()
  fileInputs = vi.fn(
    async (): Promise<{
      controls: { label: string | null; multiple: boolean; accept: string; disabled: boolean }[]
      truncated: boolean
    }> => ({ controls: [], truncated: false })
  )
  mouse = { wheel: vi.fn(async () => {}) }
  bringToFront = vi.fn(async () => {})
  getByRole() {
    return { count: async () => 1, fill: this.fill, click: this.click, press: this.press }
  }
  locator(selector: string) {
    return {
      ariaSnapshot: this.snapshot,
      evaluateAll: selector === 'input[type="file"]' ? this.fileInputs : undefined
    }
  }
  url() {
    return this.address
  }
  title = async () => "Test page"
  screenshot = async () => Buffer.from("fixture")
  opener = async (): Promise<TestPage | null> => null
  editingSurfaces = vi.fn(async () => 0)
  frames() { return [{ locator: () => ({ evaluateAll: async () => (await this.editingSurfaces()) === 0 }) }] }
  isClosed() {
    return this.closed
  }
  async close() {
    if (!this.closed) {
      this.closed = true
      this.emit("close")
    }
  }
}
class TestContext extends EventEmitter {
  entries: TestPage[] = []
  pages() {
    return this.entries
  }
  async newPage() {
    const page = new TestPage()
    this.entries.push(page)
    this.emit("page", page)
    return page
  }
  setDefaultTimeout = vi.fn()
  setDefaultNavigationTimeout = vi.fn()
  async close() {
    await Promise.all(this.entries.map((page) => page.close()))
    this.emit("close")
  }
}
let context: TestContext, service: BotBrowserService, directory: string
let toolbar:
  | ((page: TestPage, generation: number, action: BotBrowserToolbarAction) => Promise<void>)
  | undefined
let hidden: ((page: TestPage, generation: number) => void) | undefined
const signal = () => new AbortController().signal
function expectUploadSnapshot(page: TestPage, file: string) {
  expect(page.setInputFiles).toHaveBeenCalledOnce()
  const [snapshot] = page.setInputFiles.mock.calls[0]
  expect(snapshot).not.toBe(realpathSync(file))
  expect(basename(snapshot)).toBe(basename(file))
  expect(readFileSync(snapshot)).toEqual(readFileSync(file))
  return snapshot
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "bot-browser-test-"))
  context = new TestContext()
  hidden = undefined
  toolbar = undefined
  launch.mockReset().mockImplementation(
    async () =>
      ({
        context,
        createPage: () => context.newPage(),
        readWpsDocument: vi.fn(async () => ({ text: "synthetic WPS text", totalChars: 18, textOffset: 0 })),
        getTitle: async () => "Test page",
        getPageState: async () => ({ title: "Test page", canGoBack: false, canGoForward: false }),
        capturePage: vi.fn<(page: TestPage) => Promise<Buffer>>(async () => Buffer.from("fixture")),
        show: (page: TestPage) => page.bringToFront(),
        onWindowHidden: (listener: (page: TestPage, generation: number) => void) => {
          hidden = listener
          return () => {
            if (hidden === listener) hidden = undefined
          }
        },
        onToolbarAction: (listener: typeof toolbar) => {
          toolbar = listener
          return () => {
            toolbar = undefined
          }
        },
        hide: async () => {},
        close: () => context.close()
      }) as unknown as BotBrowserEngine
  )
  service = new BotBrowserService(launch)
})
afterEach(async () => {
  await service.close()
  rmSync(directory, { recursive: true, force: true })
})

describe("Bot browser ownership and control", () => {
  it("only clears click protection after a successful main-frame GET, never after typing or POST", async () => {
    service = new BotBrowserService(launch, () => directory, undefined, 30_000, 100)
    const scope = botWorkBrowserScope("reports", "bot")
    for (const kind of ["GET", "POST", "same", "draft", "iframe", "error"]) {
      const { pageId } = JSON.parse(await service.act(scope,
        { action: "navigate", url: "https://example.test/start", newTab: true }, signal()))
      const frame = {}
      const page = Object.assign(context.entries.at(-1)!, { mainFrame: () => frame })
      if (kind === "draft") await service.act(scope,
        { action: "fill", pageId, role: "textbox", name: "Name", text: "draft" }, signal())
      await service.act(scope, { action: "click", pageId, role: "link", name: "Report" }, signal())
      if (kind === "same") continue
      if (kind === "POST") page.emit("request", { method: () => "POST", isNavigationRequest: () => true })
      page.address = "https://example.test/report"
      page.emit("response", {
        request: () => ({ isNavigationRequest: () => true, method: () => "GET" }),
        frame: () => kind === "iframe" ? {} : frame, status: () => kind === "error" ? 404 : 200,
        url: page.url.bind(page)
      })
      page.emit("framenavigated", frame)
    }
    vi.useFakeTimers()
    try {
      service.scheduleDeliveredPages(scope, "done", () => true)
      await vi.advanceTimersByTimeAsync(100)
      expect(context.entries.map(page => page.closed)).toEqual([true, false, false, false, false, false])
    } finally { vi.useRealTimers() }
  })

  it("does not pin or recreate a delivered page for a thumbnail or metadata check", async () => {
    service = new BotBrowserService(launch, () => directory, undefined, 30_000, 100)
    const scope = botWorkBrowserScope("sidebar", "bot")
    const { pageId } = JSON.parse(await service.act(scope,
      { action: "navigate", url: "https://example.test/report" }, signal()))
    const engine = await launch.mock.results.at(-1)!.value
    vi.useFakeTimers()
    try {
      service.scheduleDeliveredPages(scope, "done", () => true)
      await vi.advanceTimersByTimeAsync(75)
      const frame = await service.preview(scope, pageId, "thumbnail")
      expect(frame.delivered).toBe(true)
      expect(engine.capturePage).toHaveBeenCalledExactlyOnceWith(context.entries[0], "thumbnail")
      expect(await service.preview(scope, pageId, "status"))
        .toMatchObject({ delivered: true, frameRevision: frame.frameRevision, image: null })
      await vi.advanceTimersByTimeAsync(25)
      expect(context.entries[0].closed).toBe(true)
      for (const mode of ["thumbnail", "status"] as const) {
        expect(await service.preview(scope, pageId, mode))
          .toMatchObject({ pageId: null, image: null, pages: [{ id: pageId }] })
      }
      expect(context.entries).toHaveLength(1)
      expect(engine.capturePage).toHaveBeenCalledOnce()
    } finally { vi.useRealTimers() }
  })

  it("observes an empty work without allocating a tab and keeps a manually opened blank in its own work", async () => {
    const first = botWorkBrowserScope("first", "bot")
    const second = botWorkBrowserScope("second", "bot")
    const observe = async (scope: string) => JSON.parse(await service.act(scope, { action: "observe" }, signal()))
    const url = "https://example.test/report"
    const navigate = async (scope: string) => JSON.parse(await service.act(scope, { action: "navigate", newTab: true, url }, signal()))

    expect(await observe(first)).toMatchObject({ pageId: null, pages: [] })
    expect(JSON.parse(await service.act(first, { action: "read_page" }, signal())))
      .toMatchObject({ pageId: null, pages: [] })
    expect(launch).not.toHaveBeenCalled()
    const kept = await navigate(first)
    const closed = await navigate(first)
    await service.takeOver(first, closed.pageId)
    const { generation } = await service.preview(first)
    await service.operateAsHuman(first, { action: "close", pageId: closed.pageId }, generation)
    const blank = await service.operateAsHuman(first, { action: "new" }, generation)
    await service.giveBack(first)

    expect(await observe(second)).toMatchObject({ pageId: null, pages: [] })
    const opened: string[] = []
    for (let i = 0; i < 3; i++) opened.push((await navigate(second)).pageId)
    expect(new Set(opened).size).toBe(3)
    const { pages } = await observe(second)
    expect(pages).toMatchObject(opened.map(id => ({ id, url })))
    expect((await service.preview(first)).pages).toMatchObject([{ id: kept.pageId, url }, { id: blank, url: "about:blank" }])
  })

  it("reclaims only read-only delivered work pages and releases a download page after its write settles", async () => {
    service = new BotBrowserService(launch, () => directory, undefined, 30_000, 100)
    const scope = botWorkBrowserScope("report", "bot")
    const open = async (owner = scope) => JSON.parse(await service.act(owner,
      { action: "navigate", url: "https://example.test/report", newTab: true }, signal())).pageId
    await open()
    await open()
    const edited = await open()
    await service.act(scope, { action: "fill", role: "textbox", name: "Name", text: "draft", pageId: edited }, signal())
    await open()
    await open("work-other--bot")
    const [clean, form, draft, downloading, other] = context.entries
    form.editingSurfaces.mockResolvedValue(1)
    const started = deferred(), finish = deferred(), deleted = deferred()
    downloading.emit("download", { suggestedFilename: () => "report.txt",
      saveAs: async (file: string) => { started.resolve(); await finish.promise; writeFileSync(file, "done") },
      delete: async () => deleted.resolve(), cancel: async () => finish.resolve() })
    await started.promise
    const eligible = vi.fn(() => true)
    let arrived!: () => void
    const unsubscribe = vi.fn()
    vi.useFakeTimers()
    try {
      service.scheduleDeliveredPages(scope, "final", eligible, start => { arrived = start; return unsubscribe })
      await vi.advanceTimersByTimeAsync(500)
      expect(eligible).not.toHaveBeenCalled()
      arrived()
      await vi.advanceTimersByTimeAsync(50)
      service.scheduleDeliveredPages(scope, "final", eligible)
      expect(clean.closed).toBe(false)
      await vi.advanceTimersByTimeAsync(50)
      expect(clean.closed).toBe(true)
      expect([form, draft, downloading, other].every(page => !page.closed)).toBe(true)
      finish.resolve()
      await deleted.promise
      await vi.advanceTimersByTimeAsync(5)
      expect(downloading.closed).toBe(true)
      expect([form, draft, other].every(page => !page.closed)).toBe(true)
      expect(unsubscribe).toHaveBeenCalledOnce()
    } finally { finish.resolve(); vi.useRealTimers() }
  })

  it("invalidates a scheduled close on takeover, continued work, and a changed publication during inspection", async () => {
    service = new BotBrowserService(launch, undefined, undefined, 30_000, 40)
    const scope = botWorkBrowserScope("read", "bot")
    const { pageId } = JSON.parse(await service.act(scope, { action: "navigate", url: "https://example.test/report" }, signal()))
    const first = context.entries[0]
    vi.useFakeTimers()
    try {
      const current = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
      service.scheduleDeliveredPages(scope, "a", current)
      await vi.advanceTimersByTimeAsync(40)
      expect(first.closed).toBe(false)
      service.scheduleDeliveredPages(scope, "b", () => true)
      await service.act(scope, { action: "observe", pageId }, signal())
      await vi.advanceTimersByTimeAsync(40)
      expect(first.closed).toBe(false)
      const started = deferred(), release = deferred()
      first.editingSurfaces.mockImplementation(async () => { started.resolve(); await release.promise; return 0 })
      service.scheduleDeliveredPages(scope, "c", () => true)
      await vi.advanceTimersByTimeAsync(40)
      await started.promise
      const handover = service.takeOver(scope, pageId)
      release.resolve()
      await handover
      await service.giveBack(scope)
      service.scheduleDeliveredPages(scope, "d", () => true)
      await vi.advanceTimersByTimeAsync(500)
      expect(first.closed).toBe(false)
    } finally { vi.useRealTimers() }
  })

  it("keeps a visibly previewed page while releasing its sibling, then closes it after the viewer leaves", async () => {
    service = new BotBrowserService(launch, undefined, undefined, 30_000, 100)
    const scope = botWorkBrowserScope("view", "bot")
    const { pageId } = JSON.parse(await service.act(scope, { action: "navigate", url: "https://example.test/report" }, signal()))
    await service.act(scope, { action: "navigate", newTab: true, url: "https://example.test/second" }, signal())
    vi.useFakeTimers()
    try {
      service.scheduleDeliveredPages(scope, "done", () => true)
      await vi.advanceTimersByTimeAsync(80)
      await service.preview(scope, pageId)
      await vi.advanceTimersByTimeAsync(20)
      expect(context.entries.map(page => page.closed)).toEqual([false, true])
      await vi.advanceTimersByTimeAsync(80)
      expect(service.hasOpenPages(scope)).toBe(false)
    } finally { vi.useRealTimers() }
  })
  it("keeps delivered tabs across restart in their task, wakes only the selected tab, and retires its renderer again", async () => {
    const path = join(directory, "control.sqlite")
    let db = new NativeSqliteAdapter(new DatabaseSync(path))
    let store = new BotStore(db)
    const openService = () => new BotBrowserService(launch, undefined, undefined, undefined, undefined, {
      get: scope => store.getWorkBrowserTabs(scope), set: (scope, tabs) => store.setWorkBrowserTabs(scope, tabs)
    })
    service = openService()
    const bot = store.create({ name: "Reports", instructions: "", color: "#123456", modelRef: null })
    const create = (title: string) => botWorkBrowserScope(
      store.createWork({ botId: bot.id, operationId: title, title, goal: title }).work.id, bot.id)
    const scope = create("reports"), other = create("other")
    const urls = ["https://example.test/week", "https://example.test/month"]
    const ids: string[] = []
    for (const url of urls) ids.push(JSON.parse(await service.act(scope, { action: "navigate", url, newTab: true }, signal())).pageId)
    vi.useFakeTimers()
    try {
      service.scheduleDeliveredPages(scope, "done", () => true)
      await vi.advanceTimersByTimeAsync(299_999)
      expect(context.entries.every(page => !page.closed)).toBe(true)
      expect(store.getWorkBrowserTabs(scope)?.map(tab => tab.id)).toEqual(ids)
      await service.close() // The user quit within the reading period.
      db.close()
      db = new NativeSqliteAdapter(new DatabaseSync(path))
      store = new BotStore(db)
      context = new TestContext()
      service = openService()
      const tabs = await service.preview(scope)
      expect(tabs).toMatchObject({ pageId: null, image: null, pages: urls.map((url, i) => ({ id: ids[i], url, title: "Test page" })) })
      expect((await service.preview(scope, ids[1])).pageId).toBeNull()
      expect((await service.preview(other)).pages).toEqual([])
      await expect(service.preview(other, ids[1], true)).rejects.toThrow("不属于")
      await expect(service.act(other, {action: "observe", pageId: ids[1]}, signal())).rejects.toThrow("不属于")
      expect(launch).toHaveBeenCalledTimes(1)
      const navigating = deferred(), finishNavigation = deferred()
      context.once("page", (page: TestPage) => {
        page.goto.mockImplementationOnce(async url => {
          navigating.resolve()
          await finishNavigation.promise
          page.address = url
        })
      })
      const first = service.preview(scope, ids[1], true)
      const sameTick = service.preview(scope, ids[1], true)
      await navigating.promise
      const whileLoading = service.preview(scope, ids[1], true)
      await vi.advanceTimersByTimeAsync(0)
      finishNavigation.resolve()
      const [a, b, c] = await Promise.all([first, sameTick, whileLoading])
      expect([a.pageId, b.pageId, c.pageId]).toEqual([ids[1], ids[1], ids[1]])
      expect(a.image).toBeTruthy()
      expect(a.pages.map(tab => tab.id)).toEqual(ids)
      expect(context.entries).toHaveLength(1)
      expect(context.entries[0].goto).toHaveBeenCalledExactlyOnceWith(urls[1], {waitUntil: "domcontentloaded"})
      await vi.advanceTimersByTimeAsync(299_999)
      expect(service.hasOpenPages(scope)).toBe(true)
      const engine = await launch.mock.results.at(-1)!.value
      engine.capturePage.mockClear()
      const listing = await service.preview(scope, undefined, "list")
      expect(listing).toMatchObject({ pageId: null, image: null, pages: urls.map(url => ({ url })) })
      expect(engine.capturePage).not.toHaveBeenCalled()
      expect(context.entries).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(service.hasOpenPages(scope)).toBe(false) // Reading the list does not renew the page's lease.
      await vi.advanceTimersByTimeAsync(30_000)
      expect((await service.preview(scope)).pages.map(tab => tab.id)).toEqual(ids)
      // Closing a dormant tab never fetches it. Deleting a cold task also removes its saved links.
      await service.act(scope, {action: "close", pageId: ids[0]}, signal())
      expect((await service.preview(scope)).pages.map(tab => tab.id)).toEqual([ids[1]])
      await service.removeBot(scope)
      expect(store.getWorkBrowserTabs(scope)).toBeUndefined()
      expect(launch).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
      await service.close()
      db.close()
    }
  })

  it.each([false, true])("opens new work alongside six saved reports (newTab=%s) and charges only live pages", async newTab => {
    const scope = botWorkBrowserScope("reports", "bot")
    const reports = Array.from({ length: 6 }, (_, i) => ({
      id: `report-${i}`, url: `https://example.test/report/${i}`, title: `Report ${i}`, order: i + 1
    }))
    const storage = new Map([[scope, reports]])
    service = new BotBrowserService(launch, undefined, undefined, undefined, undefined, storage)
    const navigate = async (url: string, extraTab: boolean) =>
      JSON.parse(await service.act(scope, { action: "navigate", url, newTab: extraTab }, signal())).pageId as string

    const first = await navigate("https://example.test/next", newTab)
    expect(reports.map(tab => tab.id)).not.toContain(first)
    expect(context.entries).toHaveLength(1)
    expect(context.entries[0].goto).toHaveBeenCalledTimes(1)
    expect((await service.preview(scope)).pages.map(tab => tab.id)).toEqual([...reports.map(tab => tab.id), first])

    for (let i = 1; i < 5; i++) await navigate(`https://example.test/new/${i}`, true)
    const [left, right] = await Promise.allSettled(reports.slice(0, 2).map(tab => service.preview(scope, tab.id, true)))
    expect(left).toMatchObject({ status: "fulfilled", value: { pageId: reports[0].id } })
    expect(right).toMatchObject({ status: "rejected", reason: { code: "CONFLICT" } })
    await expect(navigate("https://example.test/overflow", true)).rejects.toThrow("上限")
    await expect(service.act(scope, { action: "observe", pageId: reports[1].id }, signal())).rejects.toThrow("上限")
    expect(storage.get(scope)).toEqual(reports)
    expect(context.entries).toHaveLength(6)
    expect(context.entries[5].goto).toHaveBeenCalledExactlyOnceWith(reports[0].url, { waitUntil: "domcontentloaded" })
    await expect(service.preview(scope, reports[0].id, true)).resolves.toMatchObject({ pageId: reports[0].id })

    await service.act(scope, { action: "close", pageId: first }, signal())
    await expect(service.preview(scope, reports[1].id, true)).resolves.toMatchObject({ pageId: reports[1].id })
    expect(context.entries.filter(page => !page.closed)).toHaveLength(6)
    expect(storage.get(scope)).toEqual(reports)
  })

  it("preserves a tab after loading fails and waits for another explicit selection to retry", async () => {
    const scope = botWorkBrowserScope("retry", "bot"), url = "https://example.test/result"
    const id = "original"
    const tabs = new Map([[scope, [{id, title: "Report", url, order: 1}]]])
    service = new BotBrowserService(launch, undefined, undefined, 30_000, 100, tabs)
    const create = context.newPage.bind(context)
    vi.spyOn(context, "newPage").mockImplementationOnce(async () => {
      const page = await create()
      page.goto.mockRejectedValueOnce(new Error("ERR_CONNECTION_REFUSED"))
      return page
    })
    await expect(service.preview(scope, id, true)).rejects.toThrow("ERR_CONNECTION_REFUSED")
    expect(await service.preview(scope, id)).toMatchObject({pageId: null, pages: [{id, url}]})
    expect(context.entries).toHaveLength(1)
    expect(context.entries[0].closed).toBe(true)
    expect(await service.preview(scope, id, true)).toMatchObject({pageId: id, pages: [{id, url}]})
    expect(context.entries).toHaveLength(2)
  })

  it("finishes saving a confirmed read-only link when quit starts immediately", async () => {
    const scope = "work-quit--bot", url = "https://example.test/quarter"
    const tabs = new Map()
    service = new BotBrowserService(launch, undefined, undefined, undefined, undefined, tabs)
    const { pageId } = JSON.parse(await service.act(scope, {action: "navigate", url}, signal()))
    service.scheduleDeliveredPages(scope, "final", () => true)
    await service.close()
    expect(tabs.get(scope)).toMatchObject([{ id: pageId, url }])
  })

  it("keeps the native result open if the local tab record cannot be saved", async () => {
    const scope = "work-storage--bot"
    const storage = { get: () => undefined, set: vi.fn(() => { throw new Error("disk full") }) }
    service = new BotBrowserService(launch, undefined, undefined, 30_000, 50, storage)
    await service.act(scope, {action: "navigate", url: "https://example.test/report"}, signal())
    vi.useFakeTimers()
    try {
      service.scheduleDeliveredPages(scope, "final", () => true)
      await vi.advanceTimersByTimeAsync(100)
      expect(storage.set).toHaveBeenCalled()
      expect(service.hasOpenPages(scope)).toBe(true)
    } finally { vi.useRealTimers() }
  })

  it("leaves login, expiring links and non-GET navigation in their original tabs", async () => {
    const scope = botWorkBrowserScope("protected", "bot")
    for (const url of ["https://example.test/login", "https://example.test/report?access_token=fixture", "https://example.test/receipt"])
      await service.act(scope, {action: "navigate", newTab: true, url}, signal())
    context.entries[2].emit("request", {method: () => "POST", isNavigationRequest: () => true})
    vi.useFakeTimers()
    try {
      service.scheduleDeliveredPages(scope, "done", () => true)
      await vi.advanceTimersByTimeAsync(300_001)
      expect(context.entries.every(page => !page.closed)).toBe(true)
    } finally { vi.useRealTimers() }
  })

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jqasAAAAASUVORK5CYII=", "base64")
  it.each([false, true])("shares the screenshot's 60 s deadline across scope admission and capture (fullPage=%s)", async fullPage => {
    service = new BotBrowserService(launch, () => directory)
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const engine = await launch.mock.results[0].value as BotBrowserEngine
    const { lock } = service as unknown as { lock: AsyncKeyedLock }
    const hold = deferred(), captureStarted = deferred(), finish = deferred()
    const blocked = lock.withKey("scope:a", () => hold.promise)
    const fileStage = vi.fn()
    let captureSignal: AbortSignal | undefined
    vi.mocked(engine.capturePage).mockImplementationOnce(async (_page, _format, child) => {
      captureSignal = child
      captureStarted.resolve()
      await finish.promise
      return png
    })
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const shot = service.act("a", { action: "screenshot", pageId, fullPage }, signal(), undefined, operation => {
        fileStage()
        return operation()
      })
      const outcome = expect(shot).rejects.toThrow("截图超时（60 秒）")
      await vi.advanceTimersByTimeAsync(31_000)
      expect(engine.capturePage).not.toHaveBeenCalled()
      hold.resolve()
      await blocked
      await captureStarted.promise
      // No filesystem writer is held while a CDP request waits indefinitely.
      expect(fileStage).not.toHaveBeenCalled()
      await withWorkspaceExecution(directory, "write", async () => {})
      await vi.advanceTimersByTimeAsync(28_999)
      expect(captureSignal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await outcome
      expect(captureSignal?.aborted).toBe(true)
      expect(context.entries[0].closed).toBe(true)
      finish.resolve()
      await new Promise<void>(done => setImmediate(done))
      expect(fileStage).not.toHaveBeenCalled()
      expect(readdirSync(directory)).toEqual([])
      expect(JSON.parse(await service.act("a", { action: "observe" }, signal())).pageId).not.toBe(pageId)
    } finally {
      finish.resolve()
      hold.resolve()
      vi.useRealTimers()
    }
  })

  it("releases the scope before waiting for filesystem admission, rechecks authority and never publishes a stale screenshot", async () => {
    service = new BotBrowserService(launch, () => directory)
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const engine = await launch.mock.results[0].value as BotBrowserEngine
    vi.mocked(engine.capturePage).mockResolvedValueOnce(png)
    const started = deferred()
    let outcome!: Promise<unknown>
    await withWorkspaceExecution(directory, "write", async () => {
      const shot = service.act("a", { action: "screenshot", pageId }, signal(), undefined, operation => {
        started.resolve()
        return operation()
      })
      outcome = expect(shot).rejects.toThrow("控制权已改变")
      await started.promise
      expect(engine.capturePage).toHaveBeenCalledOnce()
      await service.takeOver("a", pageId)
      expect(readdirSync(directory)).toEqual([])
    })
    await outcome
    await service.giveBack("a")
    expect(readdirSync(directory)).toEqual([])
  })

  it("takes an upload snapshot under file admission, then releases both gates before the browser consumes it", async () => {
    service = new BotBrowserService(launch, () => directory)
    const original = join(directory, "report.txt")
    writeFileSync(original, "original")
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const page = context.entries[0]
    const started = deferred(), release = deferred(), entered = deferred()
    let holding = false
    page.setInputFiles.mockImplementationOnce(async path => {
      expect(holding).toBe(false)
      entered.resolve()
      await release.promise
      expect(readFileSync(path, "utf8")).toBe("original")
    })
    let upload!: Promise<string>
    try {
      await withFileOperation(directory, original, "write", async () => {
        upload = service.act("a", { action: "upload", fileId: original, name: "Upload", pageId }, signal(), undefined, async operation => {
          holding = true
          started.resolve()
          try { return await operation() } finally { holding = false }
        })
        await started.promise
        await service.act("a", { action: "observe", pageId }, signal())
        expect(page.setInputFiles).not.toHaveBeenCalled()
      })
      await entered.promise
      await withWorkspaceExecution(directory, "write", async () => writeFileSync(original, "updated"))
      release.resolve()
      await upload
      const [snapshot] = page.setInputFiles.mock.calls[0]
      expect(readFileSync(snapshot, "utf8")).toBe("original")
      await page.close()
      await vi.waitFor(() => expect(existsSync(snapshot)).toBe(false))
    } finally {
      release.resolve()
    }
  })

  it("releases each rejected upload immediately but keeps a successful attachment after a failed observation", async () => {
    service = new BotBrowserService(launch, () => directory)
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const action = { action: "upload" as const, pageId, name: "Upload", fileId: "upload.txt" }
    writeFileSync(join(directory, action.fileId), "original")
    const page = context.entries[0]
    page.fileInputs.mockRejectedValueOnce(new Error("observation failed"))
    await expect(service.act("a", action, signal())).rejects.toThrow("observation failed")
    const [attached] = page.setInputFiles.mock.calls[0]
    page.setInputFiles.mockRejectedValue(new Error("not a file input"))
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(service.act("a", action, signal())).rejects.toThrow("not a file input")
      expect(existsSync(page.setInputFiles.mock.calls.at(-1)![0])).toBe(false)
    }
    expect(readFileSync(attached, "utf8")).toBe("original")
    await page.close()
    await vi.waitFor(() => expect(existsSync(attached)).toBe(false))
  })

  it.each(["resolve", "reject"] as const)("keeps an upload pending through a dialog until native %s", async outcome => {
    service = new BotBrowserService(launch, () => directory)
    await service.act("a", { action: "observe" }, signal())
    const page = context.entries[0], finish = Promise.withResolvers<void>()
    const dialog = { type: () => "confirm", message: () => "Continue?" }
    page.setInputFiles.mockImplementationOnce(async () => {
      page.emit("dialog", dialog)
      await finish.promise
    })
    const file = join(directory, "upload.txt")
    writeFileSync(file, "original")
    const result = JSON.parse(await service.act("a", { action: "upload", name: "Upload", fileId: file }, signal()))
    expect(result.dialog.message).toBe("Continue?")
    expect(result.upload).toBeUndefined()
    const snapshot = expectUploadSnapshot(page, file)
    page.emit("dialogclosed", dialog)
    if (outcome === "reject") finish.reject(new Error("not attached"))
    else {
      finish.resolve()
      await new Promise<void>(done => setImmediate(done))
      expect(readFileSync(snapshot, "utf8")).toBe("original")
      await page.close()
    }
    await vi.waitFor(() => expect(existsSync(snapshot)).toBe(false))
  })

  it("waits for the real upload to settle after cancellation closes the page", async () => {
    service = new BotBrowserService(launch, () => directory)
    await service.act("a", { action: "observe" }, signal())
    const page = context.entries[0], started = deferred(), finish = deferred()
    const controller = new AbortController()
    const file = join(directory, "upload.txt")
    writeFileSync(file, "original")
    page.setInputFiles.mockImplementationOnce(async () => {
      started.resolve()
      await finish.promise
    })
    const action = service.act("a", { action: "upload", name: "Upload", fileId: file }, controller.signal)
    await started.promise
    const snapshot = expectUploadSnapshot(page, file)
    try {
      controller.abort(new Error("cancel upload"))
      await expect(action).rejects.toThrow("cancel upload")
      expect(page.closed).toBe(true)
      await service.close()
      expect(readFileSync(snapshot, "utf8")).toBe("original")
    } finally {
      finish.resolve()
    }
    await vi.waitFor(() => expect(existsSync(snapshot)).toBe(false))
  })

  it("pins an implicit upload target through a same-URL reload while waiting to resolve the page", async () => {
    service = new BotBrowserService(launch, () => directory)
    const action = { action: "upload" as const, name: "Upload", fileId: "upload.txt" }
    writeFileSync(join(directory, action.fileId), "sensitive")
    await expect(service.act("a", action, signal())).rejects.toThrow("请重新观察")
    await service.act("a", { action: "observe" }, signal())
    const page = context.entries[0]
    const manager = service as unknown as { pages: Map<string, { restoring?: Promise<void> }> }
    const current = [...manager.pages.values()][0]
    // Simulate a restoring target. The lookup started in the original document.
    const ready = deferred()
    current.restoring = ready.promise
    const upload = service.act("a", action, signal())
    const rejected = expect(upload).rejects.toThrow("网页已变化")
    try {
      await vi.waitFor(() => expect((service as unknown as { lock: AsyncKeyedLock }).lock.has("scope:a")).toBe(true))
      page.emit("framenavigated")
    } finally {
      ready.resolve()
    }
    await rejected
    expect(page.setInputFiles).not.toHaveBeenCalled()
  })

  it("never attaches an authorized upload to a replacement document at the same URL", async () => {
    service = new BotBrowserService(launch, () => directory)
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const page = context.entries[0]
    writeFileSync(join(directory, "upload.txt"), "sensitive")
    page.getByLabel.mockImplementationOnce(() => ({
      count: async () => { page.emit("framenavigated"); return 1 },
      setInputFiles: page.setInputFiles
    }))
    await expect(service.act("a", { action: "upload", name: "Upload", fileId: "upload.txt", pageId },
      signal())).rejects.toThrow("网页已变化")
    expect(page.setInputFiles).not.toHaveBeenCalled()
  })

  it("rejects an oversized upload before preparing its browser input", async () => {
    service = new BotBrowserService(launch, () => directory)
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const path = join(directory, "huge.bin")
    writeFileSync(path, "")
    truncateSync(path, 100 * 1024 * 1024 + 1)
    await expect(service.act("a", { action: "upload", name: "Upload", fileId: path, pageId }, signal())).rejects.toThrow("100 MiB")
    expect(context.entries[0].getByLabel).not.toHaveBeenCalled()
  })

  it("releases download capacity and shutdown even when saveAs and delete never settle", async () => {
    service = new BotBrowserService(launch, () => directory)
    await service.act("a", { action: "observe" }, signal())
    const started = deferred(), finish = deferred()
    const pending = {
      suggestedFilename: () => "stalled.csv",
      saveAs: async () => { started.resolve(); await finish.promise },
      cancel: vi.fn(async () => {}),
      delete: vi.fn(() => finish.promise)
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      context.entries[0].emit("download", pending)
      await started.promise
      await vi.advanceTimersByTimeAsync(120_000)
      expect(pending.cancel).toHaveBeenCalledOnce()
      await service.close()
      expect(pending.delete).toHaveBeenCalledOnce()
      expect(existsSync(join(directory, "downloads"))).toBe(false)
    } finally { finish.resolve(); vi.useRealTimers() }
  })

  it("drops a download arriving after its project scope has been released", async () => {
    service = new BotBrowserService(launch, () => directory)
    await service.act("a", { action: "observe" }, signal())
    const entered = deferred(), finish = deferred(), deleted = deferred()
    const download = {
      suggestedFilename: () => "late.csv",
      saveAs: async (path: string) => {
        entered.resolve()
        await finish.promise
        writeFileSync(path, "late")
      },
      cancel: vi.fn(async () => {}),
      delete: async () => deleted.resolve()
    }
    context.entries[0].emit("download", download)
    try {
      await entered.promise
      const release = service.releaseProject("a")
      const late = { ...download, cancel: vi.fn(async () => {}) }
      context.entries[0].emit("download", late)
      expect(late.cancel).toHaveBeenCalledOnce()
      await release
      expect(download.cancel).toHaveBeenCalledOnce()
    } finally {
      finish.resolve()
      await deleted.promise
    }
    expect(existsSync(join(directory, "downloads"))).toBe(false)
  })

  it("exports only the explicitly owned viewport PNG and leaves no attachment after a failed capture", async () => {
    service = new BotBrowserService(launch, () => directory)
    await expect(service.act("a", { action: "screenshot" }, signal())).rejects.toThrow("pageId")
    expect(launch).not.toHaveBeenCalled()
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const capture = vi.mocked((await launch.mock.results[0].value as BotBrowserEngine).capturePage)
    await expect(service.act("b", { action: "screenshot", pageId }, signal())).rejects.toThrow("不属于此 Bot")
    expect(capture).not.toHaveBeenCalled()
    const fileLock = vi.fn((operation: () => Promise<string>) => operation()) as BotBrowserFileLock
    const shot = () => service.act("a", { action: "screenshot", pageId }, signal(), undefined, fileLock)
    capture.mockResolvedValueOnce(Buffer.from("not a PNG"))
    await expect(shot()).rejects.toThrow("PNG")
    capture.mockImplementationOnce(async () => {
      context.entries[0].address = "https://example.test/changed"
      return png
    })
    await expect(shot()).rejects.toThrow("已跳转")
    expect(readdirSync(directory)).toEqual([])
    capture.mockResolvedValueOnce(png)
    const receipt = JSON.parse(await shot())
    expect(fileLock).toHaveBeenCalledTimes(1)
    expect(capture).toHaveBeenLastCalledWith(context.entries[0], "png", expect.any(AbortSignal))
    expect(receipt).toEqual({ pageId, file: expect.stringMatching(/^网页截图-[\da-f-]+\.png$/), mimeType: "image/png", size: png.length,
      deliveryInput: { files: [receipt.file] } })
    expect(readdirSync(directory)).toEqual([receipt.file])
    const secondImage = Buffer.concat([png, Buffer.from("another capture")])
    capture.mockResolvedValueOnce(secondImage)
    const second = JSON.parse(await shot())
    expect(second.file).toMatch(/^网页截图-\d{4}-\d{6}(?:-[\da-f]{8})?\.png$/)
    expect(second.file).not.toBe(receipt.file)
    expect(readdirSync(directory).sort()).toEqual([receipt.file, second.file].sort())
    expect(readFileSync(join(directory, receipt.file))).toEqual(png)
    expect(readFileSync(join(directory, second.file))).toEqual(secondImage)
  })

  it("waits for a retiring host and preserves the last page during a human login", async () => {
    const closing = deferred()
    vi.useFakeTimers()
    try {
      const observe = async () => JSON.parse(await service.act("a", { action: "observe" }, signal()))
      const closePage = (pageId: string) => service.act("a", { action: "close", pageId }, signal())
      const { pageId } = await observe()
      const engine = await launch.mock.results[0].value as BotBrowserEngine
      const close = vi.spyOn(engine, "close").mockImplementationOnce(() => closing.promise)
      await service.takeOver("a", pageId, "请完成登录")
      await vi.advanceTimersByTimeAsync(60_000)
      expect((await service.preview("a", pageId)).control).toBe("human")
      expect(close).not.toHaveBeenCalled()
      await service.giveBack("a")
      await closePage(pageId)
      await vi.advanceTimersByTimeAsync(29_000)
      const second = await observe()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(close).not.toHaveBeenCalled()
      await closePage(second.pageId)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(close).toHaveBeenCalledTimes(1)
      expect((await service.preview("a")).pages).toHaveLength(0)
      const reopened = observe()
      await vi.advanceTimersByTimeAsync(1)
      expect(launch).toHaveBeenCalledTimes(1)
      closing.resolve()
      const third = await reopened
      expect(launch).toHaveBeenCalledTimes(2)
      expect(third.pageId).not.toBe(second.pageId)
      await expect(service.act("a", { action: "screenshot", pageId }, signal())).rejects.toThrow("已关闭")
    } finally {
      closing.resolve()
      vi.useRealTimers()
    }
  })

  it("releases the empty host only after its outstanding download has settled", async () => {
    service = new BotBrowserService(launch, () => directory)
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const engine = await launch.mock.results[0].value as BotBrowserEngine
    const close = vi.spyOn(engine, "close")
    const started = deferred(), finish = deferred(), deleted = deferred()
    vi.useFakeTimers()
    try {
      context.entries[0].emit("download", {
        suggestedFilename: () => "invoice.txt",
        saveAs: async (target: string) => { started.resolve(); await finish.promise; writeFileSync(target, "fixture") },
        delete: async () => { deleted.resolve() },
        cancel: async () => { finish.resolve() }
      })
      await started.promise
      await service.act("a", { action: "close", pageId }, signal())
      await vi.advanceTimersByTimeAsync(31_000)
      expect(close).not.toHaveBeenCalled()
      finish.resolve()
      await deleted.promise
      await vi.advanceTimersByTimeAsync(30_001)
      expect(close).toHaveBeenCalledOnce()
    } finally {
      finish.resolve()
      vi.useRealTimers()
    }
  })

  it("uses an existing owned page while another scope is stalled on page creation", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const { lock } = service as unknown as { lock: AsyncKeyedLock }
    const hold = deferred()
    const holder = lock.withKey("pages", () => hold.promise)
    try {
      for (const id of [pageId, undefined]) {
        const result = await service.act("a", { action: "observe", pageId: id }, AbortSignal.timeout(1500))
        expect(JSON.parse(result).pageId).toBe(pageId)
      }
    } finally {
      hold.resolve()
      await holder
    }
  })

  it("cancels an action waiting for page creation without launching it later", async () => {
    const { lock } = service as unknown as { lock: AsyncKeyedLock }
    const hold = Promise.withResolvers<void>()
    const holder = lock.withKey("pages", () => hold.promise)
    const controller = new AbortController()
    const action = service.act("a", { action: "observe" }, controller.signal)
    try {
      await vi.waitFor(() => expect(lock.waitingCount).toBe(1))
      controller.abort()
      await expect(action).rejects.toBe(controller.signal.reason)
      expect(lock.waitingCount).toBe(0)
    } finally {
      hold.resolve()
      await holder
    }
    expect(launch).not.toHaveBeenCalled()
  })

  it("detaches a hung startup, closes just the late engine and reuses the replacement", async () => {
    const stale = Promise.withResolvers<BotBrowserEngine>()
    const old = await launch() as BotBrowserEngine
    old.close = vi.fn(async () => {})
    const create = vi.spyOn(old, "createPage")
    launch.mockClear().mockReturnValueOnce(stale.promise)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const pending = service.act("a", { action: "observe" }, signal())
      const failed = expect(pending).rejects.toThrow("超时")
      await vi.advanceTimersByTimeAsync(30_000)
      await failed
      const next = JSON.parse(await service.act("b", { action: "observe" }, signal()))
      stale.resolve(old)
      await new Promise<void>(done => setImmediate(done))
      expect(old.close).toHaveBeenCalledOnce()
      expect(create).not.toHaveBeenCalled()
      expect((await service.preview("b")).pageId).toBe(next.pageId)
      expect(launch).toHaveBeenCalledTimes(2)
    } finally {
      stale.resolve(old)
      vi.useRealTimers()
    }
  })

  it.each(["takeover", "idle"] as const)("keeps a singleton launch after the only waiter cancels until %s", async next => {
    const engine = await launch() as BotBrowserEngine
    const close = vi.spyOn(engine, "close")
    const ready = deferred()
    launch.mockClear().mockImplementationOnce(async () => { await ready.promise; return engine })
      .mockRejectedValueOnce(new Error("native singleton still held"))
    const controller = new AbortController()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const first = service.act("a", { action: "observe" }, controller.signal)
      await vi.advanceTimersByTimeAsync(1)
      expect(launch).toHaveBeenCalledOnce()
      controller.abort(new Error("cancelled startup"))
      await expect(first).rejects.toThrow("cancelled startup")
      const taking = next === "takeover" ? service.takeOver("b") : undefined
      ready.resolve()
      await taking
      await vi.advanceTimersByTimeAsync(29_999)
      expect(close).not.toHaveBeenCalled()
      expect(launch).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
      if (next === "takeover") {
        expect((await service.preview("b")).control).toBe("human")
        expect(context.entries).toHaveLength(1)
        expect(close).not.toHaveBeenCalled()
      } else {
        expect(context.entries).toHaveLength(0)
        expect(close).toHaveBeenCalledOnce()
      }
    } finally {
      ready.resolve()
      vi.useRealTimers()
    }
  })

  it("cancels one caller of a shared startup without cancelling the other", async () => {
    const ready = deferred()
    const engine = await launch() as BotBrowserEngine
    launch.mockClear().mockImplementationOnce(async () => { await ready.promise; return engine })
    const controller = new AbortController()
    const first = service.act("a", { action: "observe" }, controller.signal)
    const other = service.act("b", { action: "observe" }, signal())
    await new Promise<void>(done => setImmediate(done))
    controller.abort(new Error("cancelled startup"))
    await expect(first).rejects.toThrow("cancelled startup")
    ready.resolve()
    expect(JSON.parse(await other).pageId).toBeTruthy()
    expect(launch).toHaveBeenCalledOnce()
    expect(context.entries).toHaveLength(1)
    expect((await service.preview("a")).pages).toEqual([])
  })

  it.each(["timeout", "cancel", "revoke"] as const)(
    "admits a peer creation and never adopts the late native target after %s", async reason => {
      await service.takeOver("human")
      const lease = await service.preview("human")
      const engine = await launch.mock.results[0].value as BotBrowserEngine
      const start = deferred(), finish = deferred(), announced = deferred(), returnPage = deferred()
      vi.spyOn(engine, "createPage").mockImplementationOnce(async () => {
        start.resolve()
        await finish.promise
        const page = await context.newPage()
        announced.resolve()
        await returnPage.promise
        return page as unknown as Awaited<ReturnType<BotBrowserEngine["createPage"]>>
      })
      const controller = new AbortController()
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      try {
        const action = service.act("a", { action: "navigate", url: "https://example.test/late" }, controller.signal)
        const failed = expect(action).rejects.toThrow(reason === "timeout" ? "超时" : reason === "cancel" ? "cancelled" : "控制权")
        await start.promise
        const peer = JSON.parse(await service.act("b", { action: "observe" }, signal()))
        if (reason === "timeout") await vi.advanceTimersByTimeAsync(30_000)
        else if (reason === "cancel") controller.abort(new Error("cancelled"))
        else await service.releaseProject("a")
        await failed
        const current = JSON.parse(await service.act("a", { action: "observe" }, signal()))
        finish.resolve()
        await announced.promise
        const late = context.entries[3]
        const manual = await context.newPage()
        await new Promise<void>(done => setImmediate(done))
        expect((await service.preview("human")).pages.map(p => p.id)).toEqual([lease.pageId])
        returnPage.resolve()
        await new Promise<void>(done => setImmediate(done))
        expect(late.closed).toBe(true)
        expect(late.goto).not.toHaveBeenCalled()
        expect(manual.closed).toBe(false)
        expect((await service.preview("human")).pages).toHaveLength(2)
        expect((await service.preview("a")).pages.map(p => p.id)).toEqual([current.pageId])
        expect((await service.preview("b")).pages.map(p => p.id)).toEqual([peer.pageId])
        await service.giveBack("human", lease.generation)
      } finally {
        finish.resolve()
        returnPage.resolve()
        vi.useRealTimers()
      }
    }
  )

  it("admits exactly the available slots during simultaneous native creations", async () => {
    const results = await Promise.allSettled(Array.from({ length: 32 }, (_, i) =>
      service.act(`scope-${i}`, { action: "observe" }, signal())))
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(24)
    for (const result of results) if (result.status === "rejected") expect(result.reason.message).toContain("24")
    expect(context.entries).toHaveLength(24)
    expect(launch).toHaveBeenCalledOnce()
  })

  it("reads WPS only in its owned page, and respects human control before reading", async () => {
    const a = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const b = JSON.parse(await service.act("b", { action: "observe" }, signal()))
    const engine = await launch.mock.results[0].value as BotBrowserEngine
    await expect(service.act("a", { action: "read_wps_document", pageId: b.pageId }, signal())).rejects.toThrow("不属于此 Bot")
    expect(engine.readWpsDocument).not.toHaveBeenCalled()
    expect(JSON.parse(await service.act("a", { action: "read_wps_document", pageId: a.pageId, textOffset: 4, maxTextChars: 8 }, signal()))).toMatchObject({ pageId: a.pageId, text: "synthetic WPS text" })
    expect(engine.readWpsDocument).toHaveBeenCalledExactlyOnceWith(context.entries[0], { textOffset: 4, maxTextChars: 8 })
    await service.takeOver("a", a.pageId)
    const pending = service.act("a", { action: "read_wps_document", pageId: a.pageId }, signal())
    await service.giveBack("a")
    expect(JSON.parse(await pending).note).toContain("not replayed")
    expect(engine.readWpsDocument).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])("B04 isolates same-Bot pages and browser help across work scopes (cross-Space=%s)", async crossSpace => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    const store = new BotStore(db)
    const bot = store.create({ name: "共用浏览器 Bot", instructions: "", color: "#123456", modelRef: null })
    const blocked = (workId: string, active: boolean) => {
      const work = store.getBoardWork(workId)
      if (work.boardStatus === "done" || work.boardStatus === "cancelled") return
      store.transitionBoardStatusWithCas(work.id, work.boardEpoch, work.boardStatus, active ? "blocked" : "in_progress",
        active ? { blocked: { kind: "browser", reason: "等待登录", sinceAt: 1 } } : {})
    }
    function draft(projectId: string, title: string) {
      if (!store.getProjectConfig(projectId)) {
        store.setProjectConfig(projectId, bot.id)
        store.ensureProjectMainThread(projectId, () => {})
      }
      const work = store.insertBoardDraft({ projectId, title, goal: title, requestKey: title })
      store.transitionBoardStatusWithCas(work.id, work.boardEpoch, "todo", "in_progress")
      return work
    }
    try {
      const a = draft("alpha", "任务甲")
      const b = draft(crossSpace ? "beta" : "alpha", "任务乙")
      const scopeA = botWorkBrowserScope(a.id, bot.id)
      const scopeB = botWorkBrowserScope(b.id, bot.id)
      expect(scopeA).not.toBe(scopeB)
      const [aPage, bPage] = await Promise.all([
        service.act(scopeA, { action: "navigate", url: "https://example.test/" }, signal()),
        service.act(scopeB, { action: "navigate", url: "https://example.test/" }, signal())
      ]).then(results => results.map(result => JSON.parse(result).pageId as string))
      expect(launch).toHaveBeenCalledOnce()
      expect(aPage).not.toBe(bPage)
      await expect(service.act(scopeA, { action: "observe", pageId: bPage }, signal())).rejects.toThrow("不属于此 Bot")
      blocked(a.id, true)
      blocked(b.id, true)
      await service.takeOver(scopeA, aPage)
      await service.giveBack(scopeA)
      blocked(a.id, false)
      expect(store.getBoardWork(a.id).boardStatus).toBe("in_progress")
      expect(store.getBoardWork(b.id)).toMatchObject({ boardStatus: "blocked", blockedInfo: { kind: "browser" } })
      await service.takeOver(scopeB, bPage)
      const current = store.getBoardWork(a.id)
      const terminal = crossSpace ? "cancelled" : "done"
      store.transitionBoardStatusWithCas(a.id, current.boardEpoch, current.boardStatus, terminal, { bumpEpoch: true })
      await service.removeBot(scopeA)
      expect(service.hasOpenPages(scopeA)).toBe(false)
      expect(service.hasOpenPages(scopeB)).toBe(true)
      expect(store.getBoardWork(b.id)).toMatchObject({ boardStatus: "blocked", blockedInfo: { kind: "browser" } })
      await service.giveBack(scopeB)
      blocked(b.id, false)
      expect(store.getBoardWork(b.id).boardStatus).toBe("in_progress")
    } finally { db.close() }
  })

  it.each(["unbind", "replace", "delete", "delete with history"])("releases a project's pending help without retiring the thread on %s", async action => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    const store = new BotStore(db)
    const cleanup: Promise<void>[] = []
    const host = new LocalBotHost(store, {
      acquire: () => null, onAvailable: () => () => {},
      boardProjects: async () => [{ projectId: "project", name: "A", archived: false }],
      releaseProjectBrowser(scope) {
        const pending = service.releaseProject(scope)
        cleanup.push(pending)
        return pending
      }
    })
    try {
      const bot = store.create({ name: "Owner", color: "#123456", instructions: "", modelRef: null })
      await host.setProjectConfig("project", bot.id)
      const threadId = store.ensureProjectMainThread("project", () => {}).mainThreadId!
      const scope = botProjectBrowserScope(threadId, bot.id)
      const retained = action === "delete with history" ? store.insertBoardDraft({
        projectId: "project", title: "Retained", goal: "Keep history", requestKey: "retained"
      }) : null
      const open = async () => JSON.parse(await service.act(host.browserScope(scope), { action: "observe" }, signal())).pageId
      const pageId = await open()
      const waiting = vi.fn()
      const help = service.act(scope, { action: "request_help", pageId, instruction: "Verify" }, signal(), waiting)
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(true))
      await host.setProjectConfig("project", bot.id)
      expect(cleanup).toHaveLength(0)
      const stopped = expect(help).rejects.toThrow("已取消")
      if (action === "unbind") await host.clearProjectConfig("project")
      else if (action === "delete" || retained) host.reconcileProjectFeatures("project", new Set(), true)
      else {
        const peer = store.create({ name: "Peer", color: "#123456", instructions: "", modelRef: null })
        await host.setProjectConfig("project", peer.id)
      }
      if (retained) {
        expect(store.getBoardWork(retained.id).parentThreadId).toBe(threadId)
        expect(store.getProjectConfig("project")?.mainThreadId).toBe(threadId)
      } else expect(() => host.browserScope(scope)).toThrow("项目")
      await service.takeOver(bot.id)
      await Promise.all([stopped, ...cleanup])
      expect(waiting).toHaveBeenLastCalledWith(false)
      expect(service.hasOpenPages(scope)).toBe(false)
      expect((await service.preview(bot.id)).control).toBe("human")
      await service.giveBack(bot.id)
      await host.setProjectConfig("project", bot.id)
      expect(store.ensureProjectMainThread("project", () => {}).mainThreadId).toBe(threadId)
      expect(await open()).not.toEqual(pageId)
      await service.takeOver(scope)
      await service.giveBack(scope)
    } finally { await host.stop(); db.close() }
  })

  it("checks open pages for the exact work without creating or selecting a page", async () => {
    const scope = "work-project--bot"
    expect(service.hasOpenPages(scope)).toBe(false)
    expect(launch).not.toHaveBeenCalled()
    await service.act("bot", { action: "observe" }, signal())
    await service.act("work-other--bot", { action: "navigate", url: "https://example.test/" }, signal())
    expect(service.hasOpenPages(scope)).toBe(false)
    await service.act(scope, { action: "navigate", url: "https://example.test/" }, signal())
    expect(service.hasOpenPages(scope)).toBe(true)
    await context.entries.at(-1)!.close()
    expect(service.hasOpenPages(scope)).toBe(false)
    expect(service.hasOpenPages("work-other--bot")).toBe(true)
  })

  it.each([false, true])("closes only the permanently deleted work's browser (retry: %s)", async (retry) => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    const store = new BotStore(db)
    const host = new LocalBotHost(store, {
      acquire: () => null,
      onAvailable: () => () => {},
      removeWorkBrowser: (scope) => service.removeBot(scope)
    }, 2, () => {})
    try {
      const bot = store.create({ name: "Owner", instructions: "", color: "#123456", modelRef: null })
      const createWork = (operationId: string, title: string) =>
        store.createWork({ botId: bot.id, operationId, title, goal: title })
      const { work, task } = createWork("delete", "Delete this work")
      const { work: other } = createWork("keep", "Keep this work")
      store.transition(task.id, "running")
      store.settle(task.id, "completed", null)
      const scope = botWorkBrowserScope(work.id, bot.id)
      const otherScope = botWorkBrowserScope(other.id, bot.id)
      const { pageId } = JSON.parse(await service.act(host.browserScope(scope), { action: "navigate", url: "https://example.test/" }, signal()))
      await service.act(host.browserScope(otherScope), { action: "navigate", url: "https://example.test/" }, signal())
      await service.act(bot.id, { action: "observe" }, signal())
      await service.takeOver(scope, pageId)

      const close = vi.spyOn(context.entries[0], "close")
      if (retry) close.mockRejectedValueOnce(new Error("Native page did not close"))
      const cleanup = vi.fn(async (_read: () => unknown, ready: () => void) => {
        expect(service.hasOpenPages(scope)).toBe(false)
        ready()
        return undefined
      })
      const removeWork = () => host.removeWork({
        botId: bot.id, workId: work.id, threadId: work.threadId, version: work.version, incarnation: null
      }, cleanup, () => {})

      if (retry) {
        await expect(removeWork()).rejects.toThrow("请重试删除")
        expect(host.workDeletionRecord(bot.id, work.id)?.phase).toBe("stopping")
        expect(cleanup).not.toHaveBeenCalled()
        expect(service.hasOpenPages(scope)).toBe(true)
        expect(() => host.browserScope(scope)).toThrow("删除")
      }
      await expect(removeWork()).resolves.toMatchObject({ state: "deleted" })
      await expect(removeWork()).resolves.toMatchObject({ state: "deleted" })
      expect(cleanup).toHaveBeenCalledTimes(1)
      expect(close).toHaveBeenCalledTimes(retry ? 2 : 1)
      expect(() => host.browserScope(scope)).toThrow("删除")
      await expect(service.preview(scope)).rejects.toThrow("删除")
      expect(service.hasOpenPages(otherScope)).toBe(true)
      expect(service.hasOpenPages(bot.id)).toBe(true)
      await expect(service.takeOver(bot.id)).resolves.toBeUndefined()
      await service.giveBack(bot.id)
    } finally {
      await host.stop()
      db.close()
    }
  })

  it("bounds a stuck evaluate, closes only its page and allows a fresh page", async () => {
    const a = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const sameBot = JSON.parse(await service.act("a", { action: "navigate", newTab: true, url: "https://example.test/other" }, signal()))
    const peer = JSON.parse(await service.act("b", { action: "observe" }, signal()))
    const page = context.entries[0]
    const entered = deferred()
    const run = vi.spyOn(OwnedPageAutomation.prototype, "run").mockImplementationOnce(async () => {
      entered.resolve()
      await new Promise((_, reject) => page.once("close", () => reject(new Error("target closed"))))
      return []
    })
    vi.useFakeTimers()
    try {
      const result = service.act("a", { action: "evaluate", pageId: a.pageId, function: "() => new Promise(() => {})" }, signal())
        .catch((error: Error) => error.message)
      await entered.promise
      await vi.advanceTimersByTimeAsync(30_000)
      expect(await result).toContain("已关闭该页面以终止脚本")
      expect(page.closed).toBe(true)
      expect(context.entries.slice(1).every((entry) => !entry.closed)).toBe(true)
      expect(JSON.parse(await service.act("a", { action: "observe", pageId: sameBot.pageId }, signal())).pageId).toBe(sameBot.pageId)
      await service.takeOver("b", peer.pageId)
      await service.giveBack("b")
      const fresh = JSON.parse(await service.act("a", { action: "navigate", newTab: true, url: "https://example.test/other" }, signal()))
      expect(fresh.pageId).not.toBe(a.pageId)
      expect(vi.getTimerCount()).toBe(0)
    } finally { run.mockRestore(); vi.useRealTimers() }
  })

  it.each(["success", "failure", "cancel"] as const)("cleans the script deadline after %s", async (outcome) => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const page = context.entries[0], entered = deferred(), controller = new AbortController()
    const run = vi.spyOn(OwnedPageAutomation.prototype, "run").mockImplementationOnce(async () => {
      entered.resolve()
      if (outcome === "cancel") await new Promise((_, reject) => page.once("close", () => reject(new Error("target closed"))))
      if (outcome === "failure") throw new Error("script error")
      return ["42"]
    })
    vi.useFakeTimers()
    try {
      const result = service.act("a", { action: "evaluate", pageId, function: "() => 42" }, controller.signal)
        .then(() => "ok", (error: Error) => error.message)
      await entered.promise
      if (outcome === "cancel") controller.abort()
      expect(await result).toBe(outcome === "success" ? "ok" : outcome === "failure" ? "script error" : "target closed")
      await vi.advanceTimersByTimeAsync(60_000)
      expect(page.closed).toBe(outcome === "cancel")
      expect(vi.getTimerCount()).toBe(0)
    } finally { run.mockRestore(); vi.useRealTimers() }
  })

  it("does not count native dialog waiting as script time, but bounds the resumed script", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const page = context.entries[0]
    const dialog = { type: () => "confirm", message: () => "Continue?", accept: vi.fn(async () => { page.emit("dialogclosed", dialog) }), dismiss: vi.fn(async () => {}) }
    const run = vi.spyOn(OwnedPageAutomation.prototype, "run").mockImplementationOnce(async () => {
      page.emit("dialog", dialog)
      await new Promise((_, reject) => page.once("close", () => reject(new Error("target closed"))))
      return []
    })
    vi.useFakeTimers()
    try {
      const result = JSON.parse(await service.act("a", { action: "evaluate", pageId, function: "async () => { confirm('Continue?'); await new Promise(() => {}) }" }, signal()))
      expect(result.dialog.type).toBe("confirm")
      await vi.advanceTimersByTimeAsync(120_000)
      expect(page.closed).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
      const resumed = service.act("a", { action: "dialog", pageId, accept: true }, signal()).catch((error: Error) => error.message)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(await resumed).toContain("已关闭该页面以终止脚本")
      expect(dialog.accept).toHaveBeenCalledOnce()
    } finally { run.mockRestore(); vi.useRealTimers() }
  })

  it("resumes the deadline when the user handles a dialog directly in the native UI", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const page = context.entries[0]
    const dialog = { type: () => "confirm", message: () => "Continue?" }
    const run = vi.spyOn(OwnedPageAutomation.prototype, "run").mockImplementationOnce(async () => {
      page.emit("dialog", dialog)
      await new Promise((_, reject) => page.once("close", () => reject(new Error("target closed"))))
      return []
    })
    vi.useFakeTimers()
    try {
      await service.act("a", { action: "evaluate", pageId, function: "async () => { confirm('Continue?'); await new Promise(() => {}) }" }, signal())
      await vi.advanceTimersByTimeAsync(120_000)
      expect(page.closed).toBe(false)
      // This is the same event emitted when Electron's native dialog is handled.
      page.emit("dialogclosed", dialog)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(page.closed).toBe(true)
      await vi.advanceTimersByTimeAsync(30_000) // last page closed: let the idle host retire
      expect(vi.getTimerCount()).toBe(0)
      expect(page.listenerCount("dialogclosed")).toBe(1) // only ownership tracking remains
    } finally { run.mockRestore(); vi.useRealTimers() }
  })

  it.each(["before takeover", "during takeover"] as const)(
    "suspends the script deadline when a native dialog is handled %s and resumes after return",
    async (when) => {
      const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
      const page = context.entries[0]
      const dialog = { type: () => "confirm", message: () => "Continue?" }
      const run = vi.spyOn(OwnedPageAutomation.prototype, "run").mockImplementationOnce(async () => {
        page.emit("dialog", dialog)
        await new Promise((_, reject) => page.once("close", () => reject(new Error("target closed"))))
        return []
      })
      vi.useFakeTimers()
      try {
        await service.act("a", { action: "evaluate", pageId, function: "async () => { confirm('Continue?'); await new Promise(() => {}) }" }, signal())
        if (when === "before takeover") page.emit("dialogclosed", dialog)
        await service.takeOver("a", pageId)
        if (when === "during takeover") page.emit("dialogclosed", dialog)
        await vi.advanceTimersByTimeAsync(120_000)
        expect(page.closed).toBe(false)
        expect((await service.preview("a")).control).toBe("human")
        await service.giveBack("a")
        await vi.advanceTimersByTimeAsync(29_999)
        expect(page.closed).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        expect(page.closed).toBe(true)
        await vi.advanceTimersByTimeAsync(30_000) // last page closed: let the idle host retire
        expect(vi.getTimerCount()).toBe(0)
      } finally { run.mockRestore(); vi.useRealTimers() }
    }
  )

  it("does not extend a running script deadline when another Bot returns control", async () => {
    const a = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const b = JSON.parse(await service.act("b", { action: "observe" }, signal()))
    const page = context.entries[0], entered = deferred()
    const run = vi.spyOn(OwnedPageAutomation.prototype, "run").mockImplementationOnce(async () => {
      entered.resolve()
      await new Promise((_, reject) => page.once("close", () => reject(new Error("target closed"))))
      return []
    })
    vi.useFakeTimers()
    try {
      const pending = service.act("a", { action: "evaluate", pageId: a.pageId, function: "() => new Promise(() => {})" }, signal()).catch((error: Error) => error.message)
      await entered.promise
      await vi.advanceTimersByTimeAsync(20_000)
      await service.takeOver("b", b.pageId)
      await service.giveBack("b")
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await pending).toContain("已关闭该页面")
      expect(context.entries[1].closed).toBe(false)
    } finally { run.mockRestore(); vi.useRealTimers() }
  })

  it("does not suspend a stuck script just because a takeover is waiting for its action lock", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const page = context.entries[0], entered = deferred()
    const run = vi.spyOn(OwnedPageAutomation.prototype, "run").mockImplementationOnce(async () => {
      entered.resolve()
      await new Promise((_, reject) => page.once("close", () => reject(new Error("target closed"))))
      return []
    })
    vi.useFakeTimers()
    try {
      const pending = service.act("a", { action: "evaluate", pageId, function: "() => new Promise(() => {})" }, signal()).catch((error: Error) => error.message)
      await entered.promise
      const takeover = service.takeOver("a", pageId).then(() => "unexpected success", () => "closed target")
      await vi.advanceTimersByTimeAsync(30_000)
      expect(await pending).toContain("已关闭该页面")
      expect(await takeover).toBe("closed target")
      expect(page.closed).toBe(true)
    } finally { run.mockRestore(); vi.useRealTimers() }
  })

  it("silently reports delayed alerts on the originating tab once, without blocking further input", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const page = context.entries[0]
    const accept = vi.fn(async () => {})
    page.emit("dialog", { type: () => "alert", message: () => "Delayed notice", accept })
    expect(accept).toHaveBeenCalledOnce()
    expect((await service.preview("a", pageId)).dialogPending).toBe(false)
    expect(JSON.parse(await service.act("b", { action: "observe" }, signal())).alerts).toBeUndefined()
    const result = JSON.parse(await service.act("a", {
      action: "navigate", pageId, url: "https://example.test/next"
    }, signal()))
    expect(result.alerts).toEqual(["Delayed notice"])
    expect(page.goto).toHaveBeenCalledOnce()
    expect(page.bringToFront).not.toHaveBeenCalled()
    expect(JSON.parse(await service.act("a", { action: "observe", pageId }, signal())).alerts).toBeUndefined()
    await service.takeOver("a", pageId)
    const manual = { type: () => "alert", message: () => "Visible", accept }
    page.emit("dialog", manual)
    expect(accept).toHaveBeenCalledOnce()
    expect((await service.preview("a", pageId)).dialogPending).toBe(true)
    page.emit("dialogclosed", manual)
    await service.giveBack("a")
  })

  it("re-reads a changing snapshot once without replaying the input or retaining stale refs", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const page = context.entries[0]
    page.snapshot.mockClear().mockImplementationOnce(async () => {
      page.emit("frameattached")
      return "- button stale [ref=e1]"
    }).mockResolvedValueOnce("- button current [ref=e2]")
    const result = JSON.parse(await service.act("a", { action: "click", pageId, role: "button", name: "Go" }, signal()))
    expect(result.content).toContain("current")
    expect(result.content).not.toContain("stale")
    expect(page.click).toHaveBeenCalledOnce()
    expect(page.snapshot).toHaveBeenCalledTimes(2)
    page.snapshot.mockClear().mockImplementation(async () => {
      page.emit("framenavigated")
      return "still moving"
    })
    await expect(service.act("a", { action: "observe", pageId }, signal())).rejects.toThrow("观察期间页面已改变")
    expect(page.snapshot).toHaveBeenCalledTimes(2)
  })

  it("does not restart an observation after a takeover or for a stale cursor", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const page = context.entries[0]
    page.snapshot.mockClear()
    await expect(service.act("a", { action: "observe", pageId, cursor: "expired:3" }, signal())).rejects.toThrow("游标")
    expect(page.snapshot).not.toHaveBeenCalled()
    let takeover: Promise<void> | undefined
    page.snapshot.mockImplementationOnce(async () => {
      takeover = service.takeOver("a", pageId)
      return "old"
    })
    await expect(service.act("a", { action: "observe", pageId }, signal())).rejects.toThrow("控制权")
    await takeover
    expect(page.snapshot).toHaveBeenCalledOnce()
  })

  it("acknowledges a notice after an authorized decision and waits for the same input to finish", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const page = context.entries[0], finish = deferred()
    const second = { type: () => "alert", message: () => "Second", accept: async () => { page.emit("dialogclosed", second); finish.resolve() } }
    const first = { type: () => "confirm", message: () => "First", accept: async () => { page.emit("dialogclosed", first); page.emit("dialog", second) } }
    const run = vi.spyOn(OwnedPageAutomation.prototype, "run").mockImplementationOnce(async () => {
      page.emit("dialog", first)
      await finish.promise
      return ["done"]
    })
    try {
      expect(JSON.parse(await service.act("a", { action: "evaluate", pageId, function: "() => { confirm('First'); alert('Second'); return 'done' }" }, signal())).dialog.message).toBe("First")
      const resumed = JSON.parse(await service.act("a", { action: "dialog", pageId, accept: true }, signal()))
      expect(resumed).toMatchObject({ pageId, alerts: ["Second"] })
      expect(resumed.dialog).toBeUndefined()
      expect(run).toHaveBeenCalledOnce()
      expect(page.closed).toBe(false)
    } finally { run.mockRestore() }
  })

  it("does not replay a queued input when the previous script opens another native dialog", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const page = context.entries[0], finish = deferred()
    const first = { type: () => "confirm", message: () => "First" }
    const second = { type: () => "prompt", message: () => "Second" }
    const run = vi.spyOn(OwnedPageAutomation.prototype, "run").mockImplementationOnce(async () => {
      page.emit("dialog", first)
      await finish.promise
      return []
    })
    try {
      await service.act("a", { action: "evaluate", pageId, function: "async () => { confirm('First'); await someWork(); prompt('Second') }" }, signal())
      page.emit("dialogclosed", first)
      const clicking = service.act("a", { action: "click", pageId, role: "button", name: "Submit" }, signal())
      // Let the requested input reach the previous-operation wait.
      for (let i = 0; i < 20; i++) await Promise.resolve()
      page.emit("dialog", second)
      expect(JSON.parse(await clicking).dialog.message).toBe("Second")
      expect(page.click).not.toHaveBeenCalled()
      page.emit("dialogclosed", second)
      finish.resolve()
    } finally { finish.resolve(); run.mockRestore() }
  })

  it("does not apply the script deadline to normal browser navigation", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const page = context.entries[0], entered = deferred(), finish = deferred()
    page.goto.mockImplementationOnce(async () => { entered.resolve(); await finish.promise })
    vi.useFakeTimers()
    try {
      const result = service.act("a", { action: "navigate", pageId, url: "https://example.test" }, signal())
      await entered.promise
      await vi.advanceTimersByTimeAsync(60_000)
      expect(page.closed).toBe(false)
      finish.resolve()
      expect(JSON.parse(await result).pageId).toBe(pageId)
    } finally { vi.useRealTimers() }
  })

  it("does not clear existing input when fill omits text", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    await expect(
      service.act("a", { action: "fill", pageId, role: "textbox", name: "Name" }, signal())
    ).rejects.toThrow("fill 必须提供 text")
    expect(context.entries[0].fill).not.toHaveBeenCalled()
  })

  it.each(["new text", ""])(
    "preserves explicit fill text, including intentional clearing: %j",
    async (text) => {
      await service.act("a", { action: "fill", role: "textbox", name: "Name", text }, signal())
      expect(context.entries[0].fill).toHaveBeenCalledExactlyOnceWith(text)
    }
  )

  it("lets a peer observe, take over and return while another Bot is navigating", async () => {
    const a = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const b = JSON.parse(await service.act("b", { action: "observe" }, signal()))
    const entered = deferred(), finish = deferred()
    context.entries[0].goto.mockImplementationOnce(async () => {
      entered.resolve()
      await finish.promise
    })
    const navigation = service.act("a", {
      action: "navigate", pageId: a.pageId, url: "https://example.test/slow"
    }, signal())
    const settled = Promise.allSettled([navigation])
    await entered.promise
    try {
      expect(JSON.parse(await service.act("b", { action: "observe", pageId: b.pageId }, signal())).pageId)
        .toBe(b.pageId)
      await service.takeOver("b", b.pageId)
      expect((await service.preview("b")).control).toBe("human")
      await service.giveBack("b")
      expect((await service.preview("b")).control).toBe("bot")
      expect(context.entries[0].closed).toBe(false)
    } finally {
      finish.resolve()
      await settled
    }
    expect((await settled)[0].status).toBe("fulfilled")
    expect(context.entries[0].goto).toHaveBeenCalledTimes(1)
  })

  it("keeps same-scope actions serialized and rejects queued input after takeover", async () => {
    const a = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const entered = deferred(), finish = deferred()
    context.entries[0].goto.mockImplementationOnce(async () => {
      entered.resolve()
      await finish.promise
    })
    const navigation = service.act("a", {
      action: "navigate", pageId: a.pageId, url: "https://example.test/slow"
    }, signal())
    const navigationResult = Promise.allSettled([navigation])
    await entered.promise
    const input = service.act("a", {
      action: "fill", pageId: a.pageId, role: "textbox", name: "Name", text: "stale"
    }, signal())
    const inputResult = Promise.allSettled([input])
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(context.entries[0].fill).not.toHaveBeenCalled()
    const taking = service.takeOver("a", a.pageId)
    finish.resolve()
    expect((await navigationResult)[0].status).toBe("rejected")
    expect((await inputResult)[0].status).toBe("rejected")
    await taking
    expect(context.entries[0].fill).not.toHaveBeenCalled()
    expect((await service.preview("a")).control).toBe("human")
    await service.giveBack("a")
  })

  it("lets a ready scope take control while a different takeover waits for its input boundary", async () => {
    await service.act("a", { action: "observe" }, signal())
    await service.act("b", { action: "observe" }, signal())
    const entered = deferred(), finish = deferred()
    context.entries[0].goto.mockImplementationOnce(async () => {
      entered.resolve()
      await finish.promise
    })
    const action = service.act("a", { action: "navigate", url: "https://example.test" }, signal())
    const failed = expect(action).rejects.toThrow("控制权")
    await entered.promise
    const first = expect(service.takeOver("a")).rejects.toThrow("另一 Bot")
    try {
      expect((await service.preview("a")).control).toBe("requesting")
      expect((await service.preview("b")).control).toBe("bot")
      await service.takeOver("b")
      await first
      expect((await service.preview("b")).control).toBe("human")
      await service.giveBack("b")
    } finally {
      finish.resolve()
      await failed
    }
    expect((await service.preview("a")).control).toBe("bot")
    expect(context.entries[0].bringToFront).not.toHaveBeenCalled()
  })

  it.each(["takeover", "revoke", "delete"] as const)(
    "preserves %s admission with a full action queue without blocking another scope", async mode => {
      await service.act("a", { action: "observe" }, signal())
      await service.act("b", { action: "observe" }, signal())
      const { lock } = service as unknown as { lock: AsyncKeyedLock }
      const hold = deferred()
      const blocked = lock.withKey("scope:a", () => hold.promise)
      const queued = Promise.allSettled(Array.from({ length: 16 }, () =>
        service.act("a", { action: "fill", role: "textbox", name: "Name", text: "old" }, signal())))
      expect(lock.waitingCountForKey("scope:a")).toBe(16)
      await expect(service.act("a", { action: "observe" }, signal())).rejects.toThrow("capacity")
      const transition = mode === "takeover" ? service.takeOver("a")
        : mode === "delete" ? service.removeBot("a") : service.releaseProject("a")
      try {
        await service.removeBot("b")
        expect(context.entries[1].closed).toBe(true)
      } finally {
        hold.resolve()
        await Promise.all([blocked, transition])
      }
      expect((await queued).every(result => result.status === "rejected")).toBe(true)
      expect(context.entries[0].fill).not.toHaveBeenCalled()
      expect(context.entries[0].closed).toBe(mode !== "takeover")
      if (mode === "takeover") {
        expect((await service.preview("a")).control).toBe("human")
        await service.giveBack("a")
      }
      expect(lock.waitingCount).toBe(0)
    }
  )

  it("cleans a removed group member's pending first page before allowing a rejoined action", async () => {
    const owner = botGroupBrowserScope("room", "a")
    const engine = await launch()
    launch.mockResolvedValue(engine)
    const entered = deferred(), finish = deferred()
    vi.spyOn(engine, "createPage").mockImplementationOnce(async () => {
      const page = await context.newPage()
      entered.resolve()
      await finish.promise
      return page as unknown as Awaited<ReturnType<BotBrowserEngine["createPage"]>>
    })
    const first = service.act(owner, { action: "observe" }, signal())
    const firstResult = Promise.allSettled([first])
    await entered.promise
    const removed = service.removeGroupMember("room", "a")
    const rejoined = service.act(owner, { action: "observe" }, signal())
    finish.resolve()
    await firstResult
    await removed
    const next = JSON.parse(await rejoined)
    expect(context.entries).toHaveLength(2)
    expect(context.entries[0].closed).toBe(true)
    expect(context.entries[1].closed).toBe(false)
    expect((await service.preview(owner)).pages.map(page => page.id)).toEqual([next.pageId])
  })

  it("routes native toolbar actions through the same owner and lease, excluding browser chrome", async () => {
    const a = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const b = JSON.parse(await service.act("b", { action: "observe" }, signal()))
    await service.takeOver("a", a.pageId)
    const state = await service.preview("a")
    await toolbar!(context.entries[0], state.generation, {
      action: "navigate",
      url: "example.test/manual"
    })
    expect(context.entries[0].url()).toBe("https://example.test/manual")
    await expect(
      toolbar!(context.entries[1], state.generation, { action: "reload" })
    ).rejects.toThrow("控制权")
    await expect(
      toolbar!(context.entries[0], state.generation - 1, { action: "new" })
    ).rejects.toThrow("控制权")
    await expect(
      toolbar!(context.entries[0], state.generation, { action: "navigate", url: "file:///secret" })
    ).rejects.toThrow("HTTP")
    const engine = await launch.mock.results[0].value
    engine.isContentPage = async () => false
    await context.newPage()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect((await service.preview("a")).pages.map((page) => page.id)).toEqual([a.pageId])
    expect((await service.preview("b")).pages.map((page) => page.id)).toEqual([b.pageId])
    await toolbar!(context.entries[0], state.generation, { action: "return" })
    expect((await service.preview("a")).control).toBe("bot")
    await expect(
      toolbar!(context.entries[0], state.generation, { action: "reload" })
    ).rejects.toThrow("控制权")
  })

  it.each(["help", "manual"] as const)(
    "releases a removed member's %s lease through Host without affecting its other conversations",
    async (mode) => {
      const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
      const store = new BotStore(db)
      const errors = vi.fn()
      const cleanup: Promise<void>[] = []
      let scope = ""
      let pageId = ""
      let runSignal: AbortSignal | undefined
      const waiting = vi.fn()
      const removeGroupMemberBrowser = vi.fn((groupId: string, botId: string) => {
        const operation = service.removeGroupMember(groupId, botId)
        cleanup.push(operation)
        return operation
      })
      const runtime: BotRunPort = {
        browser: true,
        onAvailable: () => () => {},
        removeGroupMemberBrowser,
        acquire: () => ({
          release: vi.fn(),
          async execute(signal, active) {
            runSignal = signal
            await service.act(
              scope,
              mode === "help"
                ? { action: "request_help", pageId, instruction: "Synthetic member step" }
                : { action: "observe", pageId },
              signal,
              (value) => {
                waiting(value)
                active(value)
              }
            )
            return { state: "completed" }
          }
        })
      }
      const host = new LocalBotHost(store, runtime, 2, errors)
      try {
        const input = { name: "A", instructions: "", color: "#123456", modelRef: null }
        const a = host.create(input)
        const b = host.create({ ...input, name: "B" })
        let group = host.saveGroup({ name: "Removed member", memberIds: [a.id, b.id] })
        const other = host.saveGroup({ name: "Other room", memberIds: [a.id, b.id] })
        scope = botGroupBrowserScope(group.id, a.id)
        pageId = JSON.parse(await service.act(scope, { action: "observe" }, signal())).pageId
        for (const owner of [
          a.id,
          botGroupBrowserScope(other.id, a.id),
          `work-synthetic--${a.id}`
        ])
          await service.act(owner, { action: "navigate", url: "https://example.test/" }, signal())
        if (mode === "manual") await service.takeOver(scope, pageId)
        host.sendGroup({
          groupId: group.id,
          requestId: "member-help",
          text: "Synthetic step",
          targetBotIds: [a.id]
        })
        await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(true))
        group = host.saveGroup({ name: "Renamed", memberIds: [b.id, a.id] }, group)
        expect(removeGroupMemberBrowser).not.toHaveBeenCalled()
        expect(runSignal?.aborted).toBe(false)
        group = host.saveGroup({ name: group.name, memberIds: [b.id] }, group)
        expect(runSignal?.aborted).toBe(true)
        expect(removeGroupMemberBrowser).toHaveBeenCalledExactlyOnceWith(group.id, a.id)
        expect(() => host.browserScope(scope)).toThrow("离开")
        // Start the remaining member's claim immediately, before old page cleanup settles.
        const remaining = botGroupBrowserScope(group.id, b.id)
        await service.takeOver(host.browserScope(remaining))
        await Promise.all(cleanup)
        await vi.waitFor(() => expect(host.hasActiveRuns()).toBe(false))
        expect(store.recentTasks().find((task) => task.origin.kind === "group")?.state).toBe(
          "cancelled"
        )
        expect((await service.preview(remaining)).control).toBe("human")
        expect((await service.preview(scope)).pages).toEqual([])
        expect(context.entries.slice(0, 4).map((page) => page.closed)).toEqual([
          true, false, false, false
        ])
        await service.giveBack(remaining)
        group = host.saveGroup({ name: group.name, memberIds: [a.id, b.id] }, group)
        const rejoined = JSON.parse(
          await service.act(host.browserScope(scope), { action: "observe" }, signal())
        )
        expect(rejoined.pageId).not.toBe(pageId)
        await service.takeOver(scope, rejoined.pageId)
        expect((await service.preview(scope)).control).toBe("human")
        await service.giveBack(scope)
        expect(errors).not.toHaveBeenCalled()
      } finally {
        await host.stop()
        db.close()
      }
    }
  )

  it("hides a revoked lease before the next takeover without blocking on native close", async () => {
    await service.takeOver("a")
    const engine = await launch.mock.results[0].value as BotBrowserEngine
    const hide = vi.spyOn(engine, "hide")
    const entered = deferred(), finish = deferred()
    const old = context.entries[0]
    const close = old.close.bind(old)
    old.close = async () => {
      entered.resolve()
      await finish.promise
      await close()
    }
    const removing = service.removeBot("a")
    try {
      await entered.promise
      await service.takeOver("b")
      expect(hide).toHaveBeenCalledBefore(context.entries[1].bringToFront)
      expect(old.closed).toBe(false)
      expect((await service.preview("b")).control).toBe("human")
    } finally {
      finish.resolve()
      await removing
    }
    expect((await service.preview("b")).control).toBe("human")
    await service.giveBack("b")
  })

  it("does not let delayed old-page close events revoke a quickly rejoined member's lease", async () => {
    const scope = "group-room--a"
    await service.act(scope, { action: "observe" }, signal())
    await service.takeOver(scope)
    const entered = deferred()
    const finish = deferred()
    const old = context.entries[0]
    const close = old.close.bind(old)
    old.close = async () => {
      entered.resolve()
      await finish.promise
      await close()
    }
    const removing = service.removeGroupMember("room", "a")
    await entered.promise
    const rejoining = service.takeOver(scope)
    finish.resolve()
    await Promise.all([removing, rejoining])
    const current = await service.preview(scope)
    expect(current.control).toBe("human")
    expect(current.pages).toHaveLength(1)
    expect(old.closed).toBe(true)
    expect(context.entries[1].closed).toBe(false)
    await service.giveBack(scope, current.generation)
  })

  it.each(["first close", "retry"] as const)("allows rejoin while a revoked page stalls on its %s", async phase => {
    const scope = botGroupBrowserScope("room", "a")
    await service.takeOver(scope)
    const old = context.entries[0], finish = deferred()
    const close = vi.spyOn(old, "close")
    if (phase === "retry") close.mockRejectedValueOnce(new Error("initial failure"))
    close.mockReturnValueOnce(finish.promise)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const remove = () => service.removeGroupMember("room", "a")
      if (phase === "retry") {
        await expect(remove()).rejects.toThrow("initial failure")
        await service.takeOver(scope)
        await vi.advanceTimersByTimeAsync(1_000)
        expect(close).toHaveBeenCalledTimes(2)
      }
      const removing = Promise.allSettled([remove()])
      await vi.advanceTimersByTimeAsync(0)
      const taking = Promise.allSettled([service.takeOver(scope)])
      await vi.advanceTimersByTimeAsync(0)
      const current = await service.preview(scope)
      expect(current.control).toBe("human")
      expect(await taking).toMatchObject([{ status: "fulfilled" }])
      expect(current.pages).toHaveLength(1)
      expect(context.entries.at(-1)!.closed).toBe(false)
      if (phase === "retry") expect(context.entries[1].closed).toBe(true)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await removing).toMatchObject([{ status: "rejected", reason: { message: expect.stringContaining("关闭超时") } }])
      await vi.advanceTimersByTimeAsync(60_000)
      expect(close).toHaveBeenCalledTimes(phase === "retry" ? 2 : 1)
      close.mockRestore()
      await old.close()
      finish.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(await service.preview(scope)).toMatchObject({ control: "human", pageId: current.pageId, generation: current.generation })
      await service.giveBack(scope, current.generation)
    } finally {
      finish.resolve()
      close.mockRestore()
      vi.useRealTimers()
    }
  })

  it("confirms deletion only after a stalled close is resolved by the engine for the exact revoked page", async () => {
    const scope = "work-stalled--a"
    await service.takeOver(scope)
    const engine = await launch.mock.results[0].value as BotBrowserEngine
    const old = context.entries[0], finish = deferred()
    vi.spyOn(old, "close").mockReturnValueOnce(finish.promise)
    engine.destroyRevokedPage = vi.fn(() => true)
    const deleted = vi.fn()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const removing = service.removeBot(scope).then(deleted)
      await service.takeOver("peer")
      await vi.advanceTimersByTimeAsync(4_999)
      expect(deleted).not.toHaveBeenCalled()
      expect(service.hasOpenPages(scope)).toBe(true)
      await vi.advanceTimersByTimeAsync(1)
      expect(engine.destroyRevokedPage).toHaveBeenCalledExactlyOnceWith(old)
      await removing
      expect(service.hasOpenPages(scope)).toBe(false)
      expect((await service.preview("peer")).control).toBe("human")
      expect(context.entries[1].closed).toBe(false)
    } finally {
      finish.resolve()
      vi.useRealTimers()
    }
  })

  it("cleans a cancelled in-flight creation before allowing a new member page and rejects its late popup", async () => {
    const engine = await launch()
    launch.mockResolvedValue(engine)
    const entered = deferred()
    const finish = deferred()
    const create = engine.createPage
    engine.createPage = async () => {
      entered.resolve()
      await finish.promise
      return create()
    }
    const controller = new AbortController()
    const creating = service.act("group-room--a", { action: "observe" }, controller.signal)
    const rejected = expect(creating).rejects.toThrow("removed member")
    await entered.promise
    controller.abort(new Error("removed member"))
    const removing = service.removeGroupMember("room", "a")
    finish.resolve()
    await rejected
    await removing
    expect(context.entries[0].closed).toBe(true)
    await service.takeOver("b")
    const popup = new TestPage()
    popup.opener = async () => context.entries[0]
    context.entries[0].emit("popup", popup)
    context.emit("page", popup)
    await vi.waitFor(() => expect(popup.closed).toBe(true))
    expect((await service.preview("b")).pages).toHaveLength(1)
    expect((await service.preview("b")).control).toBe("human")
    await service.giveBack("b")
    await service.act("group-room--a", { action: "observe" }, signal())
    expect((await service.preview("group-room--a")).pages).toHaveLength(1)
  })

  it("rejects a queued old takeover before page creation and preserves another scope's new claim", async () => {
    const peer = JSON.parse(await service.act("peer", { action: "observe" }, signal()))
    const entered = deferred()
    const finish = deferred()
    context.entries[0].snapshot.mockImplementationOnce(async () => {
      entered.resolve()
      await finish.promise
      return "- heading Peer"
    })
    const observing = service.act("peer", { action: "observe", pageId: peer.pageId }, signal())
    const observed = Promise.allSettled([observing])
    await entered.promise
    const stale = service.takeOver("group-room--a")
    const rejected = expect(stale).rejects.toThrow("控制权已改变")
    const removing = service.removeGroupMember("room", "a")
    const current = service.takeOver("b")
    const waiting = vi.fn()
    let outcome = "pending"
    const pending = service.act("b", { action: "observe" }, signal(), waiting).then(
      (result) => {
        outcome = "resolved"
        return { result }
      },
      (error: unknown) => {
        outcome = "rejected"
        return { error }
      }
    )
    expect(waiting).toHaveBeenCalledExactlyOnceWith(true)
    finish.resolve()
    await Promise.all([observed, rejected, removing, current])
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(context.entries).toHaveLength(2)
    expect((await service.preview("group-room--a")).pages).toEqual([])
    expect((await service.preview("b")).control).toBe("human")
    expect(outcome).toBe("pending")
    expect(waiting).toHaveBeenCalledExactlyOnceWith(true)
    await service.giveBack("b")
    const returned = await pending
    expect(returned).not.toHaveProperty("error")
    if (!("result" in returned)) throw returned.error
    expect(JSON.parse(returned.result)).toMatchObject({
      control: "bot",
      content: '- textbox "Name"'
    })
    expect(waiting.mock.calls).toEqual([[true], [false]])
  })

  it("releases and wakes observation when the current claim's show fails", async () => {
    const engine = await launch()
    launch.mockResolvedValue(engine)
    const entered = deferred()
    const finish = deferred()
    const show = engine.show
    engine.show = async () => {
      entered.resolve()
      await finish.promise
      throw new Error("Synthetic current show failure")
    }
    const taking = service.takeOver("b")
    const rejected = expect(taking).rejects.toThrow("Synthetic current show failure")
    await entered.promise
    const waiting = vi.fn()
    const observing = service.act("b", { action: "observe" }, signal(), waiting)
    expect(waiting).toHaveBeenCalledExactlyOnceWith(true)
    finish.resolve()
    await rejected
    expect(JSON.parse(await observing)).toMatchObject({
      control: "bot",
      content: '- textbox "Name"'
    })
    expect(waiting.mock.calls).toEqual([[true], [false]])
    expect((await service.preview("b")).control).toBe("bot")
    engine.show = show
    await service.takeOver("b")
    expect((await service.preview("b")).control).toBe("human")
    await service.giveBack("b")
  })

  it("does not let a removed member's delayed return wake or invalidate a newer help request", async () => {
    const engine = await launch()
    launch.mockResolvedValue(engine)
    await service.takeOver("group-room--a")
    const entered = deferred()
    const finish = deferred()
    engine.hide = async () => {
      entered.resolve()
      await finish.promise
    }
    const returning = service.giveBack("group-room--a")
    await entered.promise
    const removing = service.removeGroupMember("room", "a")
    const taking = service.takeOver("b")
    finish.resolve()
    await Promise.all([returning, removing, taking])
    const current = await service.preview("b")
    expect(current.control).toBe("human")
    const waiting = vi.fn()
    const action = service.act("b", { action: "observe", pageId: current.pageId! }, signal(), waiting)
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(true))
    expect(waiting).not.toHaveBeenCalledWith(false)
    engine.hide = async () => {}
    await service.giveBack("b", current.generation)
    expect(JSON.parse(await action).control).toBe("bot")
  })

  it("keeps a peer's in-flight observation valid when releasing the removed member's human lease", async () => {
    await service.takeOver("group-room--a")
    const entered = deferred()
    const finish = deferred()
    const peer = JSON.parse(await service.act("peer", { action: "observe" }, signal()))
    context.entries[1].snapshot.mockImplementationOnce(async () => {
      entered.resolve()
      await finish.promise
      return '- heading "Peer result"'
    })
    const observing = service.act("peer", { action: "observe", pageId: peer.pageId }, signal())
    await entered.promise
    const removing = service.removeGroupMember("room", "a")
    finish.resolve()
    expect(JSON.parse(await observing).content).toBe('- heading "Peer result"')
    await removing
    expect(context.entries[1].closed).toBe(false)
    expect((await service.preview("peer")).pageId).toBe(peer.pageId)
  })

  it("isolates a failed native close and supports immediate explicit cleanup retry", async () => {
    await service.takeOver("group-room--a")
    vi.spyOn(context.entries[0], "close").mockRejectedValueOnce(new Error("Synthetic close failure"))
    await expect(service.removeGroupMember("room", "a")).rejects.toThrow("Synthetic close failure")
    expect((await service.preview("group-room--a")).control).toBe("bot")
    expect((await service.preview("group-room--a")).pages).toHaveLength(0)
    await service.removeGroupMember("room", "a")
    expect(context.entries[0].closed).toBe(true)
    await service.takeOver("group-room--a")
    expect((await service.preview("group-room--a")).control).toBe("human")
    expect(context.entries[1].closed).toBe(false)
    await service.giveBack("group-room--a")
  })

  it("retries only the revoked page after rejoin, without exposing it to navigation, control or page limits", async () => {
    const scope = botGroupBrowserScope("room", "a")
    const { pageId } = JSON.parse(await service.act(scope, { action: "observe" }, signal()))
    await service.act(scope, { action: "navigate", url: "https://example.test/other", newTab: true }, signal())
    await service.takeOver(scope, pageId)
    const [old, other] = context.entries
    const close = vi.spyOn(old, "close").mockRejectedValueOnce(new Error("close failed"))
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      await expect(service.removeGroupMember("room", "a")).rejects.toThrow("close failed")
      expect(other.closed).toBe(true)
      expect(service.hasOpenPages(scope)).toBe(false)
      expect(await service.preview(scope)).toMatchObject({ pages: [], pageId: null, control: "bot" })
      const next = JSON.parse(await service.act(scope, { action: "observe" }, signal()))
      expect(next.pageId).not.toBe(pageId)
      const navigate = { action: "navigate" as const, url: "https://example.test/new" }
      expect(JSON.parse(await service.act(scope, navigate, signal())).pageId).toBe(next.pageId)
      expect(old.goto).not.toHaveBeenCalled()
      await expect(service.act(scope, { action: "close", pageId }, signal())).rejects.toThrow("已关闭")
      for (let index = 1; index < 6; index++)
        await service.act(scope, { ...navigate, newTab: true }, signal())
      await expect(service.act(scope, { ...navigate, newTab: true }, signal())).rejects.toThrow("上限")
      await service.takeOver(scope)
      const lease = await service.preview(scope)
      expect(lease.pageId).toBe(next.pageId)
      expect(lease.pages).toHaveLength(6)
      await expect(service.operateAsHuman(scope, { action: "reload", pageId }, lease.generation)).rejects.toThrow("已关闭")
      await expect(toolbar!(old, lease.generation, { action: "return" })).rejects.toThrow("控制权")
      const popup = new TestPage(), cancel = vi.fn(async () => {}), dismiss = vi.fn(async () => {})
      old.emit("popup", popup)
      old.emit("download", { cancel })
      old.emit("dialog", { type: () => "confirm", message: () => "Old", dismiss })
      expect(popup.closed).toBe(true)
      expect(cancel).toHaveBeenCalledOnce()
      expect(dismiss).toHaveBeenCalledOnce()
      expect((await service.preview(scope)).dialogPending).toBe(false)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(close).toHaveBeenCalledTimes(2)
      expect(old.closed).toBe(true)
      expect(context.entries.slice(2).every(page => !page.closed)).toBe(true)
      expect(await service.preview(scope)).toMatchObject({ pageId: next.pageId, control: "human", generation: lease.generation })
      await service.giveBack(scope, lease.generation)
    } finally {
      vi.useRealTimers()
    }
  })

  it("counts revoked native pages toward the global limit until their exact close succeeds", async () => {
    const scope = botGroupBrowserScope("room", "a")
    await service.act(scope, { action: "observe" }, signal())
    const close = vi.spyOn(context.entries[0], "close").mockRejectedValue(new Error("still open"))
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      await expect(service.removeGroupMember("room", "a")).rejects.toThrow("still open")
      await Promise.all(Array.from({ length: 23 }, (_, i) => service.act(`other-${i}`, { action: "observe" }, signal())))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(close.mock.calls.length).toBeGreaterThan(1)
      await expect(service.act(scope, { action: "observe" }, signal())).rejects.toThrow("24")
      close.mockRestore()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(context.entries[0].closed).toBe(true)
      await service.act(scope, { action: "observe" }, signal())
      expect(context.entries.filter(page => !page.closed)).toHaveLength(24)
    } finally {
      close.mockRestore()
      vi.useRealTimers()
    }
  })

  it("cleans revoked uploads when quitting before a close retry even without a native close event", async () => {
    service = new BotBrowserService(launch, () => directory)
    const scope = botGroupBrowserScope("room", "a")
    await service.act(scope, { action: "observe" }, signal())
    const file = join(directory, "upload.txt")
    writeFileSync(file, "original")
    await service.act(scope, { action: "upload", name: "Upload", fileId: file }, signal())
    const old = context.entries[0]
    const snapshot = expectUploadSnapshot(old, file)
    const close = vi.spyOn(old, "close").mockRejectedValueOnce(new Error("close failed"))
    const engine = await launch.mock.results[0].value as BotBrowserEngine
    vi.spyOn(engine, "close").mockResolvedValue(undefined)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      await expect(service.removeGroupMember("room", "a")).rejects.toThrow("close failed")
      expect(existsSync(snapshot)).toBe(true)
      await service.close()
      expect(existsSync(snapshot)).toBe(false)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(close).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it("publishes a downloaded file only after saving its complete contents", async () => {
    service = new BotBrowserService(launch, () => directory)
    const admitted = vi.fn()
    const owner = new AbortController()
    await service.act("a", { action: "observe" }, owner.signal, undefined, (operation, downloadSignal) => {
      admitted(downloadSignal?.aborted)
      return operation()
    })
    const entered = deferred()
    const finish = deferred()
    const deleted = deferred()
    const download = {
      suggestedFilename: () => "complete.csv",
      saveAs: vi.fn(async (path: string) => {
        writeFileSync(path, "partial")
        entered.resolve()
        await finish.promise
        writeFileSync(path, "id,amount\n1,14.25\n2,-2.75\n")
      }),
      cancel: vi.fn(async () => {}),
      delete: vi.fn(async () => deleted.resolve())
    }
    context.entries[0].emit("download", download)
    try {
      await entered.promise
      const saving = JSON.parse(await service.act("a", { action: "observe" }, signal()))
        .downloads[0]
      expect(saving.state).toBe("saving")
      expect(existsSync(join(directory, saving.file))).toBe(false)
      expect(admitted).not.toHaveBeenCalled()
      owner.abort()
      finish.resolve()
      await deleted.promise
      expect(admitted).toHaveBeenCalledExactlyOnceWith(false)
      const saved = JSON.parse(await service.act("a", { action: "observe" }, signal())).downloads[0]
      expect(saved).toEqual({ file: saving.file, state: "saved" })
      expect(readFileSync(join(directory, saved.file), "utf8")).toBe(
        "id,amount\n1,14.25\n2,-2.75\n"
      )
      expect(
        readdirSync(join(directory, "downloads")).filter((name) => name.endsWith(".part"))
      ).toEqual([])
      expect(download.saveAs).toHaveBeenCalledTimes(1)
      expect(download.delete).toHaveBeenCalledTimes(1)
    } finally {
      finish.resolve()
      await deleted.promise
    }
  })

  it.each(["save failure", "oversize", "existing peer file"])(
    "cleans a %s without deleting another file at the intended destination",
    async (failure) => {
      service = new BotBrowserService(launch, () => directory)
      await service.act("a", { action: "observe" }, signal())
      const entered = deferred()
      const finish = deferred()
      const deleted = deferred()
      const download = {
        suggestedFilename: () => "failed.csv",
        saveAs: vi.fn(async (path: string) => {
          writeFileSync(path, "partial")
          entered.resolve()
          await finish.promise
          if (failure === "save failure") throw new Error("Synthetic save failure")
          // A sparse file exercises the limit without allocating a 100 MiB buffer.
          if (failure === "oversize") truncateSync(path, 100 * 1024 * 1024 + 1)
        }),
        cancel: vi.fn(async () => {}),
        delete: vi.fn(async () => deleted.resolve())
      }
      context.entries[0].emit("download", download)
      try {
        await entered.promise
        const saving = JSON.parse(await service.act("a", { action: "observe" }, signal()))
          .downloads[0]
        const otherFile = join(directory, saving.file)
        // The in-flight download is still in private storage. Only the peer writes here.
        expect(existsSync(join(directory, "downloads"))).toBe(false)
        mkdirSync(join(directory, "downloads"))
        writeFileSync(otherFile, "existing peer result")
        finish.resolve()
        await deleted.promise
        const failed = JSON.parse(await service.act("a", { action: "observe" }, signal()))
          .downloads[0]
        expect(failed).toEqual({ file: saving.file, state: "failed" })
        expect(readFileSync(otherFile, "utf8")).toBe("existing peer result")
        expect(readdirSync(join(directory, "downloads"))).toEqual([saving.file.split("/").at(-1)])
        expect(download.delete).toHaveBeenCalledTimes(1)
      } finally {
        finish.resolve()
        await deleted.promise
      }
    }
  )

  it("keeps preview metadata from blocking dialog handling on the same browser queue", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const page = context.entries[0]
    let releaseTitle!: (title: string) => void
    page.title = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          releaseTitle = resolve
        })
    )
    let finishInput!: () => void
    const accept = vi.fn(async () => finishInput())
    page.click.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishInput = resolve
          page.emit("dialog", { type: () => "confirm", message: () => "Synthetic", accept })
        })
    )
    try {
      const opened = JSON.parse(
        await service.act("a", { action: "click", pageId, role: "button", name: "Open" }, signal())
      )
      expect(opened.dialog.type).toBe("confirm")
      const engine = (await launch.mock.results[0].value) as BotBrowserEngine
      const capture = vi.spyOn(engine, "capturePage")
      let preview: Awaited<ReturnType<BotBrowserService["preview"]>> | undefined
      const pending = service.preview("a", pageId).then((value) => {
        preview = value
      })
      await vi.waitFor(() => expect(preview).toBeDefined(), { timeout: 300 })
      await pending
      expect(preview!.pages).toEqual([
        { id: pageId, url: "about:blank", title: "Test page", canGoBack: false, canGoForward: false }
      ])
      expect(preview!.dialogPending).toBe(true)
      expect(page.title).not.toHaveBeenCalled()
      expect(capture).not.toHaveBeenCalled()
      const handled = JSON.parse(
        await service.act("a", { action: "dialog", pageId, accept: true }, signal())
      )
      expect(handled.dialog).toBeUndefined()
      expect(accept).toHaveBeenCalledTimes(1)
      expect(page.click).toHaveBeenCalledTimes(1)
      const resumed = await service.preview("a", pageId)
      expect(resumed.dialogPending).toBe(false)
      expect(resumed.image).toBeTruthy()
    } finally {
      releaseTitle?.("Test page")
      finishInput?.()
    }
  })
  it("does not let a slow preview block takeover or return a deleted page's late frame", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const finish = deferred()
    const engine = (await launch.mock.results[0].value) as BotBrowserEngine
    const capture = vi.spyOn(engine, "capturePage").mockImplementationOnce(async () => {
      await finish.promise
      return Buffer.from("late frame")
    })
    const preview = service.preview("a", pageId)
    let takeover: Promise<void> | undefined
    try {
      await vi.waitFor(() => expect(capture).toHaveBeenCalled())
      const shown = context.entries[0].bringToFront
      takeover = service.takeOver("a", pageId)
      void takeover.catch(() => {})
      await vi.waitFor(() => expect(shown).toHaveBeenCalled(), { timeout: 300 })
      await takeover
      await context.entries[0].close()
    } finally {
      finish.resolve()
      await takeover?.catch(() => {})
    }
    const result = await preview
    expect(result.image).toBeNull()
    expect(result.pageId).toBeNull()
    expect(result.pages).toEqual([])
  })

  it("returns current control and history metadata when capture fails, then recovers on the same page", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const page = context.entries[0]
    await service.takeOver("a", pageId)
    const lease = await service.preview("a", pageId)
    const engine = (await launch.mock.results[0].value) as BotBrowserEngine
    engine.getPageState = vi.fn(async () => ({
      title: "Native history",
      canGoBack: true,
      canGoForward: false
    }))
    const screenshot = vi.spyOn(page, "screenshot").mockRejectedValue(new Error("fonts never ready"))
    const capture = vi.spyOn(engine, "capturePage").mockRejectedValueOnce(new Error("capture failed"))
    const failed = await service.preview("a", pageId)
    expect(failed).toMatchObject({
      pageId,
      image: null,
      captureError: "暂时无法获取浏览器画面，请刷新重试",
      control: "human",
      generation: lease.generation,
      pages: [{ id: pageId, title: "Native history", canGoBack: true, canGoForward: false }]
    })
    expect(page.isClosed()).toBe(false)
    await service.giveBack("a", failed.generation)
    const recovered = await service.preview("a", pageId)
    expect(recovered.control).toBe("bot")
    expect(recovered.pageId).toBe(pageId)
    expect(recovered.image).toBeTruthy()
    expect(recovered.captureError).toBeUndefined()
    page.emit("dialog", { type: () => "confirm", message: () => "Synthetic" })
    expect(await service.preview("a", pageId)).toMatchObject({
      image: null,
      dialogPending: true
    })
    expect((await service.preview("a", pageId)).captureError).toBeUndefined()
    expect(capture).toHaveBeenCalledTimes(2)
    expect(capture).toHaveBeenLastCalledWith(page)
    expect(screenshot).not.toHaveBeenCalled()
    await page.close()
    expect(await service.preview("a")).toMatchObject({ pages: [], image: null })
    expect((await service.preview("a")).captureError).toBeUndefined()
  })

  it.each([false, true])(
    "retains the last shown page after return and default preview reentry (help=%s)",
    async (help) => {
      const first = JSON.parse(await service.act("a", { action: "observe" }, signal()))
      const second = JSON.parse(
        await service.act(
          "a",
          { action: "navigate", newTab: true, url: "https://example.test/B" },
          signal()
        )
      )
      const waiting = vi.fn()
      let resumed: Promise<string> | undefined
      if (help) {
        resumed = service.act(
          "a",
          { action: "request_help", pageId: second.pageId, instruction: "Inspect B" },
          signal(),
          waiting
        )
        await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(true))
        expect(context.entries[1].bringToFront).not.toHaveBeenCalled()
      }
      await service.takeOver("a", second.pageId)
      try {
        const before = await service.preview("a")
        expect(before.pageId).toBe(second.pageId)
        await service.giveBack("a", before.generation)
        if (resumed) expect(JSON.parse(await resumed).pageId).toBe(second.pageId)
        for (let reentry = 0; reentry < 2; reentry++)
          expect(await service.preview("a")).toMatchObject({
            pageId: second.pageId,
            control: "bot",
            pages: [{ id: first.pageId }, { id: second.pageId }]
          })
        // UI selection does not retarget a model call that omitted pageId.
        expect(JSON.parse(await service.act("a", { action: "observe" }, signal())).pageId).toBe(
          first.pageId
        )
        expect(context.entries[1].bringToFront).toHaveBeenCalledOnce()
      } finally {
        if ((await service.preview("a")).control === "human") await service.giveBack("a")
        await resumed
      }
    }
  )

  it("keeps the original default until a page is selected and remembers each owner's choice", async () => {
    const first = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const second = JSON.parse(
      await service.act(
        "a",
        { action: "navigate", newTab: true, url: "https://example.test/B" },
        signal()
      )
    )
    const peer = JSON.parse(await service.act("b", { action: "observe" }, signal()))
    expect((await service.preview("a")).pageId).toBe(first.pageId)
    await service.preview("a", second.pageId)
    expect((await service.preview("b")).pageId).toBe(peer.pageId)
    expect((await service.preview("a")).pageId).toBe(second.pageId)
    await service.takeOver("a")
    expect(context.entries[0].bringToFront).not.toHaveBeenCalled()
    expect(context.entries[1].bringToFront).toHaveBeenCalledOnce()
    await service.giveBack("a")
    expect((await service.preview("b")).pageId).toBe(peer.pageId)
    expect((await service.preview("a")).pages.map((page) => page.id)).toEqual([
      first.pageId,
      second.pageId
    ])
  })

  it("does not replace the remembered page with a missing or foreign explicit target", async () => {
    await service.act("a", { action: "observe" }, signal())
    const second = JSON.parse(
      await service.act(
        "a",
        { action: "navigate", newTab: true, url: "https://example.test/B" },
        signal()
      )
    )
    const peer = JSON.parse(await service.act("b", { action: "observe" }, signal()))
    await service.preview("a", second.pageId)
    expect(await service.preview("a", "missing")).toMatchObject({ pageId: null, image: null })
    await expect(service.preview("a", peer.pageId)).rejects.toThrow("不属于")
    await expect(service.takeOver("a", "missing")).rejects.toThrow("已关闭")
    expect((await service.preview("a")).pageId).toBe(second.pageId)
    expect(context.entries.every((page) => !page.closed)).toBe(true)
  })

  it.each([false, true])(
    "keeps the last successful view when showing another page fails (active=%s)",
    async (active) => {
      const first = JSON.parse(await service.act("a", { action: "observe" }, signal()))
      const second = JSON.parse(
        await service.act(
          "a",
          { action: "navigate", newTab: true, url: "https://example.test/B" },
          signal()
        )
      )
      await service.preview("a", first.pageId)
      if (active) await service.takeOver("a", first.pageId)
      const engine = (await launch.mock.results[0].value) as BotBrowserEngine
      vi.spyOn(engine, "show").mockRejectedValueOnce(new Error("Synthetic show failure"))
      await expect(service.takeOver("a", second.pageId)).rejects.toThrow("Synthetic show failure")
      expect((await service.preview("a")).pageId).toBe(first.pageId)
      if (active) await service.giveBack("a")
      expect((await service.preview("a")).pageId).toBe(first.pageId)
    }
  )

  it("retries the selected page after capture failure instead of returning to the first page", async () => {
    await service.act("a", { action: "observe" }, signal())
    const second = JSON.parse(
      await service.act(
        "a",
        { action: "navigate", newTab: true, url: "https://example.test/B" },
        signal()
      )
    )
    const engine = (await launch.mock.results[0].value) as BotBrowserEngine
    const capture = vi
      .spyOn(engine, "capturePage")
      .mockRejectedValueOnce(new Error("Synthetic capture failure"))
    expect(await service.preview("a", second.pageId)).toMatchObject({
      pageId: second.pageId,
      image: null,
      captureError: "暂时无法获取浏览器画面，请刷新重试"
    })
    expect(await service.preview("a")).toMatchObject({ pageId: second.pageId, control: "bot" })
    expect(capture).toHaveBeenLastCalledWith(context.entries[1])
    expect(context.entries.every((page) => !page.closed)).toBe(true)
  })

  it("forgets a closed viewed page and retains a successfully opened human tab after return", async () => {
    const first = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const second = JSON.parse(
      await service.act(
        "a",
        { action: "navigate", newTab: true, url: "https://example.test/B" },
        signal()
      )
    )
    const peer = JSON.parse(await service.act("b", { action: "observe" }, signal()))
    await service.preview("a", second.pageId)
    await service.act("a", { action: "close", pageId: second.pageId }, signal())
    expect((await service.preview("a")).pageId).toBe(first.pageId)
    await service.takeOver("a")
    const lease = await service.preview("a")
    const next = await service.operateAsHuman("a", { action: "new" }, lease.generation)
    await service.giveBack("a", lease.generation)
    expect((await service.preview("a")).pageId).toBe(next)
    await service.act("a", { action: "close", pageId: next! }, signal())
    expect((await service.preview("a")).pageId).toBe(first.pageId)
    expect((await service.preview("b")).pageId).toBe(peer.pageId)
    expect(context.entries).toHaveLength(4)
  })

  it("keeps human navigation and tab controls on the leased owner's exact pages", async () => {
    const a = JSON.parse(
      await service.act("a", { action: "navigate", url: "https://example.test/form" }, signal())
    )
    const b = JSON.parse(await service.act("b", { action: "observe" }, signal()))
    await expect(service.operateAsHuman("a", { action: "reload", pageId: a.pageId }, 0)).rejects.toThrow(
      "控制权"
    )
    await service.takeOver("a", a.pageId)
    const lease = await service.preview("a", a.pageId)
    await expect(
      service.operateAsHuman("a", { action: "reload", pageId: b.pageId }, lease.generation)
    ).rejects.toThrow("不属于")
    await expect(
      service.operateAsHuman("a", { action: "reload", pageId: "missing" }, lease.generation)
    ).rejects.toThrow("已关闭")
    await expect(
      service.operateAsHuman("b", { action: "close", pageId: b.pageId }, lease.generation)
    ).rejects.toThrow("控制权")
    await expect(
      service.operateAsHuman("a", { action: "new" }, lease.generation - 1)
    ).rejects.toThrow("控制权")
    const original = context.entries[0]
    for (const [action, method] of [
      ["back", original.goBack],
      ["forward", original.goForward],
      ["reload", original.reload]
    ] as const) {
      expect(await service.operateAsHuman("a", { action, pageId: a.pageId }, lease.generation)).toBe(
        a.pageId
      )
      expect(method).toHaveBeenCalledExactlyOnceWith({ waitUntil: "domcontentloaded" })
    }
    const next = await service.operateAsHuman("a", { action: "new" }, lease.generation)
    expect(next).toBeTruthy()
    expect(next).not.toBe(a.pageId)
    expect(context.entries).toHaveLength(3)
    expect(context.entries[2].bringToFront).toHaveBeenCalledOnce()
    expect((await service.preview("a", next!)).generation).toBe(lease.generation)
    expect((await service.preview("a")).pageId).toBe(next)
    expect(await service.operateAsHuman("a", { action: "close", pageId: a.pageId }, lease.generation)).toBe(
      next
    )
    expect(original.isClosed()).toBe(true)
    expect(context.entries[1].isClosed()).toBe(false)
    expect(context.entries[2].bringToFront).toHaveBeenCalledTimes(2)
    expect((await service.preview("a")).pageId).toBe(next)
    expect(await service.operateAsHuman("a", { action: "close", pageId: next! }, lease.generation)).toBeNull()
    expect((await service.preview("a")).pages).toEqual([])
    expect((await service.preview("b")).pages.map((page) => page.id)).toEqual([b.pageId])
    expect((await service.preview("a")).control).toBe("bot")
    expect(context.entries).toHaveLength(3)
  })

  it("rechecks the human claim after a queued operation waits for the browser lock", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    await service.takeOver("a", pageId)
    const lease = await service.preview("a", pageId)
    const entered = deferred(),
      finish = deferred()
    const engine = (await launch.mock.results[0].value) as BotBrowserEngine
    vi.spyOn(engine, "capturePage").mockImplementationOnce(async () => {
      entered.resolve()
      await finish.promise
      return Buffer.from("fixture")
    })
    const preview = service.preview("a", pageId)
    await entered.promise
    const pending = service.operateAsHuman("a", { action: "reload", pageId }, lease.generation)
    const rejected = expect(pending).rejects.toThrow("控制权")
    const returned = service.giveBack("a", lease.generation)
    finish.resolve()
    await Promise.all([preview, rejected, returned])
    expect(context.entries[0].reload).not.toHaveBeenCalled()
    expect((await service.preview("a", pageId)).control).toBe("bot")
  })

  it("applies existing page capacity limits to human-created tabs", async () => {
    await service.takeOver("a")
    const lease = await service.preview("a")
    for (let index = 1; index < 6; index++)
      await service.operateAsHuman("a", { action: "new" }, lease.generation)
    await expect(service.operateAsHuman("a", { action: "new" }, lease.generation)).rejects.toThrow(
      "上限"
    )
    expect(context.entries).toHaveLength(6)
    expect(await service.preview("a")).toMatchObject({
      control: "human",
      generation: lease.generation
    })
  })

  it("returns ordinary human control on native hide without closing or replaying the page", async () => {
    const { pageId } = JSON.parse(
      await service.act("a", { action: "navigate", url: "https://example.test/form" }, signal())
    )
    await service.takeOver("a", pageId)
    const lease = await service.preview("a", pageId)
    const waiting = vi.fn()
    const pending = service.act(
      "a",
      { action: "fill", pageId, role: "textbox", name: "Name", text: "must not replay" },
      signal(),
      waiting
    )
    hidden!(context.entries[0], lease.generation)
    const returned = JSON.parse(await pending)
    expect(returned).toMatchObject({ pageId, url: "https://example.test/form", control: "bot" })
    expect(context.entries[0].isClosed()).toBe(false)
    expect(context.entries[0].fill).not.toHaveBeenCalled()
    expect(context.entries[0].goto).toHaveBeenCalledOnce()
    expect(waiting.mock.calls).toEqual([[true], [false]])
    expect(context.entries).toHaveLength(1)
  })

  it("handles native hide before show completes without leaving the takeover waiting", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const engine = (await launch.mock.results[0].value) as BotBrowserEngine
    engine.show = vi.fn(async (page, generation) => {
      hidden!(page as unknown as TestPage, generation!)
    })
    await service.takeOver("a", pageId)
    await vi.waitFor(async () => expect((await service.preview("a", pageId)).control).toBe("bot"))
    expect(context.entries[0].isClosed()).toBe(false)
    expect((await service.preview("a", pageId)).generation).toBe(2)
    await service.takeOver("a", pageId, "Confirm the form")
    expect(await service.preview("a", pageId)).toMatchObject({
      control: "human",
      helpInstruction: "Confirm the form"
    })
  })

  it("does not repeat a return when native hide arrives during an existing giveBack", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    await service.takeOver("a", pageId)
    const lease = await service.preview("a", pageId)
    const engine = (await launch.mock.results[0].value) as BotBrowserEngine
    const entered = deferred(),
      finish = deferred()
    engine.hide = vi.fn(async () => {
      entered.resolve()
      await finish.promise
    })
    const returned = service.giveBack("a", lease.generation)
    await entered.promise
    hidden!(context.entries[0], lease.generation)
    finish.resolve()
    await returned
    expect(await service.preview("a", pageId)).toMatchObject({
      control: "bot",
      generation: lease.generation + 1
    })
    expect(engine.hide).toHaveBeenCalledOnce()
  })

  it("keeps explicit help waiting and rejects hidden events from a peer or an older lease", async () => {
    const a = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    await service.act("b", { action: "observe" }, signal())
    await service.takeOver("a", a.pageId)
    const old = await service.preview("a", a.pageId)
    await service.giveBack("a", old.generation)
    await service.takeOver("a", a.pageId)
    const current = await service.preview("a", a.pageId)
    hidden!(context.entries[0], old.generation)
    hidden!(context.entries[1], current.generation)
    expect(await service.preview("a", a.pageId)).toMatchObject({
      control: "human",
      generation: current.generation
    })
    await service.giveBack("a", current.generation)
    const waiting = vi.fn()
    let completed = false
    const notice = vi.fn()
    const help = service
      .act("a", { action: "request_help", pageId: a.pageId, instruction: "Confirm this form" }, signal(), waiting, undefined, notice)
      .then((value) => {
        completed = true
        return value
      })
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(true))
    const requested = await service.preview("a", a.pageId)
    expect(notice).toHaveBeenCalledExactlyOnceWith(true, { generation: requested.generation, instruction: "Confirm this form" })
    hidden!(context.entries[0], requested.generation)
    expect(await service.preview("a", a.pageId)).toMatchObject({
      control: "human",
      generation: requested.generation,
      helpInstruction: "Confirm this form"
    })
    expect(completed).toBe(false)
    await service.giveBack("a", requested.generation)
    expect(JSON.parse(await help).pageId).toBe(a.pageId)
    expect(notice).toHaveBeenLastCalledWith(false, { generation: requested.generation, instruction: "Confirm this form" })
    expect(context.entries[0].isClosed()).toBe(false)
    expect(context.entries).toHaveLength(2)
  })

  it("ignores a previous page hidden event from the same current human generation", async () => {
    const first = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const second = JSON.parse(
      await service.act(
        "a",
        { action: "navigate", newTab: true, url: "https://example.test/second" },
        signal()
      )
    )
    await service.takeOver("a", first.pageId)
    const generation = (await service.preview("a")).generation
    await service.takeOver("a", second.pageId)
    const waiting = vi.fn()
    let returned = false
    const pending = service
      .act("a", { action: "observe", pageId: second.pageId }, signal(), waiting)
      .then((value) => {
        returned = true
        return value
      })
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(true))
    try {
      hidden!(context.entries[0], generation)
      expect(await service.preview("a")).toMatchObject({
        control: "human",
        pageId: second.pageId,
        generation
      })
      expect(returned).toBe(false)
      hidden!(context.entries[1], generation)
      expect(JSON.parse(await pending).pageId).toBe(second.pageId)
      expect((await service.preview("a")).control).toBe("bot")
    } finally {
      if ((await service.preview("a")).control === "human") await service.giveBack("a")
      await pending
    }
  })
  it("returns the newly selected page when native hide arrives before its show reply", async () => {
    const first = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const second = JSON.parse(
      await service.act(
        "a",
        { action: "navigate", newTab: true, url: "https://example.test/second" },
        signal()
      )
    )
    await service.takeOver("a", first.pageId)
    const engine = (await launch.mock.results[0].value) as BotBrowserEngine
    engine.show = vi.fn(async (page, generation) => {
      hidden!(page as unknown as TestPage, generation!)
    })
    await service.takeOver("a", second.pageId)
    await vi.waitFor(async () => expect((await service.preview("a")).control).toBe("bot"))
    expect(context.entries[0].isClosed()).toBe(false)
    expect(context.entries[1].isClosed()).toBe(false)
  })
  it("reports the exact closed help page instead of observing a different remaining page", async () => {
    const first = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const second = JSON.parse(
      await service.act(
        "a",
        { action: "navigate", newTab: true, url: "https://example.test/help" },
        signal()
      )
    )
    const waiting = vi.fn()
    const help = service.act(
      "a",
      { action: "request_help", pageId: second.pageId, instruction: "Inspect this second page" },
      signal(),
      waiting
    )
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(true))
    const generation = (await service.preview("a")).generation
    await context.entries[1].close()
    context.entries[0].snapshot.mockClear()
    await service.giveBack("a", generation)
    const result = JSON.parse(await help)
    expect(result.closed).toBe(second.pageId)
    expect(result.pageId).toBeUndefined()
    expect(result.content).toBeUndefined()
    expect(result.pages.map((page: { id: string }) => page.id)).toEqual([first.pageId])
    expect(result.note).toContain("Do not assume the requested user action was completed")
    expect(context.entries[0].snapshot).not.toHaveBeenCalled()
  })
  it("promotes an existing manual lease to help and keeps its first instruction on native hide", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    await service.takeOver("a", pageId)
    const lease = await service.preview("a", pageId)
    const waiting = vi.fn()
    let completed = 0
    const help = (instruction: string) =>
      service.act("a", { action: "request_help", pageId, instruction }, signal(), waiting).then((value) => {
        completed++
        return value
      })
    const first = help("Confirm this exact form")
    await expect(help("A later instruction must not replace it")).rejects.toThrow("另一项浏览器协助")
    const duplicate = help("Confirm this exact form")
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledTimes(2))
    expect(await service.preview("a", pageId)).toMatchObject({
      generation: lease.generation,
      control: "human",
      helpInstruction: "Confirm this exact form"
    })
    hidden!(context.entries[0], lease.generation)
    expect(await service.preview("a", pageId)).toMatchObject({
      generation: lease.generation,
      control: "human",
      helpInstruction: "Confirm this exact form"
    })
    expect(completed).toBe(0)
    expect(context.entries[0].isClosed()).toBe(false)
    await service.giveBack("a", lease.generation)
    for (const value of await Promise.all([first, duplicate]))
      expect(JSON.parse(value).pageId).toBe(pageId)
    expect(completed).toBe(2)
    expect(context.entries).toHaveLength(1)
  })

  it("rejects help while a manual lease is being returned without changing that lease", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    await service.takeOver("a", pageId)
    const lease = await service.preview("a", pageId)
    const engine = (await launch.mock.results[0].value) as BotBrowserEngine
    const entered = deferred(),
      finish = deferred()
    engine.hide = vi.fn(async () => {
      entered.resolve()
      await finish.promise
    })
    const returned = service.giveBack("a", lease.generation)
    await entered.promise
    const waiting = vi.fn()
    await expect(
      service.act("a", { action: "request_help", pageId, instruction: "A new help request" }, signal(), waiting)
    ).rejects.toThrow("正在切换")
    expect(waiting).not.toHaveBeenCalled()
    finish.resolve()
    await returned
    expect(await service.preview("a", pageId)).toMatchObject({
      control: "bot",
      generation: lease.generation + 1
    })
    expect((await service.preview("a", pageId)).helpInstruction).toBeUndefined()
  })
  it("reports actual file controls even when the ARIA snapshot calls them buttons", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const page = context.entries[0]
    page.snapshot.mockResolvedValue('- button "合成附件"')
    const controls = [{ label: "合成附件", multiple: false, accept: ".csv", disabled: false }]
    page.fileInputs.mockResolvedValue({ controls, truncated: false })
    const observed = JSON.parse(await service.act("a", { action: "observe", pageId }, signal()))
    expect(observed.fileInputs).toEqual({ controls, truncated: false })
    expect(observed.content).toBe('- button "合成附件"')
    expect(observed.note).toContain("Native file inputs may have the ARIA role button")
    expect(page.click).not.toHaveBeenCalled()
    expect(page.setInputFiles).not.toHaveBeenCalled()
  })
  it("keeps the exact second help page when the help card previews and reopens without a target", async () => {
    const first = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const second = JSON.parse(
      await service.act(
        "a",
        { action: "navigate", newTab: true, url: "https://example.test/help" },
        signal()
      )
    )
    const waiting = vi.fn()
    const help = service.act(
      "a",
      { action: "request_help", pageId: second.pageId, instruction: "Inspect the second page" },
      signal(),
      waiting
    )
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(true))
    try {
      expect(context.entries[1].bringToFront).not.toHaveBeenCalled()
      await service.takeOver("a", second.pageId)
      expect(context.entries[1].bringToFront).toHaveBeenCalledTimes(1)
      hidden!(context.entries[1], (await service.preview("a", second.pageId)).generation)
      const cardState = await service.preview("a")
      expect(cardState.pageId).toBe(second.pageId)
      expect(cardState.pageId).not.toBe(first.pageId)
      await service.takeOver("a", cardState.pageId ?? undefined)
      expect(context.entries[0].bringToFront).not.toHaveBeenCalled()
      expect(context.entries[1].bringToFront).toHaveBeenCalledTimes(2)
    } finally {
      await service.giveBack("a")
      await help
    }
  })
  it("shows the second requested page when promoting an existing first-page manual lease to help", async () => {
    const first = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const second = JSON.parse(
      await service.act(
        "a",
        { action: "navigate", newTab: true, url: "https://example.test/help" },
        signal()
      )
    )
    await service.takeOver("a", first.pageId)
    const generation = (await service.preview("a")).generation
    const waiting = vi.fn()
    const help = service.act(
      "a",
      { action: "request_help", pageId: second.pageId, instruction: "Inspect the second page" },
      signal(),
      waiting
    )
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(true))
    try {
      expect(context.entries[1].bringToFront).toHaveBeenCalledTimes(1)
      expect(await service.preview("a")).toMatchObject({
        pageId: second.pageId,
        generation,
        helpInstruction: "Inspect the second page",
        control: "human"
      })
    } finally {
      await service.giveBack("a", generation)
      await help
    }
  })
  it("does not reopen the first page when the exact human target has closed", async () => {
    const first = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const second = JSON.parse(
      await service.act(
        "a",
        { action: "navigate", newTab: true, url: "https://example.test/help" },
        signal()
      )
    )
    await service.takeOver("a", second.pageId)
    const lease = await service.preview("a")
    await context.entries[1].close()
    expect(await service.preview("a")).toMatchObject({ pageId: null, control: "human" })
    await expect(service.takeOver("a")).rejects.toThrow("页面已关闭")
    expect(context.entries[0].bringToFront).not.toHaveBeenCalled()
    await expect(
      service.operateAsHuman("a", { action: "reload", pageId: first.pageId }, lease.generation - 1)
    ).rejects.toThrow("控制权")
    expect(context.entries[0].reload).not.toHaveBeenCalled()
    await service.takeOver("a", first.pageId)
    expect(await service.preview("a")).toMatchObject({
      pageId: first.pageId,
      generation: lease.generation
    })
    await service.giveBack("a", lease.generation)
  })
  it("preserves the original manual target and instruction if promotion cannot show the requested page", async () => {
    const first = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const second = JSON.parse(
      await service.act(
        "a",
        { action: "navigate", newTab: true, url: "https://example.test/help" },
        signal()
      )
    )
    await service.takeOver("a", first.pageId)
    const lease = await service.preview("a")
    context.entries[1].bringToFront.mockRejectedValueOnce(new Error("native focus failed"))
    await expect(
      service.act(
        "a",
        { action: "request_help", pageId: second.pageId, instruction: "Inspect the second page" },
        signal()
      )
    ).rejects.toThrow("native focus failed")
    expect(await service.preview("a")).toMatchObject({
      pageId: first.pageId,
      generation: lease.generation,
      control: "human"
    })
    expect((await service.preview("a")).helpInstruction).toBeUndefined()
    await service.giveBack("a", lease.generation)
  })
  it("reopens human control without replacing its instruction, generation or pending help", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    let entered!: () => void
    const waiting = new Promise<void>((resolve) => {
      entered = resolve
    })
    let returned = false
    const help = service
      .act("a", { action: "request_help", pageId, instruction: "手动输入" }, signal(), (active) => {
        if (active) entered()
      })
      .then(() => {
        returned = true
      })
    await waiting
    const before = await service.preview("a")
    expect(context.entries[0].bringToFront).not.toHaveBeenCalled()
    await service.takeOver("a", pageId)
    hidden!(context.entries[0], before.generation)
    await service.takeOver("a", pageId)
    const after = await service.preview("a")
    expect(after.generation).toBe(before.generation)
    expect(after.helpInstruction).toBe("手动输入")
    expect(after.control).toBe("human")
    expect(returned).toBe(false)
    expect(context.entries[0].bringToFront).toHaveBeenCalledTimes(2)
    await expect(service.takeOver("b", pageId)).rejects.toThrow("另一 Bot")
    context.entries[0].bringToFront.mockRejectedValueOnce(new Error("native focus failed"))
    await expect(service.takeOver("a", pageId)).rejects.toThrow("native focus failed")
    expect((await service.preview("a")).generation).toBe(before.generation)
    await service.giveBack("a", before.generation)
    await help
    expect(returned).toBe(true)
  })
  it("keeps the handoff pending beyond five minutes until the user returns control", async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    try {
      const { pageId } = JSON.parse(
        await service.act("a", { action: "observe" }, controller.signal)
      )
      let entered!: () => void
      const waiting = new Promise<void>((resolve) => {
        entered = resolve
      })
      let outcome = "pending"
      const help = service
        .act(
          "a",
          { action: "request_help", pageId, instruction: "确认页面" },
          controller.signal,
          (active) => {
            if (active) entered()
          }
        )
        .then(
          () => {
            outcome = "returned"
          },
          () => {
            outcome = "failed"
          }
        )
      await waiting
      const reads = context.entries[0].snapshot.mock.calls.length
      await vi.advanceTimersByTimeAsync(30 * 60_000)
      expect(outcome).toBe("pending")
      expect(context.entries[0].snapshot).toHaveBeenCalledTimes(reads)
      expect((await service.preview("a")).control).toBe("human")
      await service.giveBack("a")
      await help
      expect(outcome).toBe("returned")
    } finally {
      controller.abort()
      vi.useRealTimers()
    }
  })
  it("hands an observed page to the user with a private instruction and resumes with fresh evidence", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const waiting = vi.fn()
    let settled = false
    const help = service
      .act(
        "a",
        { action: "request_help", pageId, instruction: "完成合成页面确认" },
        signal(),
        waiting
      )
      .then((result) => {
        settled = true
        return JSON.parse(result)
      })
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(true))
    expect(settled).toBe(false)
    const state = await service.preview("a")
    expect(state.control).toBe("human")
    expect(state.helpInstruction).toBe("完成合成页面确认")
    expect((await service.preview("b")).helpInstruction).toBeUndefined()
    const duplicate = service.act(
      "a",
      { action: "request_help", pageId, instruction: "完成合成页面确认" },
      signal()
    )
    await expect(
      service.act("b", { action: "request_help", instruction: "另一 Bot" }, signal())
    ).rejects.toThrow()
    expect(context.entries[0].bringToFront).not.toHaveBeenCalled()
    await service.takeOver("a", pageId)
    expect(context.entries[0].bringToFront).toHaveBeenCalledTimes(1)
    expect((await service.preview("a")).helpInstruction).toBe("完成合成页面确认")
    context.entries[0].address = "https://example.test/confirmed"
    await expect(service.giveBack("a", state.generation - 1)).rejects.toThrow("已改变")
    expect((await service.preview("a")).control).toBe("human")
    await service.giveBack("a", state.generation)
    const observed = await help
    await duplicate
    expect(observed.url).toBe("https://example.test/confirmed")
    expect(waiting).toHaveBeenLastCalledWith(false)
    expect((await service.preview("a")).helpInstruction).toBeUndefined()
  })
  it("skips only the current help step, observes the same page and does not replay input or leak that decision", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const waiting = vi.fn()
    const help = service.act(
      "a", { action: "request_help", pageId, instruction: "填写合成备注" }, signal(), waiting
    )
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(true))
    const lease = await service.preview("a")
    await expect(service.giveBack("a", undefined, "skipped")).rejects.toThrow("控制版本")
    await expect(service.giveBack("a", lease.generation - 1, "skipped")).rejects.toThrow("已改变")
    await expect(service.giveBack("b", lease.generation, "skipped")).rejects.toThrow("没有可归还")
    await service.giveBack("a", lease.generation, "skipped")
    const observed = JSON.parse(await help)
    expect(observed).toMatchObject({ pageId, helpSkipped: true, control: "bot" })
    expect(observed.note).toContain("declined")
    expect(context.entries[0].closed).toBe(false)
    expect(context.entries[0].fill).not.toHaveBeenCalled()
    expect(context.entries[0].click).not.toHaveBeenCalled()
    expect(waiting).toHaveBeenLastCalledWith(false)
    waiting.mockClear()
    const next = service.act(
      "a", { action: "request_help", pageId, instruction: "另一项合成协助" }, signal(), waiting
    )
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(true))
    await service.giveBack("a", (await service.preview("a")).generation)
    const completed = JSON.parse(await next)
    expect(completed.helpSkipped).toBeUndefined()
    expect(completed.note).not.toContain("declined")
  })
  it("does not treat an ordinary manual return as a skipped help request", async () => {
    await service.act("a", { action: "observe" }, signal())
    await service.takeOver("a")
    const lease = await service.preview("a")
    await expect(service.giveBack("a", lease.generation, "skipped")).rejects.toThrow("没有可跳过")
    expect((await service.preview("a")).control).toBe("human")
    await service.giveBack("a", lease.generation)
    expect((await service.preview("a")).control).toBe("bot")
  })
  async function startHelp(scope: string, pageId: string) {
    const controller = new AbortController(), started = deferred()
    const waiting = vi.fn((active: boolean) => { if (active) started.resolve() })
    const response = service.act(scope, { action: "request_help", pageId, instruction: "Inspect" },
      controller.signal, waiting)
    await Promise.race([started.promise, response])
    return { controller, waiting, response }
  }
  it("shares a help decision only with matching requests for the original tab, even after switching tabs", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const other = JSON.parse(await service.act("a", {
      action: "navigate", newTab: true, url: "https://example.test/other"
    }, signal()))
    const first = await startHelp("a", pageId)
    const waiting = vi.fn()
    const request = (target: string, instruction: string) =>
      service.act("a", { action: "request_help", pageId: target, instruction }, signal(), waiting)
    await expect(request(other.pageId, "Inspect")).rejects.toThrow("另一项浏览器协助")
    await expect(request(pageId, "Sign in")).rejects.toThrow("另一项浏览器协助")
    expect(await service.preview("a")).toMatchObject({ pageId, helpInstruction: "Inspect" })
    await service.takeOver("a", other.pageId)
    await expect(request(other.pageId, "Inspect")).rejects.toThrow("另一项浏览器协助")
    expect(waiting).not.toHaveBeenCalled()
    const duplicate = await startHelp("a", pageId)
    const ordinary = service.act("a", { action: "observe", pageId: other.pageId }, signal())
    first.controller.abort(new Error("cancelled"))
    await expect(first.response).rejects.toThrow("cancelled")
    await service.giveBack("a", (await service.preview("a")).generation, "skipped")
    expect(JSON.parse(await duplicate.response)).toMatchObject({ pageId, helpSkipped: true })
    const observed = JSON.parse(await ordinary)
    expect(observed.pageId).toBe(other.pageId)
    expect(observed.helpSkipped).toBeUndefined()
    expect(observed.note).not.toContain("declined")
  })
  it.each([false, true])("rechecks a cancelled request after the window finishes opening (success=%s)", async success => {
    service = new BotBrowserService(launch, () => directory, undefined, 30_000, 100)
    const scope = botWorkBrowserScope("reports", "bot")
    const { pageId } = JSON.parse(await service.act(scope, {
      action: "navigate", url: "https://example.test/report"
    }, signal()))
    const engine = (await launch.mock.results[0].value) as BotBrowserEngine
    const entered = deferred(), finish = deferred()
    engine.show = async () => {
      entered.resolve()
      await finish.promise
      if (!success) throw new Error("show failed")
    }
    const help = await startHelp(scope, pageId)
    const opening = service.takeOver(scope, pageId)
    await entered.promise
    help.controller.abort(new Error("cancelled"))
    await expect(help.response).rejects.toThrow("cancelled")
    finish.resolve()
    if (success) {
      await opening
      expect((await service.preview(scope)).control).toBe("human")
      await service.giveBack(scope)
    } else {
      await expect(opening).rejects.toThrow("show failed")
      await vi.waitFor(async () => expect((await service.preview(scope, pageId, "status")).control).toBe("bot"))
    }
    vi.useFakeTimers()
    try {
      service.scheduleDeliveredPages(scope, "report", () => true)
      await vi.advanceTimersByTimeAsync(100)
      expect(context.entries[0].closed).toBe(!success)
    } finally { vi.useRealTimers() }
  })
  it.each(["returned", "skipped", "cancelled"] as const)(
    "keeps an unopened help request alive when the first caller cancels, until the last is %s",
    async (outcome) => {
      const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
      const first = await startHelp("a", pageId)
      const lease = await service.preview("a")
      const second = await startHelp("a", pageId)
      first.controller.abort(new Error("first cancelled"))
      await expect(first.response).rejects.toThrow("first cancelled")
      expect(await service.preview("a")).toMatchObject({
        control: "human", generation: lease.generation, helpInstruction: "Inspect"
      })
      expect(second.waiting.mock.calls).toEqual([[true]])
      if (outcome === "cancelled") {
        second.controller.abort(new Error("second cancelled"))
        await expect(second.response).rejects.toThrow("second cancelled")
      } else {
        await service.giveBack("a", lease.generation, outcome === "skipped" ? "skipped" : undefined)
        const result = JSON.parse(await second.response)
        expect(Boolean(result.helpSkipped)).toBe(outcome === "skipped")
      }
      expect(second.waiting.mock.calls).toEqual([[true], [false]])
      expect((await service.preview("a")).control).toBe("bot")
      expect(context.entries[0].bringToFront).not.toHaveBeenCalled()
    }
  )
  it("does not report an aborted help request as a user decision to waiting browser actions", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const help = await startHelp("a", pageId)
    const pending = service.act("a", { action: "observe", pageId }, signal())
    help.controller.abort(new Error("cancelled"))
    await expect(help.response).rejects.toThrow("cancelled")
    const result = JSON.parse(await pending)
    expect(result.helpSkipped).toBeUndefined()
    expect(result.note).not.toContain("declined")
  })
  it("reclaims unopened help pages after delivery and keeps opened pages and drafts", async () => {
    service = new BotBrowserService(launch, () => directory, undefined, 30_000, 100)
    const scope = botWorkBrowserScope("reports", "bot")
    const popup = new TestPage()
    popup.address = "https://example.test/popup"
    for (const kind of ["skipped", "cancelled", "opened", "draft"]) {
      const { pageId } = JSON.parse(await service.act(scope, {
        action: "navigate", newTab: true, url: `https://example.test/${kind}`
      }, signal()))
      if (kind === "draft")
        await service.act(scope, { action: "fill", pageId, role: "textbox", name: "Name", text: "draft" }, signal())
      const help = await startHelp(scope, pageId)
      if (kind === "cancelled") {
        help.controller.abort(new Error("cancelled"))
        await expect(help.response).rejects.toThrow("cancelled")
      } else {
        if (kind === "skipped") context.entries[0].emit("popup", popup)
        if (kind === "opened") await service.takeOver(scope, pageId)
        await service.giveBack(scope, (await service.preview(scope, pageId, "status")).generation, "skipped")
        await help.response
      }
    }
    vi.useFakeTimers()
    try {
      service.scheduleDeliveredPages(scope, "report", () => true)
      await vi.advanceTimersByTimeAsync(100)
      expect(context.entries.map(page => page.closed)).toEqual([true, true, false, false])
      expect(popup.closed).toBe(true)
      const list = await service.preview(scope, undefined, "list")
      expect(list.pages.map(page => page.url)).toEqual(
        ["skipped", "popup", "cancelled", "opened", "draft"].map(kind => `https://example.test/${kind}`)
      )
    } finally { vi.useRealTimers() }
  })
  it.each([false, true])("cancels help without replaying input or stranding unopened pages (opened=%s)", async (opened) => {
    await expect(
      service.act("a", { action: "request_help", instruction: "确认" }, signal())
    ).rejects.toThrow("先观察")
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    await expect(
      service.act("b", { action: "request_help", pageId, instruction: "确认" }, signal())
    ).rejects.toThrow("先观察")
    expect(context.entries[0].bringToFront).not.toHaveBeenCalled()
    const controller = new AbortController(),
      waiting = vi.fn()
    const help = service.act(
      "a",
      { action: "request_help", pageId, instruction: "确认" },
      controller.signal,
      waiting
    )
    const rejected = expect(help).rejects.toThrow("cancel help")
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(true))
    expect(context.entries[0].bringToFront).not.toHaveBeenCalled()
    if (opened) await service.takeOver("a", pageId)
    controller.abort(new Error("cancel help"))
    await rejected
    expect(waiting).toHaveBeenLastCalledWith(false)
    expect(context.entries[0].click).not.toHaveBeenCalled()
    // Cancellation leaves the user's active browser alone until they explicitly return it.
    expect((await service.preview("a")).control).toBe(opened ? "human" : "bot")
    if (opened) await service.giveBack("a")
  })
  it("keeps group member pages separate, restricts uploads to group files and retires the whole group", async () => {
    const group = join(directory, "group-g"),
      privateWorkspace = join(directory, "a")
    mkdirSync(group)
    mkdirSync(privateWorkspace)
    const shared = join(group, "shared.txt"),
      secret = join(privateWorkspace, "private.txt")
    writeFileSync(shared, "shared")
    writeFileSync(secret, "private")
    service = new BotBrowserService(launch, (scope) =>
      scope.startsWith("group-g--") ? group : privateWorkspace
    )
    const a = JSON.parse(await service.act("group-g--a", { action: "observe" }, signal()))
    const b = JSON.parse(await service.act("group-g--b", { action: "observe" }, signal()))
    await service.act("a", { action: "observe" }, signal())
    expect(a.pageId).not.toBe(b.pageId)
    await expect(
      service.act(
        "group-g--b",
        { action: "fill", pageId: a.pageId, role: "textbox", name: "Name", text: "wrong" },
        signal()
      )
    ).rejects.toThrow("不属于")
    await expect(
      service.act("group-g--a", { action: "upload", name: "Upload", fileId: secret }, signal())
    ).rejects.toMatchObject({ name: "BotError", code: "INVALID_INPUT" })
    expect(context.entries.every((page) => page.setInputFiles.mock.calls.length === 0)).toBe(true)
    await service.act("group-g--a", { action: "upload", name: "Upload", fileId: shared }, signal())
    expectUploadSnapshot(context.entries[0], shared)
    const groupAlias = join(directory, "old-group-g")
    symlinkSync(group, groupAlias, process.platform === "win32" ? "junction" : "dir")
    await service.act(
      "group-g--b",
      { action: "upload", name: "Upload", fileId: join(groupAlias, "shared.txt") },
      signal()
    )
    expectUploadSnapshot(context.entries[1], shared)
    expect(context.entries[2].setInputFiles).not.toHaveBeenCalled()
    await service.removeBot("a")
    expect(context.entries[0].closed).toBe(true)
    expect(context.entries[1].closed).toBe(false)
    expect(context.entries[2].closed).toBe(true)
    await expect(service.preview("group-other--a")).rejects.toThrow("已删除")
    await service.removeGroup("g")
    expect(context.entries[0].closed).toBe(true)
    expect(context.entries[1].closed).toBe(true)
    expect(context.entries[2].closed).toBe(true)
    await expect(service.preview("group-g--c")).rejects.toThrow("已删除")
  })
  it("clears a dialog consumed by Electron and observes the result without replaying submission", async () => {
    await service.act("a", { action: "observe" }, signal())
    const page = context.entries[0]
    const accept = vi
      .fn()
      .mockRejectedValue(
        new Error("Protocol error (Page.handleJavaScriptDialog): No dialog is showing")
      )
    page.click.mockImplementationOnce(async () => {
      page.emit("dialog", { type: () => "confirm", message: () => "Synthetic", accept })
    })
    const opened = JSON.parse(
      await service.act("a", { action: "click", role: "button", name: "Submit" }, signal())
    )
    expect(opened.dialog.message).toBe("Synthetic")
    await expect(
      service.act("a", { action: "navigate", url: "https://example.test" }, signal())
    ).rejects.toThrow("操作未执行")
    expect(page.goto).not.toHaveBeenCalled()
    const handled = JSON.parse(await service.act("a", { action: "dialog", accept: true }, signal()))
    expect(handled.dialog).toBeUndefined()
    expect(handled.note).toContain("outcome is unknown")
    expect(
      JSON.parse(await service.act("a", { action: "observe" }, signal())).dialog
    ).toBeUndefined()
    expect(page.click).toHaveBeenCalledTimes(1)
    expect(accept).toHaveBeenCalledTimes(1)
  })
  it("recovers a stale target by observation and uploads a Runtime path without opening a native chooser", async () => {
    service = new BotBrowserService(launch, () => directory)
    const file = join(directory, "资料.json")
    writeFileSync(file, "{}")
    await expect(service.act("a", { action: "observe", pageId: "main" }, signal())).rejects.toThrow(
      "省略 pageId"
    )
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    await expect(
      service.act("a", { action: "upload", pageId, fileId: file }, signal())
    ).rejects.toThrow("name")
    const result = JSON.parse(
      await service.act("a", { action: "upload", pageId, fileId: file, name: "合成附件" }, signal())
    )
    expect(result.upload).toEqual({ filename: "资料.json", state: "attached" })
    expect(result.note).toContain("has not been submitted")
    expect(JSON.stringify(result)).not.toContain(realpathSync(directory))
    expect(context.entries[0].getByLabel).toHaveBeenCalledWith("合成附件", { exact: true })
    expectUploadSnapshot(context.entries[0], file)
    expect(context.entries[0].click).not.toHaveBeenCalled()
    context.entries[0].setInputFiles.mockRejectedValueOnce(
      new Error("Input no longer accepts files")
    )
    await expect(
      service.act("a", { action: "upload", pageId, fileId: file, name: "合成附件" }, signal())
    ).rejects.toThrow("no longer accepts files")
  })
  it("closes only the deleted Bot's pages and rejects a late preview recreating them", async () => {
    await service.act("a", { action: "observe" }, signal())
    await service.act("b", { action: "observe" }, signal())
    await service.takeOver("a")
    await service.removeBot("a")
    expect(context.entries[0].closed).toBe(true)
    expect(context.entries[1].closed).toBe(false)
    await expect(service.preview("a")).rejects.toThrow("已删除")
    await service.takeOver("b")
    await service.giveBack("b")
  })
  it.each(["navigate", "reload", "back", "forward"] as const)(
    "returns control during slow human %s and never reopens a stale page",
    async (action) => {
      await service.takeOver("a")
      const lease = await service.preview("a")
      const page = context.entries[0]
      const entered = deferred(),
        finish = deferred()
      const slow = async () => {
        entered.resolve()
        await finish.promise
      }
      page.goto.mockImplementationOnce(slow)
      for (const op of [page.reload, page.goBack, page.goForward])
        op.mockImplementationOnce(async () => {
          await slow()
          return null
        })
      const navigation =
        action === "navigate"
          ? service.navigateAsHuman("a", lease.pageId!, "https://example.test", lease.generation)
          : service.operateAsHuman("a", { action, pageId: lease.pageId! }, lease.generation)
      const settled = navigation.catch((error) => error)
      await entered.promise
      const back = service.giveBack("a", lease.generation)
      try {
        await expect(
          Promise.race([
            back.then(() => true),
            new Promise((resolve) => setTimeout(() => resolve(false), 200))
          ])
        ).resolves.toBe(true)
        await service.takeOver("b")
        finish.resolve()
        expect(await settled).toBeInstanceOf(Error)
        expect(page.bringToFront).toHaveBeenCalledTimes(1)
        expect((await service.preview("b")).control).toBe("human")
        await service.giveBack("b")
      } finally {
        finish.resolve()
        await Promise.allSettled([back, settled])
      }
    }
  )
  it("allows manual navigation only while the matching Bot owns human control", async () => {
    const state = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    await expect(
      service.navigateAsHuman("a", state.pageId, "https://example.test")
    ).rejects.toThrow("接管")
    await service.takeOver("a", state.pageId)
    await expect(
      service.navigateAsHuman("b", state.pageId, "https://example.test")
    ).rejects.toThrow("接管")
    await expect(service.navigateAsHuman("a", state.pageId, "file:///etc/passwd")).rejects.toThrow(
      "HTTP"
    )
    await expect(
      service.navigateAsHuman("a", state.pageId, "https://user:password@example.test")
    ).rejects.toThrow("凭据")
    await service.navigateAsHuman("a", state.pageId, "https://example.test")
    expect(context.entries[0].goto).toHaveBeenCalledTimes(1)
    await service.giveBack("a")
    await expect(
      service.navigateAsHuman("a", state.pageId, "https://example.test")
    ).rejects.toThrow("接管")
  })
  it("owns targets by page identity even when two Bots use the same URL", async () => {
    const a = JSON.parse(
      await service.act("a", { action: "navigate", url: "https://example.test/" }, signal())
    )
    const b = JSON.parse(
      await service.act("b", { action: "navigate", url: "https://example.test/" }, signal())
    )
    expect(a.pageId).not.toBe(b.pageId)
    await expect(
      service.act(
        "b",
        { action: "fill", pageId: a.pageId, role: "textbox", name: "Name", text: "wrong" },
        signal()
      )
    ).rejects.toThrow("不属于")
    expect(context.entries[0].fill).not.toHaveBeenCalled()
    expect(launch).toHaveBeenCalledTimes(1)
  })

  it("opens an additional owned page without replacing the form or sharing a group member's pages", async () => {
    const owner = "group-g--a"
    const form = JSON.parse(
      await service.act(owner, { action: "navigate", url: "https://example.test/form" }, signal())
    )
    const preview = JSON.parse(
      await service.act(
        owner,
        { action: "navigate", newTab: true, url: "https://example.test/preview" },
        signal()
      )
    )
    expect(preview.pageId).not.toBe(form.pageId)
    expect(preview.pages).toMatchObject([
      { id: form.pageId, url: "https://example.test/form", title: "Test page" },
      { id: preview.pageId, url: "https://example.test/preview", title: "Test page" }
    ])
    const original = JSON.parse(
      await service.act(owner, { action: "observe", pageId: form.pageId }, signal())
    )
    expect(original.url).toBe("https://example.test/form")
    expect(context.entries[0].goto).toHaveBeenCalledTimes(1)
    await expect(
      service.act("group-g--b", { action: "observe", pageId: preview.pageId }, signal())
    ).rejects.toThrow("不属于")
    expect(context.entries).toHaveLength(2)
    await service.removeGroup("g")
    await expect(
      service.act(
        owner,
        { action: "navigate", newTab: true, url: "https://example.test" },
        signal()
      )
    ).rejects.toThrow("已删除")
    expect(context.entries).toHaveLength(2)
  })

  it.each([undefined, false])(
    "keeps navigate newTab=%s reusing the existing page",
    async (newTab) => {
      const form = JSON.parse(
        await service.act("a", { action: "navigate", url: "https://example.test/form" }, signal())
      )
      const reused = JSON.parse(
        await service.act(
          "a",
          { action: "navigate", newTab, url: "https://example.test/next" },
          signal()
        )
      )
      expect(reused.pageId).toBe(form.pageId)
      expect(reused.url).toBe("https://example.test/next")
      expect(context.entries).toHaveLength(1)
    }
  )

  it("rejects ambiguous new-tab actions and invalid addresses before creating any page", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    for (const action of [
      { action: "observe" as const, newTab: true },
      { action: "navigate" as const, newTab: true, pageId, url: "https://example.test" },
      { action: "navigate" as const, newTab: true, pageId: "", url: "https://example.test" },
      { action: "navigate" as const, newTab: true, pageId: "foreign", url: "https://example.test" },
      { action: "navigate" as const, newTab: true, url: "file:///private" },
      { action: "navigate" as const, newTab: true, url: "https://user:password@example.test" }
    ]) {
      await expect(service.act("a", action, signal())).rejects.toMatchObject({
        code: "INVALID_INPUT"
      })
    }
    expect(context.entries).toHaveLength(1)
    expect(context.entries[0].goto).not.toHaveBeenCalled()
  })

  it.each([1, 4])(
    "keeps page capacity bounded for %s owner(s) opening new tabs",
    async (owners) => {
      for (let owner = 0; owner < owners; owner++) {
        for (let page = 0; page < 6; page++) {
          await service.act(
            `bot-${owner}`,
            { action: "navigate", newTab: true, url: `https://example.test/${page}` },
            signal()
          )
        }
      }
      await expect(
        service.act(
          owners === 1 ? "bot-0" : "bot-extra",
          { action: "navigate", newTab: true, url: "https://example.test/overflow" },
          signal()
        )
      ).rejects.toThrow("上限")
      expect(context.entries).toHaveLength(owners * 6)
    }
  )

  it("reserves the last global slot while a restored report is still loading", async () => {
    const a = botWorkBrowserScope("a", "bot"), b = botWorkBrowserScope("b", "bot")
    const report = { id: "report-a", url: "https://example.test/a", title: "A", order: 1 }
    const otherReport = { ...report, id: "report-b", url: "https://example.test/b" }
    const storage = new Map([[a, [report]], [b, [otherReport]]])
    service = new BotBrowserService(launch, undefined, undefined, undefined, undefined, storage)
    for (let i = 0; i < 23; i++) {
      await service.act(`active-${Math.floor(i / 6)}`, { action: "navigate", url: `https://example.test/${i}`, newTab: true }, signal())
    }
    const started = deferred(), finish = deferred()
    context.once("page", (page: TestPage) => {
      page.goto.mockImplementationOnce(async url => {
        started.resolve()
        await finish.promise
        page.address = url
      })
    })
    const waking = service.preview(a, report.id, true)
    await started.promise
    try {
      await expect(service.preview(b, otherReport.id, true)).rejects.toThrow("24")
      await expect(service.act(b, { action: "navigate", url: "https://example.test/new" }, signal())).rejects.toThrow("24")
      expect(context.entries).toHaveLength(24)
      expect(storage.get(b)).toEqual([otherReport])
    } finally {
      finish.resolve()
      await waking
    }
    await service.act(a, { action: "close", pageId: report.id }, signal())
    await expect(service.preview(b, otherReport.id, true)).resolves.toMatchObject({ pageId: otherReport.id })
  })

  it("keeps the sixth popup when its context event precedes its opener event and closes the seventh", async () => {
    const scope = botWorkBrowserScope("popups", "bot")
    for (let i = 0; i < 5; i++) {
      await service.act(scope, { action: "navigate", newTab: true, url: `https://example.test/${i}` }, signal())
    }
    const parent = context.entries[0], sixth = new TestPage(), seventh = new TestPage()
    sixth.opener = async () => parent
    sixth.address = "https://example.test/popup"
    context.emit("page", sixth)
    await vi.waitFor(async () => expect((await service.preview(scope)).pages).toHaveLength(6))
    parent.emit("popup", sixth)
    expect(sixth.closed).toBe(false)
    parent.emit("popup", seventh)
    expect(seventh.closed).toBe(true)
    expect((await service.preview(scope)).pages).toHaveLength(6)
  })

  it("does not open or replay a requested new tab across human control", async () => {
    const form = JSON.parse(
      await service.act("a", { action: "navigate", url: "https://example.test/form" }, signal())
    )
    await service.takeOver("a", form.pageId)
    const waiting = vi.fn()
    const pending = service.act(
      "a",
      { action: "navigate", newTab: true, url: "https://example.test/must-not-open" },
      signal(),
      waiting
    )
    expect(waiting).toHaveBeenCalledWith(true)
    expect(context.entries).toHaveLength(1)
    await service.giveBack("a")
    const returned = JSON.parse(await pending)
    expect(returned.pageId).toBe(form.pageId)
    expect(returned.url).toBe("https://example.test/form")
    expect(returned.control).toBe("bot")
    expect(context.entries).toHaveLength(1)
    expect(context.entries[0].goto).toHaveBeenCalledTimes(1)
  })

  it("waits for the current input boundary before granting human control", async () => {
    await service.act("a", { action: "observe" }, signal())
    let finish!: () => void
    context.entries[0].fill.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const input = service.act(
      "a",
      { action: "fill", role: "textbox", name: "Name", text: "before" },
      signal()
    )
    const rejected = expect(input).rejects.toThrow("控制权已改变")
    await vi.waitFor(() => expect(context.entries[0].fill).toHaveBeenCalled())
    let granted = false
    const takeover = service.takeOver("a").then(() => {
      granted = true
    })
    await Promise.resolve()
    expect(granted).toBe(false)
    await expect(service.takeOver("a")).rejects.toThrow("正在切换")
    finish()
    await rejected
    await takeover
    expect((await service.preview("a")).control).toBe("human")
  })

  it("pauses model observation during takeover and never replays an old input after return", async () => {
    await service.takeOver("a")
    const waiting = vi.fn()
    const action = service.act(
      "a",
      { action: "fill", role: "textbox", name: "Name", text: "stale" },
      signal(),
      waiting
    )
    await Promise.resolve()
    expect(context.entries[0].snapshot).not.toHaveBeenCalled()
    expect(context.entries[0].fill).not.toHaveBeenCalled()
    await service.giveBack("a")
    expect(JSON.parse(await action).content).toContain("textbox")
    expect(context.entries[0].fill).not.toHaveBeenCalled()
    expect(waiting.mock.calls).toEqual([[true], [false]])
  })

  it("keeps a peer's own page usable without changing the user's current lease", async () => {
    const a = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const b = JSON.parse(await service.act("b", { action: "observe" }, signal()))
    await service.takeOver("a", a.pageId)
    const lease = await service.preview("a")
    const observed = context.entries[0].snapshot.mock.calls.length
    const waiting = vi.fn()
    let completed = false
    const input = service
      .act(
        "b",
        { action: "fill", pageId: b.pageId, role: "textbox", name: "Name", text: "peer input" },
        signal(),
        waiting
      )
      .then(() => {
        completed = true
      })
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(completed).toBe(true)
      expect(waiting).not.toHaveBeenCalled()
      expect(context.entries[1].fill).toHaveBeenCalledWith("peer input")
      expect(context.entries[0].fill).not.toHaveBeenCalled()
      expect(context.entries[0].snapshot).toHaveBeenCalledTimes(observed)
      await expect(
        service.act("b", { action: "observe", pageId: a.pageId }, signal())
      ).rejects.toThrow("不属于")
      await service.act("b", { action: "close", pageId: b.pageId }, signal())
      expect((await service.preview("a")).generation).toBe(lease.generation)
      expect((await service.preview("a")).control).toBe("human")
      await service.giveBack("a", lease.generation)
    } finally {
      if ((await service.preview("a")).control === "human") await service.giveBack("a")
      await input
    }
  })

  it("keeps a queued peer input valid when another Bot closes its page", async () => {
    const a = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const b = JSON.parse(await service.act("b", { action: "observe" }, signal()))
    const results = await Promise.allSettled([
      service.act("a", { action: "close", pageId: a.pageId }, signal()),
      service.act(
        "b",
        { action: "fill", pageId: b.pageId, role: "textbox", name: "Name", text: "peer input" },
        signal()
      )
    ])
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"])
    expect(context.entries[1].fill).toHaveBeenCalledExactlyOnceWith("peer input")
    expect(context.entries[1].closed).toBe(false)
  })

  it.each(["close", "remove"] as const)(
    "keeps an in-flight peer observation valid when another Bot's page is subject to %s",
    async (action) => {
      await service.act("a", { action: "observe" }, signal())
      const b = JSON.parse(await service.act("b", { action: "observe" }, signal()))
      const entered = deferred()
      const finish = deferred()
      context.entries[1].snapshot.mockImplementationOnce(async () => {
        entered.resolve()
        await finish.promise
        return '- textbox "Peer field"'
      })
      const pending = service.act("b", { action: "observe", pageId: b.pageId }, signal())
      const settled = Promise.allSettled([pending])
      await entered.promise
      const closing = action === "close" ? context.entries[0].close() : service.removeBot("a")
      finish.resolve()
      const [result] = await settled
      await closing
      expect(result.status).toBe("fulfilled")
      if (result.status !== "fulfilled") throw result.reason
      expect(JSON.parse(result.value)).toMatchObject({
        pageId: b.pageId,
        content: '- textbox "Peer field"'
      })
      expect(context.entries[0].closed).toBe(true)
      expect(context.entries[1].closed).toBe(false)
    }
  )

  it.each(["close", "remove"] as const)(
    "rejects an observation whose own page is subject to %s before its result is returned",
    async (action) => {
      const a = JSON.parse(await service.act("a", { action: "observe" }, signal()))
      const entered = deferred()
      const finish = deferred()
      context.entries[0].snapshot.mockImplementationOnce(async () => {
        entered.resolve()
        await finish.promise
        return '- textbox "Stale field"'
      })
      const pending = service.act("a", { action: "observe", pageId: a.pageId }, signal())
      const rejected = expect(pending).rejects.toThrow()
      await entered.promise
      const closing = action === "close" ? context.entries[0].close() : service.removeBot("a")
      finish.resolve()
      await rejected
      await closing
      if (action === "close") expect((await service.preview("a")).pages).toEqual([])
      else await expect(service.preview("a")).rejects.toThrow("已删除")
      expect(context.entries).toHaveLength(1)
    }
  )

  it("rejects a target closed while its page metadata is being read", async () => {
    const engine = await launch()
    launch.mockResolvedValue(engine)
    const a = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const entered = deferred()
    const finish = deferred()
    engine.getPageState = async () => {
      entered.resolve()
      await finish.promise
      return { title: "Closed target", canGoBack: false, canGoForward: false }
    }
    const pending = service.act("a", { action: "observe", pageId: a.pageId }, signal())
    const settled = Promise.allSettled([pending])
    await entered.promise
    await context.entries[0].close()
    finish.resolve()
    const [result] = await settled
    expect(result.status).toBe("rejected")
    expect(context.entries).toHaveLength(1)
  })

  it("registers a newly created peer page before applying human-tab ownership", async () => {
    const a = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    await service.takeOver("a", a.pageId)
    const lease = await service.preview("a")
    let result: { pageId: string; url: string } | undefined
    const navigate = service
      .act("b", { action: "navigate", url: "https://example.test/peer" }, signal())
      .then((value) => {
        result = JSON.parse(value)
      })
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(result?.url).toBe("https://example.test/peer")
      const peer = await service.preview("b")
      const human = await service.preview("a")
      expect(peer.pages.map((page) => page.id)).toEqual([result?.pageId])
      expect(human.pages.map((page) => page.id)).toEqual([a.pageId])
      expect(human.generation).toBe(lease.generation)
      expect(context.entries[0].goto).not.toHaveBeenCalled()
      expect(context.entries[1].goto).toHaveBeenCalledWith("https://example.test/peer", {
        waitUntil: "domcontentloaded"
      })
      await service.giveBack("a", lease.generation)
    } finally {
      if ((await service.preview("a")).control === "human") await service.giveBack("a")
      await navigate
    }
  })

  it("preserves manually opened human tabs during a pending peer page creation", async () => {
    const a = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    await service.takeOver("a", a.pageId)
    const engine = (await launch.mock.results[0].value) as BotBrowserEngine
    const created = deferred()
    const finish = deferred()
    vi.spyOn(engine, "createPage").mockImplementationOnce(async () => {
      const page = await context.newPage()
      created.resolve()
      await finish.promise
      return page as unknown as Awaited<ReturnType<BotBrowserEngine["createPage"]>>
    })
    const peer = service.act("b", { action: "observe" }, signal())
    await created.promise
    const manual = await context.newPage()
    finish.resolve()
    const b = JSON.parse(await peer)
    const human = await service.preview("a")
    expect(human.pages).toHaveLength(2)
    expect(human.pages.some((page) => page.id === a.pageId)).toBe(true)
    expect(human.pages.some((page) => page.id === b.pageId)).toBe(false)
    expect((await service.preview("b")).pages.map((page) => page.id)).toEqual([b.pageId])
    await service.removeBot("b")
    expect(manual.closed).toBe(false)
    expect(context.entries[0].closed).toBe(false)
    expect(context.entries[1].closed).toBe(true)
    await service.giveBack("a", human.generation)
  })

  it.each(["takeover", "cancel"] as const)(
    "rechecks %s after waiting for the upload file lock without holding the browser lock",
    async (transition) => {
      service = new BotBrowserService(launch, () => directory)
      const controller = new AbortController()
      writeFileSync(join(directory, "upload.txt"), "synthetic")
      const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
      const entered = deferred(),
        finish = deferred()
      const fileLock = vi.fn(async (operation: () => Promise<string>) => {
        entered.resolve()
        await finish.promise
        return operation()
      }) as BotBrowserFileLock
      const upload = service.act(
        "a",
        { action: "upload", pageId, fileId: "upload.txt", name: "Upload" },
        controller.signal,
        () => {},
        fileLock
      )
      const outcome = upload.then(
        () => null,
        (error: unknown) => error
      )
      try {
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(fileLock).toHaveBeenCalledTimes(1)
        expect(context.entries[0].setInputFiles).not.toHaveBeenCalled()
        // Acquiring human control must not be behind an upload's pending file lock.
        if (transition === "takeover") await service.takeOver("a", pageId)
        else controller.abort(new Error("cancelled upload"))
      } finally {
        finish.resolve()
        await outcome
        if ((await service.preview("a")).control === "human") await service.giveBack("a")
      }
      expect(await outcome).toBeInstanceOf(Error)
      expect(((await outcome) as Error).message).toContain(
        transition === "takeover" ? "控制权已改变" : "cancelled upload"
      )
      expect(context.entries[0].setInputFiles).not.toHaveBeenCalled()
    }
  )

  it("waits for human control without taking an upload lock or replaying the old upload", async () => {
    service = new BotBrowserService(launch, () => directory)
    const file = join(directory, "upload.txt")
    writeFileSync(file, "synthetic")
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    await service.takeOver("a", pageId)
    const fileLock = vi.fn(async (operation: () => Promise<string>) => operation()) as BotBrowserFileLock
    const action = { action: "upload" as const, pageId, fileId: "upload.txt", name: "Upload" }
    const waiting = vi.fn()
    const pending = service.act("a", action, signal(), waiting, fileLock)
    expect(waiting).toHaveBeenCalledWith(true)
    expect(fileLock).not.toHaveBeenCalled()
    await service.giveBack("a")
    const resumed = JSON.parse(await pending)
    expect(resumed.upload).toBeUndefined()
    expect(resumed.control).toBe("bot")
    expect(resumed.note).toContain("Human control ended")
    expect(resumed.note).toContain("it was not replayed")
    expect(fileLock).not.toHaveBeenCalled()
    expect(context.entries[0].setInputFiles).not.toHaveBeenCalled()
    const uploaded = JSON.parse(await service.act("a", action, signal(), waiting, fileLock))
    expect(fileLock).toHaveBeenCalledTimes(1)
    expect(uploaded.upload).toEqual({ filename: "upload.txt", state: "attached" })
    expectUploadSnapshot(context.entries[0], file)
  })

  it("reobserves this Bot's replacement page when a queued target expired before human return", async () => {
    const old = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    await context.entries[0].close()
    const other = JSON.parse(await service.act("b", { action: "observe" }, signal()))
    await service.takeOver("a")
    const current = await service.preview("a")
    const waiting = vi.fn()
    const queued = service.act(
      "a",
      {
        action: "fill",
        pageId: old.pageId,
        role: "textbox",
        name: "Name",
        text: "stale input"
      },
      signal(),
      waiting
    )
    await service.giveBack("a")
    const observed = JSON.parse(await queued)
    expect(observed.pageId).toBe(current.pageId)
    expect(observed.pageId).not.toBe(other.pageId)
    expect(observed.content).toContain("textbox")
    for (const page of context.entries) expect(page.fill).not.toHaveBeenCalled()
    expect(waiting.mock.calls).toEqual([[true], [false]])
  })

  it("assigns tabs opened during human control and cleans up waiters on cancellation", async () => {
    await service.takeOver("a")
    await context.newPage()
    await Promise.resolve()
    expect((await service.preview("a")).pages).toHaveLength(2)
    const controller = new AbortController(),
      waiting = vi.fn()
    const action = service.act("a", { action: "observe" }, controller.signal, waiting)
    controller.abort(new Error("cancelled"))
    await expect(action).rejects.toThrow("cancelled")
    expect(waiting.mock.calls).toEqual([[true], [false]])
    await service.giveBack("a")
  })

  it("releases pending help when its final page closes without replaying input or touching a peer", async () => {
    const original = JSON.parse(
      await service.act("a", { action: "navigate", url: "https://example.test/original" }, signal())
    )
    const peer = JSON.parse(await service.act("b", { action: "observe" }, signal()))
    const waiting = vi.fn()
    let entered!: () => void
    const suspended = new Promise<void>((resolve) => {
      entered = resolve
    })
    const help = service.act(
      "a",
      { action: "request_help", pageId: original.pageId, instruction: "Inspect the test page" },
      signal(),
      (active) => {
        waiting(active)
        if (active) entered()
      }
    )
    await suspended
    const lease = await service.preview("a")
    await context.entries[0].close()
    const observed = JSON.parse(await help)
    expect(observed.closed).toBe(original.pageId)
    expect(observed.pages).toEqual([])
    expect(observed.pageId).toBeUndefined()
    expect(observed.url).toBeUndefined()
    expect(observed.note).toContain("No replacement page was opened")
    expect(context.entries).toHaveLength(2)
    expect(context.entries[1].closed).toBe(false)
    expect((await service.preview("b")).pages.map((page) => page.id)).toEqual([peer.pageId])
    expect((await service.preview("a")).control).toBe("bot")
    await expect(service.giveBack("a", lease.generation)).rejects.toThrow("控制权已改变")
    await expect(
      service.act(
        "a",
        { action: "fill", pageId: original.pageId, role: "textbox", name: "Name", text: "stale" },
        signal()
      )
    ).rejects.toThrow("页面已关闭")
    for (const page of context.entries) expect(page.fill).not.toHaveBeenCalled()
    expect(context.entries[0].goto).toHaveBeenCalledTimes(1)
    expect(waiting.mock.calls).toEqual([[true], [false]])
  })

  it.each(["observe", "navigate", "fill", "upload"] as const)(
    "returns the closed state without replaying queued %s or creating a replacement",
    async (action) => {
      const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
      await service.takeOver("a", pageId)
      const waiting = vi.fn()
      const fileLock = vi.fn(async (operation: () => Promise<string>) => operation()) as BotBrowserFileLock
      const pending = service.act(
        "a",
        {
          action,
          ...(action === "fill" || action === "upload" ? { pageId } : {}),
          url: "https://example.test/must-not-reopen",
          role: "textbox",
          name: "Name",
          text: "must not be replayed",
          fileId: "missing-file.txt"
        },
        signal(),
        waiting,
        fileLock
      )
      await context.entries[0].close()
      const closed = JSON.parse(await pending)
      expect(closed.closed).toBe(action === "fill" || action === "upload" ? pageId : null)
      expect(closed.pages).toEqual([])
      expect(closed.note).toContain("Do not assume the requested user action was completed")
      expect(context.entries).toHaveLength(1)
      expect(context.entries[0].goto).not.toHaveBeenCalled()
      expect(context.entries[0].fill).not.toHaveBeenCalled()
      expect(context.entries[0].setInputFiles).not.toHaveBeenCalled()
      expect(fileLock).not.toHaveBeenCalled()
      expect(waiting.mock.calls).toEqual([[true], [false]])
    }
  )

  it.each(["abort", "shutdown"] as const)(
    "does not turn %s during human control into a successful closed receipt",
    async (reason) => {
      const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
      await service.takeOver("a", pageId)
      const controller = new AbortController()
      const result = service.act("a", { action: "observe", pageId }, controller.signal).then(
        () => "succeeded",
        (error: Error) => error.message
      )
      if (reason === "abort") {
        const closing = context.entries[0].close()
        controller.abort(new Error("acceptance cancelled"))
        await closing
      } else await service.close()
      expect(await result).toBe(reason === "abort" ? "acceptance cancelled" : "浏览器正在退出")
      expect(context.entries).toHaveLength(1)
    }
  )

  it("keeps the exact owned target on an operation failure without waiting for another DOM observation", async () => {
    const owned = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const peer = JSON.parse(await service.act("b", { action: "observe" }, signal()))
    const page = context.entries[0]
    page.address = "https://example.test/previous"
    page.snapshot.mockClear()
    const cause = new Error("page.goto: Timeout 20000ms exceeded")
    page.goto.mockRejectedValueOnce(cause)
    const failure = await service
      .act("a", { action: "navigate", url: "https://example.test/pending" }, signal())
      .catch((error) => error)
    expect(failure).toMatchObject({
      message: cause.message,
      cause,
      pageId: owned.pageId,
      url: "https://example.test/previous"
    })
    expect(page.snapshot).not.toHaveBeenCalled()
    const closed = JSON.parse(
      await service.act("a", { action: "close", pageId: failure.pageId }, signal())
    )
    expect(closed.closed).toBe(owned.pageId)
    expect((await service.preview("b")).pages.map((entry) => entry.id)).toEqual([peer.pageId])
    expect(context.entries).toHaveLength(2)
  })

  it("does not attach page metadata to validation errors or failures overtaken by human control", async () => {
    const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    const invalid = await service
      .act("a", { action: "navigate", pageId, url: "file:///private" }, signal())
      .catch((error) => error)
    expect(invalid.code).toBe("INVALID_INPUT")
    expect(invalid.pageId).toBeUndefined()
    const entered = deferred(),
      gate = deferred()
    const cause = new Error("native operation failed")
    context.entries[0].goto.mockImplementationOnce(async () => {
      entered.resolve()
      await gate.promise
      throw cause
    })
    const pending = service.act(
      "a",
      { action: "navigate", pageId, url: "https://example.test" },
      signal()
    )
    await entered.promise
    const takeover = service.takeOver("a", pageId)
    gate.resolve()
    await expect(pending).rejects.toBe(cause)
    await takeover
    expect((await service.preview("a")).control).toBe("human")
    await service.giveBack("a")
  })

  it("does not retain stale pages after a crash or let a failed takeover block future work", async () => {
    const result = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    await context.close()
    context = new TestContext()
    await expect(service.takeOver("a", result.pageId)).rejects.toThrow("已关闭")
    const fresh = JSON.parse(await service.act("a", { action: "observe" }, signal()))
    expect(fresh.pageId).not.toBe(result.pageId)
    expect((await service.preview("a")).control).toBe("bot")
  })
})

it("keeps B input valid while taking over A invalidates already executed B click", async () => {
  const a = JSON.parse(await service.act("a", { action: "observe" }, signal()))
  const b = JSON.parse(await service.act("b", { action: "observe" }, signal()))
  const entered = deferred(),
    finish = deferred()
  context.entries[1].click.mockImplementation(async () => {
    entered.resolve()
    await finish.promise
  })
  const clicking = service.act(
    "b",
    { action: "click", pageId: b.pageId, role: "button", name: "Go" },
    signal()
  )

  await entered.promise
  const taking = service.takeOver("a", a.pageId)
  finish.resolve()
  await expect(clicking).resolves.toContain(b.pageId)
  await taking
  expect(context.entries[1].click).toHaveBeenCalledOnce()
})


describe("IM browser audience and execution owners", () => {
  const audience = "im-binding--owner"
  const peer = botImBrowserScope("binding", "owner", "peer", "im-peer-root-peer")
  it("keeps peer pages isolated while the original audience previews and controls them", async () => {
    const a = JSON.parse(
      await service.act(audience, { action: "navigate", url: "https://a.example" }, signal())
    )
    const b = JSON.parse(
      await service.act(peer, { action: "navigate", url: "https://b.example" }, signal())
    )
    expect(a.pageId).not.toBe(b.pageId)
    await expect(
      service.act(audience, { action: "close", pageId: b.pageId }, signal())
    ).rejects.toThrow("不属于")
    const view = await service.preview(audience, b.pageId)
    expect(view.pages.map((page) => page.id)).toEqual([a.pageId, b.pageId])
    expect(view.pageId).toBe(b.pageId)
    await service.takeOver(audience, b.pageId)
    expect((await service.preview(audience)).control).toBe("human")
    expect((await service.preview(audience)).pageId).toBe(b.pageId)
    await service.navigateAsHuman(audience, b.pageId, "https://manual.example")
    const generation = (await service.preview(audience)).generation
    await service.giveBack(audience, generation)
    await service.act(audience, { action: "close", pageId: a.pageId }, signal())
    expect(
      JSON.parse(await service.act(peer, { action: "observe", pageId: b.pageId }, signal())).url
    ).toBe("https://manual.example/")
  })

  it("isolates two roots of one executor and reuses the stable thread on continuation", async () => {
    const second = botImBrowserScope("binding", "owner", "peer", "im-peer-next-peer")
    const a = JSON.parse(
      await service.act(peer, { action: "navigate", url: "https://first.example" }, signal())
    )
    const b = JSON.parse(
      await service.act(second, { action: "navigate", url: "https://second.example" }, signal())
    )
    expect(a.pageId).not.toBe(b.pageId)
    const resumed = botImBrowserScope("binding", "owner", "peer", "im-peer-root-peer")
    expect(JSON.parse(await service.act(resumed, { action: "observe" }, signal()))).toMatchObject({
      pageId: a.pageId,
      url: "https://first.example/"
    })
    await expect(
      service.act(second, { action: "close", pageId: a.pageId }, signal())
    ).rejects.toThrow("不属于")
    await service.act(second, { action: "close", pageId: b.pageId }, signal())
    expect((await service.preview(audience)).pages.map((p) => p.id)).toEqual([a.pageId])
  })

  it("does not include a different IM audience or let it take control", async () => {
    const b = JSON.parse(await service.act(peer, { action: "observe" }, signal()))
    const other = "im-other-binding--owner"
    expect((await service.preview(other)).pages).toEqual([])
    await expect(service.preview(other, b.pageId)).rejects.toThrow("不属于")
    await expect(service.takeOver(other, b.pageId)).rejects.toThrow("不属于")
    await service.takeOver(audience, b.pageId)
    const generation = (await service.preview(audience)).generation
    await expect(service.giveBack(other, generation)).rejects.toThrow()
    await service.giveBack(audience, generation)
  })

  it("returns or skips only the delegated help owner and keeps sibling model actions independent", async () => {
    const sibling = `${audience}--sibling`
    const b = JSON.parse(await service.act(peer, { action: "observe" }, signal()))
    const c = JSON.parse(await service.act(sibling, { action: "observe" }, signal()))
    const waiting = vi.fn()
    const help = service.act(
      peer,
      { action: "request_help", pageId: b.pageId, instruction: "Enter a synthetic note" },
      signal(),
      waiting
    )
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(true))
    const state = await service.preview(audience)
    expect(state.pageId).toBe(b.pageId)
    expect(state.helpInstruction).toBe("Enter a synthetic note")
    expect(
      JSON.parse(
        await service.act(
          sibling,
          { action: "navigate", pageId: c.pageId, url: "https://sibling.example" },
          signal()
        )
      ).url
    ).toBe("https://sibling.example/")
    await expect(service.giveBack(audience, state.generation - 1, "skipped")).rejects.toThrow()
    await service.giveBack(audience, state.generation, "skipped")
    expect(JSON.parse(await help).helpSkipped).toBe(true)
    expect(waiting).toHaveBeenLastCalledWith(false)
    expect((await service.preview(sibling)).pages).toHaveLength(1)
  })

  it("routes native close and return to the selected peer without closing the audience's page", async () => {
    const a = JSON.parse(await service.act(audience, { action: "observe" }, signal()))
    const b = JSON.parse(await service.act(peer, { action: "observe" }, signal()))
    await service.takeOver(audience, b.pageId)
    const first = await service.preview(audience)
    await toolbar!(context.entries[1], first.generation, { action: "return" })
    expect((await service.preview(audience)).control).toBe("bot")
    await service.takeOver(audience, b.pageId)
    const state = await service.preview(audience)
    await toolbar!(context.entries[1], state.generation, { action: "close" })
    expect(context.entries[0].closed).toBe(false)
    expect(context.entries[1].closed).toBe(true)
    expect((await service.preview(audience)).control).toBe("bot")
    await expect(service.giveBack(audience, state.generation)).rejects.toThrow("控制权已改变")
    expect(
      JSON.parse(await service.act(audience, { action: "observe", pageId: a.pageId }, signal()))
        .pageId
    ).toBe(a.pageId)
  })

  it.each(["owner", "peer"])("retires scoped pages when their %s Bot is deleted", async (id) => {
    await service.act(peer, { action: "observe" }, signal())
    await service.act("unrelated", { action: "observe" }, signal())
    await service.removeBot(id)
    expect(context.entries[0].closed).toBe(true)
    expect(context.entries[1].closed).toBe(false)
    await expect(service.act(peer, { action: "observe" }, signal())).rejects.toThrow("删除")
  })
})

it.each([undefined, "skipped"] as const)(
  "reopens hidden personal IM helper pages from the original desktop and returns %s",
  async (outcome) => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    const store = new BotStore(db)
    const host = new LocalBotHost(store, { onAvailable: () => () => {}, acquire: () => null })
    const owner = store.create({
      name: "Owner",
      instructions: "",
      color: "#123456",
      modelRef: null
    })
    const peer = store.create({ name: "Peer", instructions: "", color: "#654321", modelRef: null })
    const register = (kind: "dm" | "group") =>
      store.imGateway.register("realm", "principal", {
        id: kind,
        botId: owner.id,
        kind,
        state: "active",
        version: 1,
        label: kind,
        conversationKey: kind,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 900000).toISOString()
      })
    const dm = register("dm"),
      group = register("group")
    service = new BotBrowserService(launch, undefined, (viewer, scope) =>
      host.hasPersonalBrowserScope(viewer, scope)
    )
    const execution = botImBrowserScope(dm.id, owner.id, peer.id, `im-peer-root-${peer.id}`)
    const groupExecution = botImBrowserScope(
      group.id,
      owner.id,
      peer.id,
      `im-peer-group-${peer.id}`
    )
    const controller = new AbortController()
    let help: Promise<string> | undefined
    try {
      const own = JSON.parse(await service.act(owner.id, { action: "observe" }, signal()))
      const page = JSON.parse(await service.act(execution, { action: "observe" }, signal()))
      await service.act(groupExecution, { action: "observe" }, signal())
      const waiting = vi.fn()
      help = service.act(
        execution,
        { action: "request_help", pageId: page.pageId, instruction: "Enter a synthetic note" },
        controller.signal,
        waiting
      )
      void help.catch(() => {})
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(true))
      const direct = await service.preview(botImBrowserScope(dm.id, owner.id))
      expect(context.entries[1].bringToFront).not.toHaveBeenCalled()
      await service.takeOver(owner.id, page.pageId)
      hidden!(context.entries[1], direct.generation)
      await new Promise((resolve) => setImmediate(resolve))
      const view = await service.preview(owner.id)
      expect(view.control).toBe("human")
      expect(view.pageId).toBe(page.pageId)
      expect(view.pages.map((p) => p.id)).toEqual([own.pageId, page.pageId])
      expect((await service.preview(peer.id)).pages).toEqual([])
      await expect(
        service.act(owner.id, { action: "close", pageId: page.pageId }, signal())
      ).rejects.toThrow("不属于")
      await service.takeOver(owner.id)
      expect(context.entries[1].bringToFront).toHaveBeenCalledTimes(2)
      await service.navigateAsHuman(
        owner.id,
        page.pageId,
        "https://manual.example",
        view.generation
      )
      await service.giveBack(owner.id, view.generation, outcome)
      const result = JSON.parse(await help)
      expect(result.url).toBe("https://manual.example/")
      expect(Boolean(result.helpSkipped)).toBe(outcome === "skipped")
      expect(context.entries[0].closed).toBe(false)
      expect(context.entries[2].closed).toBe(false)
      expect(host.hasPersonalBrowserScope(owner.id, groupExecution)).toBe(false)
      expect(host.hasPersonalBrowserScope(peer.id, execution)).toBe(false)
      expect(host.hasPersonalBrowserScope(peer.id, botImBrowserScope(dm.id, peer.id))).toBe(false)
    } finally {
      controller.abort()
      await help?.catch(() => {})
      await service.close()
      await host.stop()
      db.close()
    }
  }
)

it("resumes the same owned page after native dialog closure without replaying the decision", async () => {
  const { pageId } = JSON.parse(await service.act("a", { action: "observe" }, signal()))
  const page = context.entries[0]
  await service.takeOver("a", pageId)
  const dialog = {
    type: () => "confirm",
    message: () => "Continue?",
    accept: vi.fn(),
    dismiss: vi.fn()
  }
  page.emit("dialog", dialog)
  expect(await service.preview("a", pageId)).toMatchObject({
    dialogPending: true,
    image: null
  })
  page.emit("dialogclosed", dialog)
  const recovered = await service.preview("a", pageId)
  expect(recovered).toMatchObject({
    pageId,
    dialogPending: false,
    control: "human"
  })
  expect(recovered.image).toBeTruthy()
  await toolbar!(page, recovered.generation, { action: "reload" })
  expect(page.reload).toHaveBeenCalledOnce()
  await service.giveBack("a", recovered.generation)
  await service.act("a", { action: "click", pageId, role: "button", name: "Continue" }, signal())
  expect(page.click).toHaveBeenCalledOnce()
  expect(dialog.accept).not.toHaveBeenCalled()
  expect(dialog.dismiss).not.toHaveBeenCalled()
  expect(context.entries).toHaveLength(1)
})

it("clears only the exact closed dialog and preserves the other owner and a subsequent identical dialog", async () => {
  const a = JSON.parse(await service.act("a", { action: "observe" }, signal()))
  const b = JSON.parse(await service.act("b", { action: "observe" }, signal()))
  const first = { type: () => "confirm", message: () => "same" }
  const later = { type: () => "confirm", message: () => "same" }
  const peer = { type: () => "confirm", message: () => "same" }
  context.entries[0].emit("dialog", first)
  context.entries[0].emit("dialog", later)
  context.entries[1].emit("dialog", peer)
  context.entries[0].emit("dialogclosed", first)
  expect(await service.preview("a", a.pageId)).toMatchObject({
    dialogPending: true
  })
  context.entries[0].emit("dialogclosed", later)
  expect(await service.preview("a", a.pageId)).toMatchObject({
    dialogPending: false
  })
  expect(await service.preview("b", b.pageId)).toMatchObject({
    dialogPending: true
  })
  context.entries[1].emit("dialogclosed", peer)
  expect(await service.preview("b", b.pageId)).toMatchObject({
    dialogPending: false
  })
})
