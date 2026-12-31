import { BUILTIN_BROWSER_LOG_PREFIX } from "../../../shared/browser-types"
import type { Server } from "node:http"
import type { BrowserService } from "../core/browser-service"
import { workbenchCdpUrl } from "./browser-cdp"

/** The managed MCP sees only ordinary browser pages. Bot automation never uses a network listener. */
export async function listenWorkbenchBrowser(
  port: number,
  service: BrowserService
): Promise<() => void> {
  const [{ createServer }, { WebSocketServer, WebSocket }] = await Promise.all([
    import("node:http"),
    import("ws")
  ])
  const server: Server = createServer((_request, response) => {
    response.writeHead(404).end()
  })
  const sockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 32 * 1024 * 1024
  })
  const endpoint = new URL(workbenchCdpUrl(port))
  server.on("upgrade", (request, socket, head) => {
    if (
      request.headers.host !== endpoint.host ||
      request.url !== endpoint.pathname ||
      request.headers.origin ||
      request.headers["sec-fetch-site"]
    ) {
      socket.destroy()
      return
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      const started = Date.now()
      console.info(`${BUILTIN_BROWSER_LOG_PREFIX}[CDP] workbench connection opened`)
      const connection = service.getAutomationScope().connect()
      connection.onmessage = (message) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message))
      }
      connection.onclose = () => ws.close()
      ws.on("message", (bytes) => {
        try {
          const message = JSON.parse(bytes.toString())
          if (!message || !Number.isSafeInteger(message.id) || typeof message.method !== "string")
            throw new Error()
          connection.send(message)
        } catch {
          ws.close(1003)
        }
      })
      ws.on("error", () => connection.close())
      ws.on("close", () => {
        console.info(`${BUILTIN_BROWSER_LOG_PREFIX}[CDP] workbench connection closed`, {
          elapsedMs: Date.now() - started
        })
        connection.close()
      })
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", resolve)
  })
  server.unref()
  return () => {
    for (const ws of sockets.clients) ws.terminate()
    sockets.close()
    server.close()
  }
}
