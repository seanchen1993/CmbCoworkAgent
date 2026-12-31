import { net, type Session } from "electron"
import { Readable } from "node:stream"

// Electron's redirect event provides Location even when Fetch would hide an opaque redirect.
export function fetchCanvasAsset(
  session: Session,
  url: string,
  init: RequestInit
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const signal = init.signal
    signal?.throwIfAborted()
    const request = net.request({
      url,
      session,
      method: "GET",
      credentials: "include",
      redirect: "manual"
    })
    const abort = () => {
      request.abort()
      reject(signal?.reason)
    }
    signal?.addEventListener("abort", abort, { once: true })
    request.once("close", () => signal?.removeEventListener("abort", abort))
    request.once("error", reject)
    request.once("abort", () => reject(new Error("资源请求已取消")))
    request.once("redirect", (status, _method, location) => {
      resolve(new Response(null, { status, headers: { location } }))
      request.abort()
    })
    request.once("response", (incoming) => {
      if (incoming.statusCode < 200 || incoming.statusCode > 599) {
        request.abort()
        reject(new Error("资源响应状态无效"))
        return
      }
      const headers = new Headers()
      for (const [name, value] of Object.entries(incoming.headers))
        for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item)
      const readable = incoming as unknown as Readable
      const noBody = [204, 205, 304].includes(incoming.statusCode)
      const body = noBody ? null : (Readable.toWeb(readable) as ReadableStream<Uint8Array>)
      if (noBody) readable.resume()
      const response = new Response(body, { headers, status: incoming.statusCode })
      Object.defineProperty(response, "url", { value: url })
      resolve(response)
    })
    if (signal?.aborted) abort()
    else request.end()
  })
}
