import adapterPackage from "@langchain/mcp-adapters/package.json"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import {
  StdioClientTransport,
  type StdioServerParameters
} from "@modelcontextprotocol/sdk/client/stdio.js"
import { waitForAbort } from "../utils/wait-for-abort"
import type { StdioLifecycle } from "./connector-kind"

// Client.connect starts closing on a failed handshake without awaiting it.
// The SDK clears its PID immediately, so later close calls must join that
// first shutdown before a retry or application exit can proceed.
class OwnedStdioTransport extends StdioClientTransport {
  private shutdown?: Promise<void>

  override close(): Promise<void> {
    return (this.shutdown ??= super.close())
  }
}

type Session = {
  transport?: StdioClientTransport
  ready: Promise<Client>
  refresh?: Promise<void>
  initialized?: boolean
  users: number
  timer?: NodeJS.Timeout
}

// One owner per configured provider. Metadata lives in the capability catalog,
// so listing/searching it never holds a lease or refreshes the idle deadline.
export class OnDemandStdio {
  private session?: Session
  private closing?: Promise<void>
  private disposed = false
  private readonly threads = new Map<string, (threadId: string) => boolean>()

  trackThread(threadId: string, busy: (id: string) => boolean): void {
    if (this.policy === "on-demand") return
    this.pruneThreads()
    this.threads.set(threadId, busy)
  }

  private pruneThreads(): void {
    for (const [id, busy] of this.threads) {
      if (!busy(id)) this.threads.delete(id)
    }
  }

  constructor(
    private readonly config: StdioServerParameters | (() => Promise<StdioServerParameters>),
    private readonly policy: StdioLifecycle,
    private readonly publish: (tools: Record<string, unknown>[]) => void
  ) {}

  private open(): Session {
    const client = new Client({ name: adapterPackage.name, version: adapterPackage.version })
    const session: Session = { users: 0, ready: Promise.resolve(client) }
    this.session = session
    client.onclose = () => {
      if (this.session === session) {
        clearTimeout(session.timer)
        this.session = undefined
      }
    }
    session.ready = this.initialize(session, client)
    return session
  }

  private async initialize(session: Session, client: Client): Promise<Client> {
    try {
      // Share interpreter validation with concurrent callers, and never start a retired plugin.
      const config = typeof this.config === "function" ? await this.config() : this.config
      if (this.session !== session) throw new Error("MCP provider was disabled or reconfigured")
      session.transport = new OwnedStdioTransport({
        ...config,
        ...(config.env && { env: { PATH: process.env.PATH ?? "", ...config.env } })
      })
      await client.connect(session.transport)
      await this.readManifest(session, client)
      session.initialized = true
      return client
    } catch (error) {
      if (this.session === session) await this.retire(session)
      throw error
    }
  }

  private async readManifest(session: Session, client: Client): Promise<void> {
    const tools: Record<string, unknown>[] = []
    let cursor: string | undefined
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined)
      tools.push(...page.tools)
      cursor = page.nextCursor
    } while (cursor)
    if (this.session !== session) throw new Error("MCP session closed during discovery")
    this.publish(tools)
  }

  // An explicit lookup can retry an empty catalog (for instance after
  // login). Reuse a live session and coalesce refreshes just like startup.
  async discover(signal?: AbortSignal): Promise<void> {
    const live = this.session?.initialized ? this.session : undefined
    await this.use(async (client) => {
      if (!live || live !== this.session) return
      live.refresh ??= this.readManifest(live, client).finally(() => {
        live.refresh = undefined
      })
      await live.refresh
    }, signal)
  }

  async use<T>(action: (client: Client) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted()
    if (this.closing) await waitForAbort(this.closing, signal)
    signal?.throwIfAborted()
    if (this.disposed) throw new Error("MCP provider was disabled or reconfigured")
    const session = this.session ?? this.open()
    clearTimeout(session.timer)
    session.users++
    // A cancelled wait must not cancel shared discovery or release a lease
    // before the underlying request actually settles.
    const work = session.ready
      .then(async (client) => {
        signal?.throwIfAborted()
        if (this.session !== session) throw new Error("MCP session is closed")
        return action(client)
      })
      .finally(() => {
        session.users--
        this.scheduleIdleClose(session)
      })
    return waitForAbort(work, signal)
  }

  private scheduleIdleClose(session: Session): void {
    if (session.users || this.session !== session || this.policy === "on-demand") return
    const minutes = this.policy === "idle-5m" ? 5 : 10
    session.timer = setTimeout(() => {
      if (this.session !== session || session.users) return
      this.pruneThreads()
      if (this.threads.size) this.scheduleIdleClose(session)
      else void this.retire(session)
    }, minutes * 60_000)
    session.timer.unref()
  }

  private retire(session: Session): Promise<void> {
    clearTimeout(session.timer)
    this.session = undefined
    if (!session.transport) return Promise.resolve()
    this.closing = session.transport
      .close()
      .catch((error) => {
        console.warn("[MCP] Failed to close stdio provider", error)
      })
      .finally(() => {
        this.closing = undefined
      })
    return this.closing
  }

  async close(): Promise<void> {
    this.disposed = true
    await (this.session ? this.retire(this.session) : this.closing)
  }
}
