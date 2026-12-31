import { randomUUID } from "node:crypto"
import type { Locator, Page } from "playwright"

const CHUNK_SIZE = 24_000

export class PageChangedDuringObservation extends Error {
  constructor() {
    super("观察期间页面已改变，请重新观察")
  }
}

/** Page/lease-qualified handles wrap Playwright's own ARIA refs, not new selectors. */
export class PageObservation {
  private prefix = randomUUID()
  private refs = new Map<string, string>()
  private snapshot: { id: string; text: string } | undefined

  private cached?: { revision: string; expires: number }

  constructor(
    protected readonly page: Page,
    private readonly revision?: () => Promise<string | null>
  ) {
    // Includes child-frame navigation: an iframe's old refs must not address its
    // replacement document. The host also invalidates on human control changes.
    page.on("framenavigated", () => this.invalidate())
    page.on("frameattached", () => this.invalidate())
    page.on("framedetached", () => this.invalidate())
    page.on("close", () => this.invalidate())
  }

  invalidate(): void {
    this.prefix = randomUUID()
    this.refs.clear()
    this.snapshot = undefined
    this.cached = undefined
  }

  /** Input can change accessibility state without a DOM mutation. Keep refs for
   * the action itself, but never reuse its pre-action observation. */
  markChanged(): void {
    this.cached = undefined
  }

  async observe(cursor?: string): Promise<{
    content: string
    truncated: boolean
    nextCursor?: string
  }> {
    if (cursor) {
      const [id, rawOffset, extra] = cursor.split(":")
      const offset = Number(rawOffset)
      if (
        !this.snapshot ||
        id !== this.snapshot.id ||
        extra !== undefined ||
        !Number.isSafeInteger(offset) ||
        offset <= 0 ||
        offset >= this.snapshot.text.length
      )
        throw new Error("页面读取游标已失效或属于其他页面，请重新观察当前页面")
      return this.chunk(offset)
    }
    const prefix = this.prefix
    const revision = await this.revision?.().catch(() => null)
    if (prefix !== this.prefix) throw new PageChangedDuringObservation()
    if (
      revision &&
      this.snapshot &&
      this.cached?.revision === revision &&
      performance.now() < this.cached.expires
    )
      return this.chunk(0)
    this.cached = undefined
    const result = await this.page.ariaSnapshot({ mode: "ai" })
    const unchanged = revision && revision === (await this.revision?.().catch(() => null))
    if (prefix !== this.prefix) throw new PageChangedDuringObservation()
    const text = this.bindRefs(result)
    this.snapshot = { id: randomUUID(), text }
    if (revision && unchanged) this.cached = { revision, expires: performance.now() + 1500 }
    return this.chunk(0)
  }

  private chunk(offset: number) {
    const snapshot = this.snapshot!
    let end = Math.min(offset + CHUNK_SIZE, snapshot.text.length)
    if (end < snapshot.text.length) {
      const newline = snapshot.text.lastIndexOf("\n", end)
      if (newline > offset) end = newline + 1
    }
    const truncated = end < snapshot.text.length
    return {
      content: snapshot.text.slice(offset, end),
      truncated,
      ...(truncated ? { nextCursor: `${snapshot.id}:${end}` } : {})
    }
  }

  locator(ref: string): Locator {
    const raw = this.refs.get(ref)
    if (!raw) throw new Error("元素引用已失效或属于其他页面，请重新观察当前页面并使用返回的 ref")
    return this.page.locator(`aria-ref=${raw}`)
  }

  /** Workbench actions may request a subtree or a different depth. They
   * own a separate observation and must not issue refs for a replaced frame. */
  protected async readSnapshot(
    root: Page | Locator,
    options: { boxes?: boolean; depth?: number; signal?: AbortSignal }
  ) {
    const prefix = this.prefix
    const result = await root.ariaSnapshot({ ...options, mode: "ai" })
    if (prefix !== this.prefix) throw new PageChangedDuringObservation()
    return this.bindRefs(result)
  }

  private bindRefs(result: string): string {
    const refs = new Map<string, string>()
    const text = result.replace(/\[ref=([^\]\s]+)\]/g, (_match, raw: string) => {
      const ref = `${this.prefix}:${raw}`
      refs.set(ref, raw)
      return `[ref=${ref}]`
    })
    this.refs = refs
    return text
  }
}
