import { contextBridge, ipcRenderer } from "electron"

type PluginMessageListener = (message: unknown) => void

const listeners = new Set<PluginMessageListener>()
const pluginId = new URL(location.href).host.trim().toLowerCase()
const UI_CLOSE_CHANNEL = "canvas-plugin:ui-close"
const dispatch = (value: unknown) => {
  for (const listener of listeners) listener(value)
}
const postPluginMessage = (message: unknown) => {
  ipcRenderer.send("canvas-plugin:ui-message", { pluginId, value: message })
}
const receiveUiEvent = (_event: Electron.IpcRendererEvent, value: unknown) => {
  dispatch(value)
}

const fetchThroughBroker = async (input: RequestInfo | URL, init?: RequestInit): Promise<{ status: number; headers: Record<string, string>; body: number[] }> => {
  const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
  const requestInit = input instanceof Request && !init ? input : init
  const headers: Record<string, string> = {}
  new Headers(requestInit?.headers ?? (input instanceof Request ? input.headers : undefined)).forEach((value, key) => { headers[key] = value })
  let body: string | Uint8Array | undefined
  if (typeof requestInit?.body === "string") body = requestInit.body
  else if (requestInit?.body instanceof Uint8Array) body = requestInit.body
  else if (requestInit?.body instanceof ArrayBuffer) body = new Uint8Array(requestInit.body)
  else if (input instanceof Request && !requestInit?.body && !["GET", "HEAD"].includes(input.method.toUpperCase())) body = new Uint8Array(await input.clone().arrayBuffer())
  try {
    const result = await ipcRenderer.invoke("canvas-plugin:network-fetch", {
      id: pluginId,
      request: { url: requestUrl, method: requestInit?.method ?? (input instanceof Request ? input.method : "GET"), headers, body }
    }) as { status: number; headers: Record<string, string>; body: Uint8Array | number[] }
    return { status: result.status, headers: result.headers, body: Array.from(result.body) }
  } catch {
    throw new Error("NETWORK_BLOCKED")
  }
}

const bridge = {
  postMessage(message: unknown): void {
    postPluginMessage(message)
  },
  fetch: fetchThroughBroker,
  onMessage(listener: PluginMessageListener): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
  close(): void {
    listeners.clear()
    ipcRenderer.removeListener(`canvas-plugin:ui-event:${pluginId}`, receiveUiEvent)
    ipcRenderer.send(UI_CLOSE_CHANNEL, { pluginId })
  }
}
ipcRenderer.on(`canvas-plugin:ui-event:${pluginId}`, receiveUiEvent)

contextBridge.exposeInMainWorld("canvasPluginUi", bridge)

