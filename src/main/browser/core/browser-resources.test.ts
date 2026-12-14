import { describe, expect, it, vi } from "vitest"
import { BrowserResources, type BrowserPressure } from "./browser-resources"

describe("shared browser pressure", () => {
  it("tries delivered pages first and stops before touching the workbench when pressure clears", async () => {
    const resources = new BrowserResources(() => "normal")
    const pages = Array.from({ length: 24 }, () => resources.trackPage())
    const hidden = vi.fn(async () => {})
    const unwatch = resources.watch("hidden", hidden)
    const reclaim = vi.fn(async () => { pages[0](); pages[0]() })
    const stop = resources.watch("delivered", reclaim)
    try {
      await resources.check()
      expect(reclaim).toHaveBeenCalledExactlyOnceWith("high")
      expect(hidden).not.toHaveBeenCalled()
      resources.trackPage()
      stop()
      await resources.check()
      expect(hidden).toHaveBeenCalledExactlyOnceWith("high")
    } finally { stop(); unwatch() }
  })

  it("does not overlap checks or let a stale probe starve the next scope", async () => {
    const resources = new BrowserResources(() => "critical")
    const first = vi.fn(async () => { throw new Error("gone") })
    const hidden = vi.fn(async () => {})
    const off = [resources.watch("hidden", hidden), resources.watch("delivered", first)]
    try {
      await Promise.all([resources.check(), resources.check()])
      expect(first).toHaveBeenCalledOnce()
      expect(hidden).toHaveBeenCalledExactlyOnceWith("critical")
    } finally { off.forEach(stop => stop()) }
  })

  it("limits new native pages only until pressure or page count recovers", () => {
    let pressure: BrowserPressure = "critical"
    const resources = new BrowserResources(() => pressure)
    const pages = Array.from({ length: 6 }, () => resources.trackPage())
    expect(resources.canAllocate()).toBe(false)
    pages[0]()
    expect(resources.canAllocate()).toBe(true)
    pressure = "high"
    for (let i = 5; i < 32; i++) {
      resources.checkCapacity()
      resources.trackPage()
    }
    expect(() => resources.checkCapacity()).toThrow("资源紧张")
    pages[1]()
    expect(resources.canAllocate()).toBe(true)
  })
})
