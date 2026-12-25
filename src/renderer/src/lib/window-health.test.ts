import { expect, it, vi } from "vitest"

it("observes faults while muted, limits bursts, omits sensitive values and cleans up", async () => {
  vi.useFakeTimers()
  const send = vi.fn()
  const target = Object.assign(new EventTarget(), {
    electron: { ipcRenderer: { send } },
    setInterval,
    clearInterval
  })
  vi.stubGlobal("window", target)
  const native = vi.spyOn(console, "error").mockImplementation(() => {})
  try {
    const { installWindowHealth, reportWindowFault, reportSlowUpdate } =
      await import("./window-health")
    const dispose = installWindowHealth()
    console.error = vi.fn()
    const error = new TypeError("secret")
    error.stack = "TypeError: secret\n at https://secret/app.js:12:45"
    target.dispatchEvent(Object.assign(new Event("error"), { error }))
    target.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: "secret" }))
    expect(native).toHaveBeenCalledWith("[WindowHealth]", "error", "TypeError", "12:45")
    expect(native).toHaveBeenCalledWith("[WindowHealth]", "unhandledrejection", "unknown", "")
    const { AppErrorBoundary } = await import("../components/app/AppErrorBoundary")
    const boundary = new AppErrorBoundary({ children: "application" })
    const local = vi.spyOn(boundary, "setState").mockImplementation(() => {})
    boundary.componentDidCatch(error, { componentStack: "secret component" })
    expect(local).toHaveBeenCalledWith({ componentStack: "secret component" })
    expect(native).toHaveBeenCalledWith("[WindowHealth]", "react", "TypeError", "12:45")
    expect(console.error).not.toHaveBeenCalled()
    for (let i = 0; i < 100; i++) reportWindowFault("react", error)
    expect(native).toHaveBeenCalledTimes(10)
    expect(JSON.stringify(native.mock.calls)).not.toContain("secret")
    vi.advanceTimersByTime(5000)
    expect(send).toHaveBeenCalledWith("diagnostics:heartbeat")
    reportSlowUpdate(0, "patch")
    reportSlowUpdate(0, "patch")
    expect(native).toHaveBeenCalledTimes(11)
    dispose()
    vi.advanceTimersByTime(60_000)
    target.dispatchEvent(new Event("error"))
    expect(native).toHaveBeenCalledTimes(11)
    expect(send).toHaveBeenCalledTimes(1)
  } finally {
    native.mockRestore()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})

it("keeps the app mounted on dialog failure even for a hostile thrown value", async () => {
  const { AppErrorBoundary } = await import("../components/app/AppErrorBoundary")
  const thrown = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error("getter")
      }
    }
  )
  const boundary = new AppErrorBoundary({ children: "dialog", fallbackHidden: true })
  boundary.state = { ...boundary.state, ...AppErrorBoundary.getDerivedStateFromError(thrown) }
  expect(boundary.state.errorMessage).toBe("Unknown error")
  expect(boundary.render()).toBeNull()
  const app = new AppErrorBoundary({ children: "application" })
  app.state = boundary.state
  expect(app.render()).not.toBeNull()
})
