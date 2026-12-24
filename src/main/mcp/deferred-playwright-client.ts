import { MultiServerMCPClient, type Connection } from "@langchain/mcp-adapters"
import { getGlobalBrowserService } from "../browser/core/browser-service-registry"

type ServerClient = NonNullable<Awaited<ReturnType<MultiServerMCPClient["getClient"]>>>

/** A separate adapter keeps discovery of other servers from starting the browser CLI. */
export class DeferredPlaywrightClient {
  private readonly scoped = new Map<string, DeferredPlaywrightClient>()
  private session?: Promise<{ adapter: MultiServerMCPClient; client: ServerClient }>
  private closed = false
  private users = 0
  private timer?: ReturnType<typeof setTimeout>
  private retiring?: Promise<void>

  constructor(
    private readonly providerKey: string,
    private readonly config: Connection,
    private readonly browserSessionId?: string
  ) {}

  forSession(sessionId: string): DeferredPlaywrightClient {
    if (this.closed) throw new Error("Browser MCP connection has been closed")
    if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(sessionId)) throw new Error("Invalid Browser session ID")
    let client = this.scoped.get(sessionId)
    if (client) return client
    if (this.config.transport !== "stdio") throw new Error("Browser connector requires stdio")
    const args = this.config.args?.map((arg) => {
      if (!arg.startsWith("--cdp-endpoint=")) return arg
      const url = new URL(arg.slice("--cdp-endpoint=".length))
      url.pathname += `/${encodeURIComponent(sessionId)}`
      return `--cdp-endpoint=${url.toString()}`
    })
    client = new DeferredPlaywrightClient(this.providerKey, { ...this.config, args }, sessionId)
    this.scoped.set(sessionId, client)
    return client
  }

  async releaseSession(sessionId: string): Promise<void> {
    const client = this.scoped.get(sessionId)
    if (!client) return
    this.scoped.delete(sessionId)
    await client.close()
  }

  /** Includes startup, retries and cancellations. Never retire the transport mid-call. */
  async use<T>(invoke: () => Promise<T>): Promise<T> {
    clearTimeout(this.timer)
    this.users++
    const browser = getGlobalBrowserService()
    try {
      const run = async (): Promise<T> => {
        const finish = (this.browserSessionId ? browser?.forSession(this.browserSessionId) : browser)
          ?.beginAutomation?.()
        try {
          return await invoke()
        } finally {
          finish?.()
        }
      }
      return this.browserSessionId && browser?.withSessionOperation
        ? await browser.withSessionOperation(this.browserSessionId, run)
        : await run()
    } finally {
      this.users--
      this.armIdle()
    }
  }

  private armIdle(): void {
    if (this.closed || this.users || !this.session) return
    this.timer = setTimeout(() => {
      if (this.users || this.closed || !this.session) return
      const service = getGlobalBrowserService()
      const target = this.browserSessionId
        ? service?.getExistingSession?.(this.browserSessionId)
        : service
      if (target && !(this.browserSessionId
        ? target.canRetireIdleConnection()
        : target.canReleaseAutomation())) {
        this.armIdle()
        return
      }
      // Keep the tool catalog and allow the next call to reconnect. This client
      // owns just the bundled Playwright transport, never another provider.
      const old = this.session
      this.session = undefined
      this.retiring = old.then(({ adapter }) => adapter.close()).catch(() => {
        console.warn("[MCP] Could not close the idle Playwright connection")
      })
    }, 60_000)
    this.timer.unref?.()
  }

  async getClient(): Promise<ServerClient> {
    if (this.retiring) await this.retiring
    if (this.closed) throw new Error("Browser MCP connection has been closed")
    const session = (this.session ??= this.connect(() => {
      if (this.session === session) this.session = undefined
    }))
    try {
      const { client } = await session
      if (this.closed) throw new Error("Browser MCP connection has been closed")
      return client
    } catch (error) {
      if (this.session === session) this.session = undefined
      throw error
    }
  }

  private async connect(disconnected: () => void) {
    const adapter = new MultiServerMCPClient({
      onConnectionError: "throw",
      throwOnLoadError: false,
      useStandardContentBlocks: true,
      mcpServers: { [this.providerKey]: this.config }
    })
    try {
      const client = await adapter.getClient(this.providerKey)
      if (!client) throw new Error("Browser MCP client is unavailable")
      const previousOnClose = client.onclose
      client.onclose = () => {
        disconnected()
        previousOnClose?.()
      }
      return { adapter, client }
    } catch (error) {
      await adapter.close()
      throw error
    }
  }

  async close(): Promise<void> {
    this.closed = true
    await Promise.all([...this.scoped.values()].map((client) => client.close()))
    this.scoped.clear()
    clearTimeout(this.timer)
    await this.retiring
    // The adapter registers the transport after the handshake. Wait for it
    // before closing so disabling the connector during startup cannot orphan it.
    const session = await this.session?.catch(() => undefined)
    await session?.adapter.close()
  }
}
