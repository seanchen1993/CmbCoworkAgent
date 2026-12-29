import { createServer, type IncomingMessage, type Server, type ServerResponse } from "http"
import { randomUUID } from "crypto"
import type { AddressInfo } from "net"

interface LocalService {
  invoke(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
  listTools?(): Promise<unknown[]>
}

interface BridgeCallRequest {
  idOrAlias: string
  args?: Record<string, unknown>
}

function writeJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  res.statusCode = statusCode
  res.setHeader("content-type", "application/json; charset=utf-8")
  res.end(JSON.stringify(payload))
}

async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = []
  let bytes = 0

  for await (const chunk of req) {
    bytes += chunk.length
    // Drain the upload without buffering excess data so the caller can read the 413.
    if (bytes > limit) continue
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }

  if (bytes > limit) return undefined
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString("utf-8"))
}

function isAuthorized(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization
  return header === `Bearer ${token}`
}

export class LocalCallBridge {
  private server: Server | null = null
  private readonly pending = new Set<AbortController>()
  private token = randomUUID()
  private baseUrl = ""

  constructor(
    private readonly service: LocalService,
    private readonly maxRequestBytes = Infinity,
    private readonly cancelOnDisconnect = false
  ) {}

  async start(): Promise<{ bridgeUrl: string; token: string }> {
    if (this.server && this.baseUrl) {
      return {
        bridgeUrl: this.baseUrl,
        token: this.token
      }
    }

    this.server = createServer(async (req, res) => {
      try {
        if (!isAuthorized(req, this.token)) {
          writeJson(res, 401, { error: "Unauthorized" })
          return
        }

        if (req.method === "POST" && req.url === "/meta" && this.service.listTools) {
          const response = {
            tools: await this.service.listTools()
          }
          writeJson(res, 200, response)
          return
        }

        if (req.method === "POST" && req.url === "/call") {
          const body = await readJson(req, this.maxRequestBytes)
          if (body === undefined) {
            writeJson(res, 413, { error: "Request too large" })
            return
          }
          const payload = body as BridgeCallRequest
          if (res.destroyed || !this.server?.listening) return
          if (!this.cancelOnDisconnect) {
            const result = await this.service.invoke(payload.idOrAlias, payload.args ?? {})
            writeJson(res, 200, { result })
            return
          }
          const controller = new AbortController()
          const cancel = () => controller.abort()
          this.pending.add(controller)
          res.once("close", cancel)
          try {
            const result = await this.service.invoke(
              payload.idOrAlias,
              payload.args ?? {},
              controller.signal
            )
            if (!controller.signal.aborted) writeJson(res, 200, { result })
          } finally {
            res.off("close", cancel)
            this.pending.delete(controller)
          }
          return
        }

        writeJson(res, 404, { error: "Not found" })
      } catch (error) {
        if (res.destroyed) return
        const message = error instanceof Error ? error.message : String(error)
        writeJson(res, 500, { error: message })
      }
    })

    await new Promise<void>((resolve, reject) => {
      this.server?.once("error", reject)
      this.server?.listen(0, "127.0.0.1", () => {
        resolve()
      })
    })

    const address = this.server.address() as AddressInfo | null
    if (!address) {
      throw new Error("Local bridge failed to bind to a local port")
    }

    this.baseUrl = `http://127.0.0.1:${address.port}`

    return {
      bridgeUrl: this.baseUrl,
      token: this.token
    }
  }

  async close(): Promise<void> {
    if (!this.server?.listening) return

    const server = this.server
    this.server = null
    this.baseUrl = ""
    for (const controller of this.pending) controller.abort()
    this.pending.clear()

    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }
}
