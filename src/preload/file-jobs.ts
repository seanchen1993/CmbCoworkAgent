import { ipcRenderer } from "electron"
import type { FileJobsApi } from "../shared/file-jobs"
import { MAX_ATTACHMENT_FILE_BYTES } from "../shared/file-attachment"

/** Keep the OS clipboard in the isolated world. The page can claim a bitmap once,
 * during a real paste, and receives its bytes only after the host reserves its size. */
export function createFileJobsBridge(): FileJobsApi {
  let canPaste = false
  const held = new Map<string, Blob>()
  if (typeof window !== "undefined") window.addEventListener("paste", event => {
    canPaste = event.isTrusted && window === window.top
    setTimeout(() => { canPaste = false }, 0)
  }, true)
  return {
    reserveJobs: (scope, items, existing) => ipcRenderer.invoke("file-jobs:reserve", scope, items, existing),
    activateJob: ticket => ipcRenderer.invoke("file-jobs:activate", ticket),
    runJob: (ticket, bytes, maxLength) => ipcRenderer.invoke("file-jobs:run", ticket, bytes, maxLength),
    cancelJob: ticket => ipcRenderer.invoke("file-jobs:cancel", ticket),
    acceptJob: ticket => ipcRenderer.invoke("file-jobs:accept", ticket),
    async clipboardImage() {
      if (!canPaste || !navigator.clipboard?.read) return null
      canPaste = false
      if (held.size >= 8) throw new Error("待处理的剪贴板图片已满")
      await ipcRenderer.invoke("file-jobs:allow-paste")
      const clipboard = await navigator.clipboard.read()
      for (const item of clipboard) {
        const mime = item.types.find(type => ["image/png", "image/webp", "image/jpeg"].includes(type))
        if (!mime) continue
        const data = await item.getType(mime)
        if (!data.size || data.size > MAX_ATTACHMENT_FILE_BYTES) throw new Error("剪贴板图片不能为空或超过 5 MiB")
        const token = crypto.randomUUID()
        held.set(token, data)
        setTimeout(() => held.delete(token), 120_000)
        return { token, filename: "粘贴图片." + (mime === "image/jpeg" ? "jpg" : mime.slice(6)), size: data.size }
      }
      return null
    },
    async readClipboardImage(token, ticket) {
      const blob = held.get(token)
      held.delete(token)
      if (!blob) throw new Error("剪贴板图片已失效，请重新粘贴")
      await ipcRenderer.invoke("file-jobs:allow-clipboard-bytes", ticket, blob.size)
      return blob.arrayBuffer()
    },
    forgetClipboardImage(token) { held.delete(token) }
  }
}
