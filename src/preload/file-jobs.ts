import { ipcRenderer, webUtils } from "electron"
import { readFileJobBytes } from "../shared/read-file-job"
import type { FileJobsApi } from "../shared/file-jobs"
import { MAX_ATTACHMENT_IMAGE_BYTES, MAX_ATTACHMENT_PICKER_FILES, MAX_ATTACHMENT_TOTAL_BYTES } from "../shared/file-attachment"

/** Keep the OS clipboard in the isolated world. The page can claim a bitmap once,
 * during a real paste, and receives its bytes only after the host reserves its size. */
export function createFileJobsBridge(): FileJobsApi {
  let canPaste = false
  const held = new Map<string, Blob>()
  const reading = new Map<string, AbortController>()
  if (typeof window !== "undefined") window.addEventListener("paste", event => {
    canPaste = event.isTrusted && window === window.top
    setTimeout(() => { canPaste = false }, 0)
  }, true)
  return {
    attachmentQa: process.env.CMB_DESKTOP_ATTACHMENT_QA_DISABLED === "1" ? undefined : {
      list: target => ipcRenderer.invoke("file-jobs:qa-list", target),
      read: (target,id) => ipcRenderer.invoke("file-jobs:qa-read", target, id),
      remove: (target,id) => ipcRenderer.invoke("file-jobs:qa-remove", target, id),
      release: ticket => ipcRenderer.invoke("file-jobs:qa-release", ticket)
    },
    readBotDraftDocument: (ticket, inputId) => ipcRenderer.invoke("file-jobs:read-bot-document", ticket, inputId),
    previewOriginal: (ticket, scope, file) => ipcRenderer.invoke("file-jobs:preview-original", ticket, scope, file),
    closeDraftPreview: ticket => ipcRenderer.invoke("file-jobs:close-preview", ticket),
    releaseDraftDocument: ticket => ipcRenderer.invoke("file-jobs:release-document", ticket),
    allocateDraft: (scope, files, tickets) => ipcRenderer.invoke("file-jobs:allocate", scope, files, tickets),
    releaseDraftText: tokens => ipcRenderer.invoke("file-jobs:release-text", tokens),
    reserveJobs: (scope, items, existing, files) => {
      // Only Electron-backed File objects have an OS path. A synthetic File cannot supply one.
      let paths: string[] | undefined
      if (files !== undefined) {
        if (!Array.isArray(files) || !Array.isArray(items) || files.length !== items.length ||
            files.length > MAX_ATTACHMENT_PICKER_FILES)
          return Promise.reject(new Error("附件来源无效"))
        paths = []
        for (let i = 0; i < files.length; i++) {
          const file = files[i]
          try { paths.push(file ? webUtils.getPathForFile(file) : "") }
          catch { paths.push("") }
        }
      }
      return ipcRenderer.invoke("file-jobs:reserve", scope, items, existing, paths)
    },
    activateJob: ticket => ipcRenderer.invoke("file-jobs:activate", ticket),
    runJob: (ticket, bytes, maxLength, existing) => ipcRenderer.invoke("file-jobs:run", ticket, bytes, maxLength, existing),
    cancelJob: ticket => {
      reading.get(ticket.token)?.abort(new Error("文件作业已取消"))
      return ipcRenderer.invoke("file-jobs:cancel", ticket)
    },
    acceptJob: (ticket, durable) => ipcRenderer.invoke("file-jobs:accept", ticket, durable),
    acceptJobs: (tickets, durable) => ipcRenderer.invoke("file-jobs:accept-batch", tickets, durable),
    acceptedJobIds: (scope, tickets) => ipcRenderer.invoke("file-jobs:accepted", scope, tickets),
    forgetAcceptedJobs: (scope, tickets) => ipcRenderer.invoke("file-jobs:forget-accepted", scope, tickets),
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
        if (!data.size || data.size > MAX_ATTACHMENT_IMAGE_BYTES) throw new Error("剪贴板图片不能为空或超过 20 MiB")
        if ([...held.values()].reduce((sum, image) => sum + image.size, data.size) > MAX_ATTACHMENT_TOTAL_BYTES)
          throw new Error("待处理的剪贴板图片合计超过 100 MiB")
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
      const controller = new AbortController()
      reading.set(ticket.token, controller)
      try {
        await ipcRenderer.invoke("file-jobs:allow-clipboard-bytes", ticket, blob.size)
        return await readFileJobBytes(blob, controller.signal)
      } finally { reading.delete(ticket.token) }
    },
    forgetClipboardImage(token) { held.delete(token) }
  }
}
