import { setTimeout as delay } from "node:timers/promises"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js"
import type { Connection, StreamableHTTPConnection } from "@langchain/mcp-adapters"
import adapterPackage from "@langchain/mcp-adapters/package.json"
import { waitForAbort } from "../utils/wait-for-abort"

export class McpToolDiscoveryError extends Error {}

type Discovery = { client: Client; tools: Array<Record<string, unknown>> }

async function listTools(client: Client, signal: AbortSignal): Promise<Discovery["tools"]> {
  const tools: Discovery["tools"] = []
  let cursor: string | undefined
  do {
    signal.throwIfAborted()
    const page = await client.listTools(cursor ? { cursor } : undefined)
    tools.push(...page.tools)
    cursor = page.nextCursor
  } while (cursor)
  return tools
}

function httpStatus(error: unknown): number | undefined {
  const code = (error as { code?: unknown })?.code
  if (typeof code === "number") return code
  const match = error instanceof Error && error.message.match(/\(HTTP (\d{3})\)/)
  return match ? Number(match[1]) : undefined
}

/** Own the transport before SDK start/initialize, including an SSE stream awaiting its endpoint. */
export class CapabilityProviderClient {
  private readonly lifetime = new AbortController()
  private transport?: Transport
  private ready?: Promise<Client>
  private closing?: Promise<void>

  constructor(private readonly config: Connection) {}

  discover(): Promise<Discovery> {
    this.lifetime.signal.throwIfAborted()
    const discovery = this.connect()
    this.rememberClient(discovery.then(result => result.client))
    return discovery
  }

  getClient(): Promise<Client> {
    this.lifetime.signal.throwIfAborted()
    return this.ready ?? this.discover().then(result => result.client)
  }

  private rememberClient(ready: Promise<Client>): void {
    this.ready = ready
    void ready.catch(() => {
      if (this.ready === ready) this.ready = undefined
    })
  }

  close(): Promise<void> {
    this.lifetime.abort()
    this.closing ??= this.transport?.close() ?? Promise.resolve()
    return this.closing
  }

  private async attempt(transport: Transport, reconnect?: StreamableHTTPConnection["reconnect"]): Promise<Discovery> {
    const signal = this.lifetime.signal
    signal.throwIfAborted()
    const client = new Client({ name: adapterPackage.name, version: adapterPackage.version })
    // Client.connect can also initiate a close on failure. Both owners must await
    // the same stdio reap, including its bounded SIGTERM/SIGKILL escalation.
    const close = transport.close.bind(transport)
    let closing: Promise<void> | undefined
    transport.close = () => closing ??= close()
    this.transport = transport
    try {
      await waitForAbort(client.connect(transport), signal)
      const tools = await waitForAbort(listTools(client, signal), signal).catch(error => {
        signal.throwIfAborted()
        throw new McpToolDiscoveryError("MCP tools/list failed", { cause: error })
      })
      signal.throwIfAborted()
      if (reconnect?.enabled) {
        client.onclose = () => {
          if (signal.aborted || this.transport !== transport) return
          this.rememberClient(this.reconnect(reconnect))
        }
      }
      return { client, tools }
    } catch (error) {
      await transport.close()
      if (this.transport === transport) this.transport = undefined
      throw error
    }
  }

  private async reconnect(options: NonNullable<StreamableHTTPConnection["reconnect"]>): Promise<Client> {
    let lastError: unknown = new Error("MCP provider disconnected")
    for (let i = 0; i < (options.maxAttempts ?? 3); i++) {
      await delay(options.delayMs ?? 1000, undefined, { signal: this.lifetime.signal })
      try {
        return (await this.connect()).client
      } catch (error) {
        this.lifetime.signal.throwIfAborted()
        lastError = error
      }
    }
    throw lastError
  }

  private async connect(): Promise<Discovery> {
    const config = this.config
    if ("command" in config) {
      return this.attempt(new StdioClientTransport({
        command: config.command, args: config.args,
        ...(config.env && { env: { PATH: process.env.PATH ?? "", ...config.env } })
      }))
    }
    const url = new URL(config.url)
    const options = { requestInit: { headers: config.headers }, authProvider: config.authProvider }
    const sse = (endpoint: URL) =>
      this.attempt(new SSEClientTransport(endpoint, options), config.reconnect)
    if (config.transport === "sse" || config.type === "sse") return sse(url)
    const reconnect = config.reconnect
    try {
      return await this.attempt(new StreamableHTTPClientTransport(url, {
        ...options,
        ...(reconnect && { reconnectionOptions: {
          initialReconnectionDelay: reconnect.delayMs ?? 1000,
          maxReconnectionDelay: reconnect.delayMs ?? 30_000,
          reconnectionDelayGrowFactor: 1.5,
          maxRetries: reconnect.enabled === false ? 0 : reconnect.maxAttempts ?? 2
        } })
      }))
    } catch (error) {
      this.lifetime.signal.throwIfAborted()
      if (error instanceof McpToolDiscoveryError) throw error
      const status = httpStatus(error)
      if (config.automaticSSEFallback === false || status === undefined || status < 400 || status >= 500) {
        throw error
      }
      const endpoints = [url]
      if (url.pathname.endsWith("/mcp")) {
        const alternate = new URL(url)
        alternate.pathname = url.pathname.slice(0, -3) + "sse"
        endpoints.push(alternate)
      }
      const failures = [error]
      for (const endpoint of endpoints) {
        try {
          return await sse(endpoint)
        } catch (fallbackError) {
          this.lifetime.signal.throwIfAborted()
          if (fallbackError instanceof McpToolDiscoveryError) throw fallbackError
          failures.push(fallbackError)
        }
      }
      const message = status === 401 ? "MCP authentication failed (HTTP 401)" : `MCP handshake failed (HTTP ${status})`
      throw new AggregateError(failures, message)
    }
  }
}
