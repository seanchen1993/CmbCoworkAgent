import { createHash } from "node:crypto"
import { getDb } from "./db"
import type { FileJobTicket } from "../shared/file-jobs"
import type { FileAttachment } from "../shared/file-attachment"
import { openStableFileHandle, readStableFileHandleBounded, type StableFileHandle } from "./services/stable-file-handle"

export function fingerprint(file: StableFileHandle) {
  const stat = file.identity
  return [file.rootIdentity.device, file.rootIdentity.inode, stat.device, stat.inode, stat.size, stat.modifiedNs, stat.changedNs].join(":")
}

/** Run on the handle that supplies the bytes, including after a picker preflight. */
export async function checkAttachmentSource(source: string, opened: StableFileHandle) {
  const { isProtectedPath } = await import("./services/external-file-read-tokens")
  const { findProtectedMarketRootAsync } = await import("./services/market-content")
  if (isProtectedPath(source) || isProtectedPath(opened.filePath) ||
      await findProtectedMarketRootAsync(source, opened.filePath))
    throw new Error("无法导入受保护的文件")
}

type Source = { location: { root: string; path: string }; identity: string }
// A condition for showing an already authorized projection, never a read grant.
// The host keeps the location out of drafts, transcripts and model requests.
export function draftOrigin(owner: number, t: FileJobTicket) {
  return createHash("sha256").update(JSON.stringify([owner, t?.token, t?.attachmentId, t?.attempt])).digest("hex")
}

const threadKey = (thread: string, id: string) => JSON.stringify([thread, id])

export function rememberOrigin(owner: number, ticket: FileJobTicket, thread: string,
  file: FileAttachment, original?: Source) {
  if (file.image || file.fileInfoOnly) return
  const card = file.botInputId ? "bot:" + file.botInputId : threadKey(thread, ticket.attachmentId)
  if (!original) {
    getDb().run("DELETE FROM file_job_origins WHERE card=?", [card])
    return
  }
  const { location, identity } = original
  getDb().run("INSERT OR REPLACE INTO file_job_origins(id,thread_id,card,job,source) VALUES(?,?,?,?,?)",
    [draftOrigin(owner, ticket), thread, card, createHash("sha256").update(ticket.token).digest("hex"), JSON.stringify({ location, identity, filename: file.filename, deferred: !!file.deferredDocument,
      seal: file.sourceSeal })])
}

// A restored draft has no live ticket. Bind it to the original unmodified
// import, never to a later sent selection or an arbitrary renderer filename.
export function originalDraftMatches(id: string, file: FileAttachment, restored: boolean) {
  const raw = getDb().exec("SELECT source FROM file_job_origins WHERE id=?", [id])[0]?.values[0]?.[0]
  if (typeof raw !== "string") return false
  const source = JSON.parse(raw)
  if (source.filename !== file.filename || source.restricted) return false
  if (!restored) return true
  return source.deferred === false && !file.selectionLocation &&
    (!!file.botInputId || (id === file.previewOrigin && !!source.seal && source.seal === file.sourceSeal))
}

function lookup(card: string) {
  try {
    const value = getDb().exec(
      "SELECT id FROM file_job_origins WHERE card=? AND json_extract(source,'$.restricted') IS NULL",
      [card])[0]?.values[0]?.[0]
    return typeof value === "string" ? value : undefined
  } catch { return undefined }
}

export function sentOrigin(thread: string, id?: string) {
  return id ? lookup(threadKey(thread, id)) : undefined
}

export function botOrigin(inputId: string) {
  return lookup("bot:" + inputId)
}

/** A replacement, even with the same size and basename, is not the uploaded file. */
async function inspectOriginal(id: string | undefined, read: boolean) {
  if (!id) return false
  const raw = getDb().exec("SELECT source FROM file_job_origins WHERE id=?", [id])[0]?.values[0]?.[0]
  if (typeof raw !== "string") return false
  try {
    const { location, identity } = JSON.parse(raw) as Source
    const file = await openStableFileHandle(location.root, location.path)
    try {
      await file.assertPathIdentity()
      if (fingerprint(file) !== identity) return false
      if (!read) return true
      const bytes = await readStableFileHandleBounded(file, file.size)
      await file.assertPathIdentity()
      return bytes
    } finally { await file.close() }
  } catch {
    return false
  }
}

export async function canPreviewOriginal(id?: string) {
  return await inspectOriginal(id, false) === true
}

export async function readPreviewOriginal(id?: string) {
  const bytes = await inspectOriginal(id, true)
  if (!Buffer.isBuffer(bytes)) throw new Error("找不到原文件或文件已更改，请重新添加文件。")
  return bytes
}
