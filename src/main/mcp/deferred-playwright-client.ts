import { MultiServerMCPClient, type Connection } from "@langchain/mcp-adapters"

type ServerClient = NonNullable<Awaited<ReturnType<MultiServerMCPClient["getClient"]>>>

/** A separate adapter keeps discovery of other servers from starting the browser CLI. */
export class DeferredPlaywrightClient {
  private session?: Promise<{ adapter: MultiServerMCPClient; client: ServerClient }>
  private closed = false

  constructor(
    private readonly providerKey: string,
    private readonly config: Connection
  ) {}

  async getClient(): Promise<ServerClient> {
    if (this.closed) throw new Error("Browser MCP connection has been closed")
    const session = (this.session ??= this.connect())
    try {
      const { client } = await session
      if (this.closed) throw new Error("Browser MCP connection has been closed")
      return client
    } catch (error) {
      if (this.session === session) this.session = undefined
      throw error
    }
  }

  private async connect() {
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
        this.session = undefined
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
    // The adapter registers the transport after the handshake. Wait for it
    // before closing so disabling the connector during startup cannot orphan it.
    const session = await this.session?.catch(() => undefined)
    await session?.adapter.close()
  }
}
