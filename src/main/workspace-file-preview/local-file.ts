import { randomUUID } from "node:crypto"
import type { LocalFilePreview } from "../../shared/attachment-preview"
import { draftTableRows } from "../../shared/draft-document-parts"
import { OFFICE_PREVIEW_MAX_COLUMNS, OFFICE_PREVIEW_MAX_ROWS } from "../../shared/workspace-file-preview"
import { decodeDocumentText, decodeTextFileAutoEncoding } from "../text-decoding"
import { getWorkspaceFilePreviewClient } from "./client"

// Independent of token budgets. Keep a bounded display copy in the renderer.
const maxText = 2 * 1024 * 1024

function transfer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.buffer instanceof ArrayBuffer && !bytes.byteOffset && bytes.byteLength === bytes.buffer.byteLength)
    return bytes.buffer
  return Uint8Array.from(bytes).buffer
}

/** Consumes one already-authorized, disposable read. Never reopens a path or a model copy. */
export async function localFilePreview(
  filename: string, bytes: Uint8Array, signal?: AbortSignal
): Promise<LocalFilePreview> {
  signal?.throwIfAborted()
  if (/\.(rtf|doc[xm]?|xls[xmb]?|ppt|pp[ts][xm])$/i.test(filename)) {
    const client = getWorkspaceFilePreviewClient()
    const key = "local-office:" + randomUUID()
    const cancel = () => client.cancelLatest(key)
    signal?.addEventListener("abort", cancel, { once: true })
    try {
      const office = await client.readOfficeBytes(filename, transfer(bytes), key)
      return { office }
    } catch {
      signal?.throwIfAborted()
      return { unavailable: "无法预览此 Office 文件，请用本机应用打开原件。" }
    } finally {
      signal?.removeEventListener("abort", cancel)
    }
  }
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (/\.pdf$/i.test(filename)) {
    return /^%PDF-\d\.\d/.test(input.toString("latin1", 0, 8))
      ? { pdf: transfer(bytes) }
      : { unavailable: "无法预览此 PDF 文件，请检查原文件。" }
  }
  const decoded = decodeDocumentText(input, true, true, maxText, () => signal?.throwIfAborted())
  if (decoded === null) return { unavailable: "暂不支持预览此格式" }
  const prefix = decoded ?? decodeTextFileAutoEncoding(input, maxText)
  const text = prefix.slice(0, maxText)
  if (text.includes("\0")) return { unavailable: "暂不支持预览此格式" }
  const truncated = prefix.length > text.length
  if (/\.[ct]sv$/i.test(filename)) {
    const rows = draftTableRows(text, /\.csv$/i.test(filename) ? "," : "\t",
      OFFICE_PREVIEW_MAX_ROWS * OFFICE_PREVIEW_MAX_COLUMNS)
    if (rows && rows.length <= OFFICE_PREVIEW_MAX_ROWS && rows.every(r => r.length <= OFFICE_PREVIEW_MAX_COLUMNS))
      return { office: { kind: "spreadsheet", sheets: [{ name: filename, rows, truncated }], truncated } }
  }
  return { text, truncated }
}
