import { EventEmitter } from "node:events"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { configureWorkspaceThreadReaders } from "./workspace-thread-readers"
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

  readonly releaseDatabase = vi.fn()

  postMessage(request: { type: string; requestId: number }): void {
    if (request.type === "shutdown") {
      this.emit("message", { type: "shutdown-complete" })
    } else if (request.type === "release-database") {
      this.releaseDatabase()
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
  configureWorkspaceThreadReaders(() => null, () => false)
  vi.useRealTimers()
})

it.each(["unbound", "closed"])(
  "reuses both existing foreground readers and retires them when the workspace is %s",
  async (reason) => {
    let bound = true
    let destroyed = false
    const window = {
      isVisible: () => true, isMinimized: () => false, isDestroyed: () => destroyed
    }
    const getWindow = vi.fn(() => window)
    configureWorkspaceThreadReaders(getWindow, () => bound)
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

    bound = reason !== "unbound"
    destroyed = reason === "closed"
    await vi.advanceTimersByTimeAsync(60_001)
    expect(metadata.terminate).toHaveBeenCalledOnce()
    expect(messages.terminate).toHaveBeenCalledOnce()

    bound = true
    destroyed = false
    await vi.advanceTimersByTimeAsync(120_000)
    expect(factories.metadata).toHaveBeenCalledOnce()
    expect(factories.messages).toHaveBeenCalledOnce()
  }
)

it("closes both retained readers immediately during workbench shutdown", async () => {
  configureWorkspaceThreadReaders(() => ({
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

it.each(["hidden", "minimized"])(
  "releases each idle database once while %s and reuses the reader on either side of restore",
  async (visibility) => {
    let background = true
    let bound = true
    configureWorkspaceThreadReaders(() => ({
      isVisible: () => !(background && visibility === "hidden"),
      isMinimized: () => background && visibility === "minimized",
      isDestroyed: () => false
    }), () => bound)
    const metadata = new ReaderWorker()
    const messages = new ReaderWorker()
    factories.metadata.mockReturnValue(metadata)
    factories.messages.mockReturnValue(messages)

    await readThreadSummaryPageInWorker({}, 1)
    await readThreadMessagesPageInWorker("selected", {}, 2)
    await vi.advanceTimersByTimeAsync(180_001)
    expect(metadata.releaseDatabase).toHaveBeenCalledOnce()
    expect(messages.releaseDatabase).toHaveBeenCalledOnce()

    await readThreadSummaryPageInWorker({}, 2)
    await vi.advanceTimersByTimeAsync(60_001)
    expect(metadata.releaseDatabase).toHaveBeenCalledTimes(2)
    expect(messages.releaseDatabase).toHaveBeenCalledOnce()
    background = false
    await readThreadMessagesPageInWorker("selected", {}, 1)
    await vi.advanceTimersByTimeAsync(60_001)
    expect(messages.releaseDatabase).toHaveBeenCalledOnce()
    expect(factories.metadata).toHaveBeenCalledOnce()
    expect(factories.messages).toHaveBeenCalledOnce()
    expect(metadata.terminate).not.toHaveBeenCalled()
    expect(messages.terminate).not.toHaveBeenCalled()

    background = true
    bound = false
    await vi.advanceTimersByTimeAsync(60_001)
    expect(metadata.terminate).toHaveBeenCalledOnce()
    expect(messages.terminate).toHaveBeenCalledOnce()
  }
)

it("waits until in-flight reads have settled before releasing hidden databases", async () => {
  configureWorkspaceThreadReaders(() => ({
    isVisible: () => false, isMinimized: () => false, isDestroyed: () => false
  }), () => true)
  const workers = [new ReaderWorker(), new ReaderWorker()]
  const responses: (() => void)[] = []
  for (const worker of workers) {
    const respond = worker.postMessage.bind(worker)
    worker.postMessage = (request) => {
      if (request.type.startsWith("read-")) responses.push(() => respond(request))
      else respond(request)
    }
  }
  factories.metadata.mockReturnValue(workers[0])
  factories.messages.mockReturnValue(workers[1])
  const reads = Promise.all([readThreadSummaryPageInWorker(), readThreadMessagesPageInWorker("a")])
  await vi.advanceTimersByTimeAsync(120_000)
  expect(responses).toHaveLength(2)
  for (const worker of workers) expect(worker.releaseDatabase).not.toHaveBeenCalled()
  for (const respond of responses) respond()
  await reads
  await vi.advanceTimersByTimeAsync(60_001)
  for (const worker of workers) expect(worker.releaseDatabase).toHaveBeenCalledOnce()
  await Promise.all([closeThreadMetadataHydrationWorker(), closeThreadMessageHydrationWorker()])
  for (const worker of workers) expect(worker.terminate).toHaveBeenCalledOnce()
})

it("retires a reader with a broken control port and reopens on the next read", async () => {
  configureWorkspaceThreadReaders(() => ({
    isVisible: () => false, isMinimized: () => false, isDestroyed: () => false
  }), () => true)
  const broken = new ReaderWorker()
  broken.releaseDatabase.mockImplementation(() => { throw new Error("closed port") })
  const replacement = new ReaderWorker()
  factories.metadata.mockReturnValueOnce(broken).mockReturnValueOnce(replacement)
  await readThreadSummaryPageInWorker()
  await vi.advanceTimersByTimeAsync(60_001)
  expect(broken.terminate).toHaveBeenCalledOnce()
  await readThreadSummaryPageInWorker()
  await vi.advanceTimersByTimeAsync(60_001)
  expect(replacement.releaseDatabase).toHaveBeenCalledOnce()
  expect(replacement.terminate).not.toHaveBeenCalled()
  expect(factories.metadata).toHaveBeenCalledTimes(2)
})
