import { EventEmitter } from "node:events"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { configureForegroundThreadReaders } from "./foreground-thread-readers"
import {
  closeThreadMetadataHydrationWorker, readThreadSummaryPageInWorker
} from "../thread-metadata-hydration/client"
import {
  closeThreadMessageHydrationWorker, readThreadMessagesPageInWorker
} from "../thread-message-hydration/client"

const factories = vi.hoisted(() => ({ metadata: vi.fn(), messages: vi.fn() }))
vi.mock("../thread-metadata-hydration/thread-metadata-hydration-worker?nodeWorker",
  () => ({ default: factories.metadata }))
vi.mock("../thread-message-hydration/thread-message-hydration-worker?nodeWorker",
  () => ({ default: factories.messages }))
vi.mock("../storage", () => ({
  getDbPath: () => ":memory:", peekThreadCheckpointDir: () => undefined
}))

class ReaderWorker extends EventEmitter {
  unref = vi.fn()
  terminate = vi.fn(async () => 0)

  postMessage(request: { type: string; requestId: number }): void {
    if (request.type === "shutdown") {
      this.emit("message", { type: "shutdown-complete" })
    } else if (request.type === "read-list-page") {
      this.emit("message", {
        ok: true, requestId: request.requestId, type: "read-list-page-result",
        threads: [], hasMore: false, beforeThreadId: null, beforeUpdatedAt: null
      })
    } else {
      this.emit("message", {
        ok: true, requestId: request.requestId, page: { messages: [] }, stats: {}
      })
    }
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
})

afterEach(async () => {
  await Promise.all([closeThreadMetadataHydrationWorker(), closeThreadMessageHydrationWorker()])
  configureForegroundThreadReaders(() => null, () => false)
  vi.useRealTimers()
})

it.each(["hidden", "minimized", "unbound", "closed"])(
  "reuses both existing foreground readers and retires them when the workspace is %s",
  async (reason) => {
    let visible = true
    let minimized = false
    let bound = true
    let destroyed = false
    const window = {
      isVisible: () => visible, isMinimized: () => minimized, isDestroyed: () => destroyed
    }
    const getWindow = vi.fn(() => window)
    configureForegroundThreadReaders(getWindow, () => bound)
    const metadata = new ReaderWorker()
    const messages = new ReaderWorker()
    factories.metadata.mockReturnValue(metadata)
    factories.messages.mockReturnValue(messages)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(factories.metadata).not.toHaveBeenCalled()
    expect(factories.messages).not.toHaveBeenCalled()

    await readThreadSummaryPageInWorker({ limit: 10 })
    await vi.advanceTimersByTimeAsync(60_001)
    expect(factories.messages).not.toHaveBeenCalled()
    await readThreadMessagesPageInWorker("selected")
    await vi.advanceTimersByTimeAsync(60_001)
    expect(metadata.terminate).not.toHaveBeenCalled()
    expect(messages.terminate).not.toHaveBeenCalled()

    getWindow.mockClear()
    await readThreadSummaryPageInWorker({ limit: 10 })
    await readThreadMessagesPageInWorker("selected")
    expect(getWindow).not.toHaveBeenCalled()
    expect(factories.metadata).toHaveBeenCalledOnce()
    expect(factories.messages).toHaveBeenCalledOnce()

    visible = reason !== "hidden"
    minimized = reason === "minimized"
    bound = reason !== "unbound"
    destroyed = reason === "closed"
    await vi.advanceTimersByTimeAsync(60_001)
    expect(metadata.terminate).toHaveBeenCalledOnce()
    expect(messages.terminate).toHaveBeenCalledOnce()

    visible = true
    minimized = false
    bound = true
    destroyed = false
    await vi.advanceTimersByTimeAsync(120_000)
    expect(factories.metadata).toHaveBeenCalledOnce()
    expect(factories.messages).toHaveBeenCalledOnce()
  }
)

it("closes both retained readers immediately during workbench shutdown", async () => {
  configureForegroundThreadReaders(() => ({
    isVisible: () => true, isMinimized: () => false, isDestroyed: () => false
  }), () => true)
  const metadata = new ReaderWorker()
  const messages = new ReaderWorker()
  factories.metadata.mockReturnValue(metadata)
  factories.messages.mockReturnValue(messages)
  await readThreadSummaryPageInWorker()
  await readThreadMessagesPageInWorker("selected")
  await vi.advanceTimersByTimeAsync(60_001)
  await Promise.all([closeThreadMetadataHydrationWorker(), closeThreadMessageHydrationWorker()])
  expect(metadata.terminate).toHaveBeenCalledOnce()
  expect(messages.terminate).toHaveBeenCalledOnce()
})

