import { BUILTIN_BROWSER_LOG_PREFIX } from "../../shared/browser-types"
import { MultiServerMCPClient, type Connection } from "@langchain/mcp-adapters"
import { getGlobalBrowserService } from "../browser/core/browser-service-registry"

type ServerClient = NonNullable<Awaited<ReturnType<MultiServerMCPClient["getClient"]>>>

/** A separate adapter keeps discovery of other servers from starting the browser CLI. */
export class DeferredPlaywrightClient {
  private session?: Promise<{ adapter: MultiServerMCPClient; client: ServerClient }>
  private closed = false
  private users = 0
  private timer?: ReturnType<typeof setTimeout>
  private retiring?: Promise<void>

  constructor(
    private readonly providerKey: string,
    private readonly config: Connection
  ) {}

  /** Includes startup, retries and cancellations. Never retire the transport mid-call. */
  async use<T>(invoke: () => Promise<T>, toolName?: string): Promise<T> {
    const started = Date.now()
    const coldStart = !this.session
    clearTimeout(this.timer)
    this.users++
    console.info(`${BUILTIN_BROWSER_LOG_PREFIX}[MCP] tool started`, {
      toolName,
      coldStart,
      activeCalls: this.users
    })
    const finish = getGlobalBrowserService()?.beginAutomation?.()
    try {
      const result = await invoke()
      console.info(`${BUILTIN_BROWSER_LOG_PREFIX}[MCP] tool completed`, {
        toolName,
        coldStart,
        elapsedMs: Date.now() - started
      })
      return result
    } catch (error) {
      console.warn(`${BUILTIN_BROWSER_LOG_PREFIX}[MCP] tool failed`, {
        toolName,
        coldStart,
        elapsedMs: Date.now() - started,
        code: error && typeof error === "object" && "code" in error ? error.code : undefined
      })
      throw error
    } finally {
      finish?.()
      this.users--
      this.armIdle()
    }
  }

  private armIdle(): void {
    if (this.closed || this.users || !this.session) return
    this.timer = setTimeout(() => {
      if (this.users || this.closed || !this.session) return
      const service = getGlobalBrowserService()
      if (service && !service.canReleaseAutomation()) {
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
    const started = Date.now()
    console.info(`${BUILTIN_BROWSER_LOG_PREFIX}[MCP] connecting stdio client`)
    const adapter = new MultiServerMCPClient({
      onConnectionError: "throw",
      throwOnLoadError: false,
      useStandardContentBlocks: true,
      mcpServers: { [this.providerKey]: this.config }
    })
    try {
      const client = await adapter.getClient(this.providerKey)
      if (!client) throw new Error("Browser MCP client is unavailable")
      console.info(`${BUILTIN_BROWSER_LOG_PREFIX}[MCP] stdio client ready`, { elapsedMs: Date.now() - started })
      const previousOnClose = client.onclose
      client.onclose = () => {
        console.info(`${BUILTIN_BROWSER_LOG_PREFIX}[MCP] stdio client closed`, {
          elapsedMs: Date.now() - started
        })
        disconnected()
        previousOnClose?.()
      }
      return { adapter, client }
    } catch (error) {
      console.warn(`${BUILTIN_BROWSER_LOG_PREFIX}[MCP] stdio connection failed`, {
        elapsedMs: Date.now() - started
      })
      await adapter.close()
      throw error
    }
  }

  async close(): Promise<void> {
    this.closed = true
    clearTimeout(this.timer)
    await this.retiring
    // The adapter registers the transport after the handshake. Wait for it
    // before closing so disabling the connector during startup cannot orphan it.
    const session = await this.session?.catch(() => undefined)
    await session?.adapter.close()
  }
}
