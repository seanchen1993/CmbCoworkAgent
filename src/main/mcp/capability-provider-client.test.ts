import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { once } from "node:events"
import type { AddressInfo } from "node:net"
import { expect, it } from "vitest"
import { CapabilityProviderClient } from "./capability-provider-client"

async function listen(handle: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handle)
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }
}

it.each(["http", "sse", "fallback"] as const)(
  "discovers paginated schemas and preserves credentials over %s",
  async (mode) => {
    const requests: string[] = []
    const auth: Array<string | undefined> = []
    const clientNames: string[] = []
    let stream: ServerResponse | undefined
    const endpoint = await listen(async (req, res) => {
      requests.push(`${req.method} ${req.url}`)
      auth.push(req.headers.authorization)
      if (mode === "fallback" && req.url === "/mcp") {
        res.writeHead(404).end()
        return
      }
      if (req.method === "GET") {
        if (mode === "http") {
          res.writeHead(405).end()
          return
        }
        stream = res
        res.writeHead(200, { "Content-Type": "text/event-stream" })
        res.write("event: endpoint\ndata: /messages\n\n")
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString())
      if (id === undefined) {
        res.writeHead(202).end()
        return
      }
      let result
      if (method === "initialize") {
        clientNames.push(params.clientInfo.name)
        result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: "test", version: "1" } }
      } else {
        const name = params?.cursor ? "second" : "first"
        result = { tools: [{ name, inputSchema: { type: "object" } }],
          ...(params?.cursor ? {} : { nextCursor: "next" }) }
      }
      const json = JSON.stringify({ jsonrpc: "2.0", id, result })
      if (mode === "http") res.writeHead(200, { "Content-Type": "application/json" }).end(json)
      else {
        stream!.write(`event: message\ndata: ${json}\n\n`)
        res.writeHead(202).end()
      }
    })
    const config = {
      url: endpoint.url + (mode === "sse" ? "/sse" : "/mcp"),
      headers: { Authorization: "Bearer fixture" },
      ...(mode === "sse" && { transport: "sse" as const }),
      reconnect: { enabled: true, maxAttempts: 2, delayMs: 10 }
    }
    const owner = new CapabilityProviderClient(config)
    try {
      const { client, tools } = await owner.discover()
      expect(tools.map(tool => tool.name)).toEqual(["first", "second"])
      expect(await owner.getClient()).toBe(client)
      if (mode === "sse") {
        // Exercise an unexpected close after publication with reconnect enabled.
        await client.transport!.close()
        const replacement = await owner.getClient()
        expect(replacement).not.toBe(client)
        expect(replacement.getServerVersion()?.name).toBe("test")
      }
      if (mode === "fallback") expect(requests.slice(0, 3)).toEqual([
        "POST /mcp", "GET /mcp", "GET /sse"
      ])
      expect(clientNames).toEqual(Array(mode === "sse" ? 2 : 1).fill("@langchain/mcp-adapters"))
      expect(auth.every(header => header === "Bearer fixture")).toBe(true)
    } finally {
      await owner.close()
      await endpoint.close()
    }
  }
)

it.each(["http", "sse"] as const)(
  "cancels the pending %s handshake, including SSE before its endpoint arrives",
  async (transport) => {
    const started = Promise.withResolvers<void>()
    const disconnected = Promise.withResolvers<void>()
    const endpoint = await listen((_req, res) => {
      res.on("close", disconnected.resolve)
      if (transport === "sse") {
        res.writeHead(200, { "Content-Type": "text/event-stream" })
        res.write(": awaiting endpoint\n\n")
      }
      started.resolve()
    })
    const owner = new CapabilityProviderClient({ transport, url: endpoint.url })
    try {
      const discovery = expect(owner.discover()).rejects.toThrow()
      await started.promise
      await owner.close()
      await Promise.all([discovery, disconnected.promise])
    } finally {
      await owner.close()
      await endpoint.close()
    }
  }
)

it("does not enter SSE fallback for a tools/list failure after a successful HTTP handshake", async () => {
  const requests: string[] = []
  const endpoint = await listen(async (req, res) => {
    requests.push(req.method ?? "")
    if (req.method === "GET") {
      res.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString())
    if (method === "tools/list") {
      res.writeHead(403).end()
      return
    }
    if (id === undefined) {
      res.writeHead(202).end()
      return
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      jsonrpc: "2.0", id, result: { protocolVersion: params.protocolVersion,
        capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } }
    }))
  })
  const owner = new CapabilityProviderClient({ url: endpoint.url + "/mcp" })
  try {
    await expect(owner.discover()).rejects.toThrow("tools/list failed")
    // A stateless HTTP client may open its normal SSE stream once. A transport
    // fallback would add a GET on /sse or a second GET on /mcp.
    expect(requests.filter(method => method === "GET").length).toBeLessThanOrEqual(1)
  } finally {
    await owner.close()
    await endpoint.close()
  }
})
