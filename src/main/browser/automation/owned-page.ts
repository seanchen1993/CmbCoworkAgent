import { randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import type { Locator, Page } from "playwright"

// Reuse the MCP handlers shipped with the application's existing Playwright.
// Do not create an MCP BrowserContext: its tab discovery, downloads and lifetime
// belong to the workbench, whereas this adapter only receives one owned Page.
interface McpTool {
  schema: { name: string; inputSchema: { parse(input: unknown): unknown } }
  handle(context: unknown, input: unknown, response: unknown): Promise<void>
}
const supportedTools = new Set([
  "browser_click",
  "browser_type",
  "browser_hover",
  "browser_drag",
  "browser_select_option",
  "browser_fill_form",
  "browser_press_key",
  "browser_wait_for",
  "browser_evaluate"
])
let cachedTools: Map<string, McpTool> | undefined

function loadTools(): Map<string, McpTool> {
  if (cachedTools) return cachedTools
  const requireFromHere = createRequire(import.meta.url)
  const { tools: playwrightTools } = requireFromHere(
    "playwright-core/lib/coreBundle"
  ) as typeof import("playwright-core/lib/coreBundle")
  cachedTools = new Map(
    (playwrightTools.browserTools as McpTool[])
      .filter((tool) => supportedTools.has(tool.schema.name))
      .map((tool) => [tool.schema.name, tool])
  )
  return cachedTools
}
const CHUNK_SIZE = 24_000
const SNAPSHOT_REF = /\[ref=([^\]\s]+)\]/g

function chunkEnd(text: string, offset: number): number {
  const end = Math.min(offset + CHUNK_SIZE, text.length)
  if (end === text.length) return end
  const newline = text.lastIndexOf("\n", end - 1)
  return newline > offset ? newline + 1 : end
}

/** Page/lease-qualified handles wrap Playwright's own ARIA refs, not new selectors. */
export class OwnedPageAutomation {
  private prefix = randomUUID()
  private refs = new Map<string, string>()
  private snapshot: { id: string; text: string } | undefined

  constructor(private readonly page: Page) {
    // Includes child-frame navigation: an iframe's old refs must not address its
    // replacement document. The host also invalidates on human control changes.
    page.on("framenavigated", () => this.invalidate())
    page.on("close", () => this.invalidate())
  }

  invalidate(): void {
    this.prefix = randomUUID()
    this.refs.clear()
    this.snapshot = undefined
  }

  async observe(
    cursor?: string,
    { firstChunkOnly = false } = {}
  ): Promise<{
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
    const result = await this.page.ariaSnapshot({ mode: "ai" })
    if (prefix !== this.prefix) throw new Error("观察期间页面已改变，请重新观察")
    const refs = new Map<string, string>()
    // Desktop Chrome only exposes the first chunk. Don't rewrite or index the rest.
    const source = firstChunkOnly ? result.slice(0, CHUNK_SIZE + 1) : result
    const text = source.replace(SNAPSHOT_REF, (_match, raw: string) => {
      const ref = `${prefix}:${raw}`
      refs.set(ref, raw)
      return `[ref=${ref}]`
    })
    if (firstChunkOnly) {
      const end = chunkEnd(text, 0)
      const truncated = end < text.length || source.length < result.length
      let content = text.slice(0, end)
      const lastRef = content.lastIndexOf("[ref=")
      if (truncated && lastRef >= 0 && content.indexOf("]", lastRef) < 0) {
        content = content.slice(0, lastRef)
      }
      // Detach retained substrings from the potentially large browser response.
      content = Buffer.from(content, "utf16le").toString("utf16le")
      this.snapshot = undefined
      this.refs = new Map()
      for (const [, ref] of content.matchAll(SNAPSHOT_REF)) {
        const raw = refs.get(ref)
        if (raw) this.refs.set(ref, ref.slice(prefix.length + 1))
      }
      return { content, truncated }
    }
    this.refs = refs
    this.snapshot = { id: randomUUID(), text }
    return this.chunk(0)
  }

  private chunk(offset: number) {
    const snapshot = this.snapshot!
    const end = chunkEnd(snapshot.text, offset)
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

  async run(name: string, input: Record<string, unknown>, check: () => void): Promise<string[]> {
    if (!supportedTools.has(name)) throw new Error(`不支持的浏览器动作：${name}`)
    check()
    const tool = loadTools().get(name)
    if (!tool) throw new Error(`不支持的浏览器动作：${name}`)
    const results: string[] = []
    const context = {
      lookupSecret: (value: string) => ({ value, code: JSON.stringify(value) }),
      ensureTab: async () => {
        check()
        return tab
      },
      currentTabOrDie: () => {
        check()
        return tab
      }
    }
    const targetLocator = async ({ target: ref }: { target: string }) => {
      check()
      // A handler can issue several inputs (e.g. type, then Enter). Re-check
      // ownership and the reference between inputs, including after a dialog
      // released the host's action lock or a navigation replaced the document.
      const locator = new Proxy(this.locator(ref), {
        get: (target, property) => {
          const value = Reflect.get(target, property)
          if (typeof value !== "function") return value
          return (...args: unknown[]) => {
            check()
            this.locator(ref)
            return Reflect.apply(value, target, args)
          }
        }
      })
      return {
        locator,
        resolved: "",
        selector: `aria-ref=${this.refs.get(ref)}`
      }
    }
    const tab = {
      page: this.page,
      context,
      modalStates: () => [], // The host arbitrates dialogs before invoking us.
      targetLocator,
      targetLocators: (targets: { target: string }[]) => Promise.all(targets.map(targetLocator)),
      actionTimeoutOptions: {}, // Keep the owned context’s existing default timeout.
      waitForCompletion: async (operation: () => Promise<unknown>) => {
        check()
        // Locator actions retain Playwright's actionability/auto-waiting. Dialog
        // racing and cancellation are owned by the host, with one event listener.
        await operation()
      }
    }
    const response = {
      addCode: () => {},
      addAction: () => {},
      setIncludeSnapshot: () => {}, // The host returns the owned page's fresh snapshot.
      addError: (error: string) => {
        throw new Error(error)
      },
      addTextResult: (text: string) => {
        results.push(text)
      },
      addResult: async (
        _title: string,
        text: string,
        { suggestedFilename }: { suggestedFilename?: string } = {}
      ) => {
        if (suggestedFilename) throw new Error("浏览器输出文件必须经过当前工作目录的文件工具")
        if (text) results.push(text)
        return {}
      }
    }
    // Keep Bot's existing ref-only contract. New upstream selector targets are
    // never accepted from the caller; all targets still resolve through our map.
    const params = {
      ...input,
      target: input.ref,
      startTarget: input.startRef,
      endTarget: input.endRef,
      ...(Array.isArray(input.fields)
        ? {
            fields: input.fields.map((field) => ({
              ...field,
              target: field.ref
            }))
          }
        : {})
    }
    const parsed = tool.schema.inputSchema.parse(params) as Record<string, unknown>
    if (name === "browser_wait_for" && input.text && input.textGone) {
      // Playwright 1.64 races these conditions. Keep Bot's existing contract:
      // loading must disappear before the expected result is checked.
      await tool.handle(context, { ...parsed, text: undefined }, response)
      check()
      await tool.handle(context, { ...parsed, textGone: undefined }, response)
    } else {
      await tool.handle(context, parsed, response)
    }
    return results
  }
}
