import { EventEmitter } from "node:events"
import type { Session, WebContents } from "electron"
import { afterEach, expect, it, vi } from "vitest"
import { ElectronPageScope, type ElectronPageConnection } from "./electron-page-scope"

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function tab(id: string) {
  let attached = false
  let next = 0
  const debug = Object.assign(new EventEmitter(), {
    attach: vi.fn(() => {
      attached = true
    }),
    detach: vi.fn(() => {
      attached = false
    }),
    isAttached: () => attached,
    sendCommand: vi.fn(async (method: string) => {
      if (method === "Target.getTargetInfo")
        return { targetInfo: { targetId: id, type: "page", url: "https://same.test/" } }
      if (method === "Target.attachToTarget") return { sessionId: id + ++next }
      return {}
    })
  })
  const contents = Object.assign(new EventEmitter(), {
    debugger: debug,
    isDestroyed: () => false,
    close: vi.fn()
  })
  return { contents: contents as unknown as WebContents, debug }
}

function commands(connection: ElectronPageConnection) {
  const events: { method: string; params: any }[] = []
  let next = 0
  const pending = new Map<number, (reply: any) => void>()
  connection.onmessage = (response: any) => {
    if (!response.id) events.push(response)
    else pending.get(response.id)?.(response)
  }
  return {
    events,
    send(method: string, params = {}, sessionId?: string): Promise<any> {
      const id = ++next
      return new Promise((resolve) => {
        pending.set(id, resolve)
        connection.send({ id, method, params, sessionId })
      })
    }
  }
}

it("attaches the workbench first, excludes other scopes and releases only the closing client's debugger", async () => {
  const profile = new EventEmitter() as unknown as Session
  const ordinary = tab("ordinary"),
    extra = tab("extra"),
    bot = tab("bot")
  const create = async (): Promise<WebContents> => {
    throw new Error("unused")
  }
  const workbench = new ElectronPageScope(
    () => profile,
    create,
    false,
    undefined,
    () => ordinary.contents
  )
  const bots = new ElectronPageScope(() => profile, create, true)
  workbench.add(extra.contents)
  workbench.add(ordinary.contents)
  bots.add(bot.contents)
  const first = workbench.connect(),
    second = workbench.connect(),
    worker = bots.connect()
  const a = commands(first),
    b = commands(second),
    c = commands(worker)
  await Promise.all([a, b, c].map((c) => c.send("Target.setAutoAttach", { autoAttach: true })))
  expect(a.events.map((e) => e.params.targetInfo.targetId)).toEqual(["ordinary", "extra"])
  expect(
    (await c.send("Target.getTargets")).result.targetInfos.map((t: any) => t.targetId)
  ).toEqual(["bot"])
  expect((await a.send("Target.closeTarget", { targetId: "bot" })).error).toBeDefined()
  expect((await c.send("Runtime.evaluate", {}, a.events[0].params.sessionId)).error).toBeDefined()
  expect(bot.contents.close).not.toHaveBeenCalled()
  first.close()
  expect(ordinary.debug.detach).not.toHaveBeenCalled()
  expect(
    (await b.send("Page.getLayoutMetrics", {}, b.events[0].params.sessionId)).error
  ).toBeUndefined()
  second.close()
  expect(ordinary.debug.detach).toHaveBeenCalledOnce()
  expect(bot.debug.detach).not.toHaveBeenCalled()
  worker.close()
  expect(profile.listenerCount("will-download")).toBe(0)
})

it("identifies stalled CDP commands without logging arguments and clears their timers on settlement", async () => {
  vi.useFakeTimers()
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  const page = tab("cold-page")
  const profile = new EventEmitter() as unknown as Session
  const scope = new ElectronPageScope(() => profile, async () => page.contents, false)
  scope.add(page.contents)
  const connection = scope.connect()
  const client = commands(connection)
  await client.send("Target.setAutoAttach", { autoAttach: true })
  const sessionId = client.events[0].params.sessionId
  const gate = Promise.withResolvers<Record<string, never>>()
  page.debug.sendCommand.mockImplementationOnce(() => gate.promise)
  const pending = client.send("Runtime.evaluate", { expression: "private-page-content" }, sessionId)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    "[内置浏览器][CDP] command still pending",
    { method: "Runtime.evaluate", pageSession: true, elapsedMs: 10_000 }
  )
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private-page-content")
  gate.resolve({})
  await pending
  await client.send("Page.getFrameTree", {}, sessionId)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(warn).toHaveBeenCalledOnce()
  connection.close()
  expect(vi.getTimerCount()).toBe(0)
})

it("cancels pending command diagnostics when the CDP connection closes", async () => {
  vi.useFakeTimers()
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  const page = tab("cold-page")
  const profile = new EventEmitter() as unknown as Session
  const scope = new ElectronPageScope(() => profile, async () => page.contents, false)
  scope.add(page.contents)
  const connection = scope.connect()
  const client = commands(connection)
  await client.send("Target.setAutoAttach", { autoAttach: true })
  const gate = Promise.withResolvers<Record<string, never>>()
  page.debug.sendCommand.mockImplementationOnce(() => gate.promise)
  connection.send({ id: 2, method: "Runtime.evaluate", sessionId: client.events[0].params.sessionId })
  connection.close()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(warn).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
  gate.resolve({})
})
