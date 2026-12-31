import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TerminalWebglRenderer } from "./terminal-webgl-renderer"

const addons = vi.hoisted(() => [] as Array<{ dispose: ReturnType<typeof vi.fn>; loss?: () => void }>)
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    dispose = vi.fn()
    loss?: () => void
    constructor() { addons.push(this) }
    onContextLoss(listener: () => void) { this.loss = listener }
  }
}))

describe("terminal WebGL visibility", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal("window", {
      requestIdleCallback: (fn: () => void) => setTimeout(fn, 1),
      cancelIdleCallback: clearTimeout
    })
  })
  afterEach(() => {
    addons.length = 0
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("keeps the same addon across brief tab switches and releases it once after inactivity", () => {
    const terminal = { loadAddon: vi.fn() }
    const renderer = new TerminalWebglRenderer(terminal)
    renderer.setVisible(true)
    vi.advanceTimersByTime(1)
    renderer.setVisible(false)
    vi.advanceTimersByTime(59_999)
    renderer.setVisible(true)
    vi.advanceTimersByTime(60_000)
    expect(addons).toHaveLength(1)
    expect(addons[0].dispose).not.toHaveBeenCalled()

    renderer.setVisible(false)
    vi.advanceTimersByTime(45_000)
    renderer.setVisible(false)
    vi.advanceTimersByTime(15_000)
    expect(addons[0].dispose).toHaveBeenCalledOnce()
    renderer.setVisible(true)
    expect(terminal.loadAddon).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(1)
    expect(terminal.loadAddon).toHaveBeenCalledTimes(2)
    renderer.dispose()
    expect(addons[1].dispose).toHaveBeenCalledOnce()
  })

  it("cancels activation when hidden or closed and leaves a lost context on the DOM renderer", () => {
    const renderer = new TerminalWebglRenderer({ loadAddon: vi.fn() })
    renderer.setVisible(true)
    renderer.setVisible(false)
    vi.advanceTimersByTime(5)
    expect(addons).toHaveLength(0)
    renderer.setVisible(true)
    vi.advanceTimersByTime(1)
    addons[0].loss?.()
    renderer.setVisible(false)
    renderer.setVisible(true)
    vi.advanceTimersByTime(70_000)
    expect(addons).toHaveLength(1)
    expect(addons[0].dispose).toHaveBeenCalledOnce()
    const closing = new TerminalWebglRenderer({ loadAddon: vi.fn() })
    closing.setVisible(true)
    closing.dispose()
    vi.advanceTimersByTime(1)
    expect(addons).toHaveLength(1)
  })
})
