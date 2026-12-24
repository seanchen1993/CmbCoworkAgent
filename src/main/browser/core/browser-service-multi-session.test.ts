import { describe, expect, it, vi } from "vitest"
import type { BrowserWindow } from "electron"
import { BrowserService } from "./browser-service"

function fakeSession(service: BrowserService, id: string) {
  let url = "about:blank"
  let visible = false
  let destroyed = false
  const contents = {
    isDestroyed: () => destroyed,
    getURL: () => url,
    getTitle: () => id,
    isLoading: () => false,
    invalidate: vi.fn(),
    loadURL: vi.fn(async (next: string) => { url = next }),
    close: vi.fn(() => { destroyed = true }),
    once: vi.fn(),
    navigationHistory: { canGoBack: () => false, canGoForward: () => false }
  }
  const view = {
    webContents: contents,
    getVisible: () => visible,
    setVisible: (next: boolean) => { visible = next },
    getBounds: () => ({ x: 0, y: 0, width: 600, height: 400 }),
    setBounds: vi.fn()
  }
  const session = {
    id, view, isAttached: false, targetReady: Promise.resolve(), workspacePath: null,
    consoleEntries: [], nextConsoleEntryId: 1, consoleEpoch: 1, lastSentConsoleId: 0,
    viewportRevision: 0, viewportId: null, userZoomFactor: 1, deviceScaleFactor: 1,
    deviceViewport: null, documentGeneration: 1
  }
  Object.assign(service, {
    ensureActiveSession: () => {
      Object.assign(service, { activeSession: session })
      return session
    },
    emitState: () => undefined
  })
  return { session, contents, view }
}

describe("Browser Panel session ownership", () => {
  it("keeps task pages out of the default CDP scope", () => {
    const window = {
      isDestroyed: () => false,
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() }
    } as unknown as BrowserWindow
    const root = new BrowserService(() => window)
    const task = root.forSession("thread-a")
    const page = fakeSession(task, "thread-a")
    task.attach({ visible: false })
    expect(root.getAutomationScope().tabs.has(page.contents as never)).toBe(false)
    expect(task.getAutomationScope().tabs.has(page.contents as never)).toBe(true)
    root.disposeAll()
  })

  it("rejects queued operations after a task is deleted", async () => {
    const root = new BrowserService(() => null)
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const running = root.withSessionOperation("thread-a", async () => {
      started.resolve()
      await gate.promise
    })
    await started.promise
    const closing = root.closeDeletedSession("thread-a", async () => undefined)
    const queued = root.withSessionOperation("thread-a", async () => root.forSession("thread-a"))
    gate.resolve()
    await running
    await closing
    await expect(queued).rejects.toThrow("deleted task")
    expect(() => root.forSession("thread-a")).toThrow("deleted task")
    root.disposeAll()
  })
  it("releases a page-less task service and its scoped CDP client immediately", () => {
    const root = new BrowserService(() => null)
    const task = root.forSession("thread-a")
    const client = { close: vi.fn() }
    const clients = new Set([client])
    Object.assign(task, { automationScope: { clients } })
    root.getSessionList()
    expect(client.close).toHaveBeenCalledOnce()
    expect(root.forSession("thread-a")).not.toBe(task)
    root.disposeAll()
  })

  it("waits for an active automation call before releasing a page-less task", () => {
    const root = new BrowserService(() => null)
    const task = root.forSession("thread-a")
    const finish = task.beginAutomation()
    root.getSessionList()
    expect(root.forSession("thread-a")).toBe(task)
    finish()
    expect(root.forSession("thread-a")).not.toBe(task)
    root.disposeAll()
  })

  it("keeps two task pages and their navigation separate while switching visibility", async () => {
    const window = {
      isDestroyed: () => false,
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() }
    } as unknown as BrowserWindow
    const root = new BrowserService(() => window)
    const a = root.forSession("thread-a")
    const b = root.forSession("thread-b")
    const pageA = fakeSession(a, "thread-a")
    const pageB = fakeSession(b, "thread-b")

    a.attach({ visible: true })
    await a.navigate("https://example.com/a")
    b.attach({ visible: true })
    await b.navigate("https://example.com/b")

    expect(pageA.contents.getURL()).toBe("https://example.com/a")
    expect(pageB.contents.getURL()).toBe("https://example.com/b")
    expect(pageA.view.getVisible()).toBe(false)
    expect(pageB.view.getVisible()).toBe(true)
    expect(root.getSessionList().map(state => state.sessionId)).toEqual(["thread-a", "thread-b"])
    expect(a.getWebContents()).toBe(pageA.contents)
    expect(b.getWebContents()).toBe(pageB.contents)
    root.disposeAll()
  })

  it("closes one task session without disposing the other", async () => {
    const window = {
      isDestroyed: () => false,
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() }
    } as unknown as BrowserWindow
    const root = new BrowserService(() => window)
    const a = root.forSession("thread-a")
    const b = root.forSession("thread-b")
    const pageA = fakeSession(a, "thread-a")
    const pageB = fakeSession(b, "thread-b")
    a.attach({ visible: true })
    b.attach({ visible: true })

    root.closeSession("thread-a")
    expect(pageA.contents.close).toHaveBeenCalledOnce()
    expect(pageB.contents.close).not.toHaveBeenCalled()
    expect(root.getSessionList().map(state => state.sessionId)).toEqual(["thread-b"])
    await b.navigate("https://example.com/after-close")
    expect(pageB.contents.getURL()).toBe("https://example.com/after-close")
    root.disposeAll()
  })
})
