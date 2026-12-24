export type BrowserPressure = "normal" | "high" | "critical"
type Reclaim = (pressure: Exclude<BrowserPressure, "normal">) => Promise<void>

// Electron reports KiB. On macOS exclude reclaimable file caches from pressure.
// A low sample only permits an earlier idle check, never a forced close.
export function systemBrowserPressure(): BrowserPressure {
  const stats = process.getSystemMemoryInfo?.()
  if (!stats?.total) return "normal"
  const available = stats.free + Math.max(stats.purgeable || 0, stats.fileBacked || 0)
  if (available < Math.min(stats.total * 0.03, 384 * 1024)) return "critical"
  if (available < Math.min(stats.total * 0.08, 1024 * 1024)) return "high"
  return "normal"
}

/** Shared capacity for Bot and Browser Panel native pages. Each service owns its
 * pages and reclaim callbacks; changes here must preserve both lifecycles. */
export class BrowserResources {
  private count = 0
  private timer?: ReturnType<typeof setInterval>
  private checking = false
  private readonly candidates = { delivered: new Set<Reclaim>(), hidden: new Set<Reclaim>() }

  constructor(private readonly pressure = systemBrowserPressure) {}

  canAllocate(): boolean {
    if (this.count >= 32 || (this.count >= 6 && this.pressure() === "critical")) {
      void this.check()
      return false
    }
    return true
  }

  checkCapacity(): void {
    if (!this.canAllocate()) throw new Error("浏览器资源紧张，请关闭暂时不用的网页后重试")
  }

  trackPage(): () => void {
    this.count++
    let released = false
    return () => {
      if (released) return
      released = true
      this.count--
    }
  }

  watch(kind: keyof BrowserResources["candidates"], reclaim: Reclaim): () => void {
    this.candidates[kind].add(reclaim)
    if (!this.timer) {
      this.timer = setInterval(() => void this.check(), 30_000)
      this.timer.unref?.()
    }
    return () => {
      this.candidates[kind].delete(reclaim)
      if (!this.candidates.delivered.size && !this.candidates.hidden.size) {
        clearInterval(this.timer)
        this.timer = undefined
      }
    }
  }

  async check(): Promise<void> {
    if (this.checking) return
    this.checking = true
    try {
      let sampledCount = this.count
      let pressure = this.pressure()
      for (const kind of ["delivered", "hidden"] as const) {
        for (const release of [...this.candidates[kind]]) {
          // No additional system query for every protected/ineligible tab.
          if (sampledCount !== this.count) {
            sampledCount = this.count
            pressure = this.pressure()
          }
          const level = pressure === "normal" && this.count >= 24 ? "high" : pressure
          if (level === "normal") return
          if (!this.candidates[kind].has(release)) continue
          try {
            await release(level)
          } catch {
            // A page can disappear during inspection. Other scopes still get a turn.
          }
        }
      }
    } catch {
      // Normal lifecycle timers remain authoritative if a probe loses its page.
    } finally {
      this.checking = false
    }
  }
}

export const browserResources = new BrowserResources()
