import { randomBytes, timingSafeEqual } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { join } from "node:path"

export const PET_OPEN_THREAD_CHANNEL = "agentpet:open-thread"
export const PET_NAVIGATION_READY_CHANNEL = "agentpet:navigation-ready"
const MAX_REQUEST = 4096

export interface PetApproval {
  id: string
  threadId: string
  operation: string
  command: string
  cwd: string
  reason: string
  actions: ("approve" | "reject")[]
}

export interface AgentPetBridgeActions {
  approvals: () => PetApproval[]
  openThread: (threadId: string) => boolean
  confirm: (requestId: string, threadId: string, type: "approve" | "reject") => Promise<string>
}

function respond(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    Connection: "close"
  })
  response.end(body)
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f]/.test(value)
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const declared = Number(request.headers["content-length"])
  if (!Number.isInteger(declared) || declared < 1 || declared > MAX_REQUEST) throw new Error("bad length")
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > declared) throw new Error("oversize request")
    chunks.push(chunk)
  }
  const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("bad object")
  return data as Record<string, unknown>
}

export async function startAgentPetBridge(root: string, actions: AgentPetBridgeActions): Promise<() => void> {
  const secret = randomBytes(32).toString("hex")
  const state = join(root, "agentpet-bridge.json")
  const temp = join(root, `agentpet-bridge-${process.pid}.tmp`)
  const expected = Buffer.from(`Bearer ${secret}`)
  const server = createServer({ maxHeaderSize: MAX_REQUEST, requestTimeout: 5000 }, async (request, response) => {
    try {
      const boundAddress = server.address()
      const authorization = Buffer.from(request.headers.authorization ?? "")
      // Native app only. Never accept browser origins or a non-loopback Host.
      if (!boundAddress || typeof boundAddress === "string" ||
          request.headers.host !== `127.0.0.1:${boundAddress.port}` ||
          request.headers.origin || request.headers["sec-fetch-site"] ||
          authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) {
        respond(response, 403, { error: "forbidden" })
        return
      }
      if (request.method === "GET" && request.url === "/approvals") {
        respond(response, 200, actions.approvals().slice(0, 32))
        return
      }
      if (request.method !== "POST" || !["/open-thread", "/approval"].includes(request.url ?? "")) {
        respond(response, 404, { error: "not-found" })
        return
      }
      const body = await readBody(request)
      if (!validId(body.threadId)) {
        respond(response, 400, { error: "bad-thread" })
      } else if (request.url === "/open-thread") {
        const opened = actions.openThread(body.threadId)
        respond(response, opened ? 200 : 404, { opened })
      } else if (validId(body.requestId) && (body.type === "approve" || body.type === "reject")) {
        const status = await actions.confirm(body.requestId, body.threadId, body.type)
        respond(response, 200, { status })
      } else {
        respond(response, 400, { error: "bad-decision" })
      }
    } catch {
      if (!response.headersSent) respond(response, 400, { error: "invalid-request" })
    }
  })
  try {
    await mkdir(root, { recursive: true })
    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        if (address && typeof address !== "string") resolve(address.port)
        else reject(new Error("no loopback address"))
      })
    })
    await rm(temp, { force: true })
    await writeFile(temp, JSON.stringify({ version: 1, port, token: secret }), { mode: 0o600, flag: "wx" })
    await rename(temp, state)
  } catch (error) {
    server.close()
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }

  return () => {
    server.close()
    server.closeAllConnections()
    void readFile(state, "utf8")
      .then(async buffer => { if (JSON.parse(buffer).token === secret) await rm(state, { force: true }) })
      .catch(() => {})
  }
}
