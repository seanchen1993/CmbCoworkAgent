import { parentPort } from "node:worker_threads"
import { parseFileBytes } from "../file-parser"
import {
  FILE_ATTACHMENT_PARSE_CANCELLED,
  isBoundedParseResponse,
  boundedDraftPreview,
  type DraftPreviewText,
  type FileAttachmentParserWorkerRequest,
  type FileAttachmentParserWorkerResponse
} from "./protocol"

if (!parentPort) throw new Error("File attachment parser worker requires parentPort")

function cancelledError(): Error {
  const error = new Error("File attachment parsing was cancelled")
  error.name = FILE_ATTACHMENT_PARSE_CANCELLED
  return error
}

function throwIfCancelled(cancellation: Int32Array): void {
  if (Atomics.load(cancellation, 0) !== 0) throw cancelledError()
}

function serializeError(error: unknown): { code: string; message: string; stack?: string } {
  if (error instanceof Error) {
    return { code: error.name || "FILE_ATTACHMENT_PARSE_ERROR", message: error.message }
  }
  return { code: "FILE_ATTACHMENT_PARSE_ERROR", message: String(error) }
}

parentPort.on("message", (request: FileAttachmentParserWorkerRequest) => {
  if (request.type === "shutdown") {
    parentPort?.postMessage({
      type: "shutdown-complete"
    } satisfies FileAttachmentParserWorkerResponse)
    return
  }

  void (async () => {
    const cancellation = new Int32Array(request.cancellationBuffer)
    try {
      throwIfCancelled(cancellation)
      let preview: DraftPreviewText | undefined
      const attachment = await parseFileBytes(
        request.source.fileName,
        request.source.bytes,
        request.maxLength,
        request.includeImageBytes,
        request.source.allowHtmlSource,
        () => throwIfCancelled(cancellation),
        request.source,
        request.capturePreview ? value => { if (boundedDraftPreview(value)) preview = value } : undefined
      )
      throwIfCancelled(cancellation)
      if (!isBoundedParseResponse(attachment)) {
        throw new Error("Parsed attachment response exceeds the IPC budget")
      }
      // Return only an accepted PDF by transfer. Its original buffer belongs to the worker
      // during parsing, and never becomes part of the sealed attachment or model submission.
      const pdf = request.capturePreview && !attachment.fileInfoOnly &&
        attachment.mimeType === "application/pdf" ? request.source.bytes : undefined
      const transfer = (attachment.documentImages ?? []).map(image => image.bytes)
      if (pdf) transfer.push(pdf)
      parentPort?.postMessage({
        type: "parse-result",
        requestId: request.requestId,
        ok: true,
        attachment,
        preview,
        pdf
      } satisfies FileAttachmentParserWorkerResponse, transfer)
    } catch (error) {
      const serialized = serializeError(error)
      if (Atomics.load(cancellation, 0) !== 0) serialized.code = FILE_ATTACHMENT_PARSE_CANCELLED
      parentPort?.postMessage({
        type: "parse-result",
        requestId: request.requestId,
        ok: false,
        error: serialized
      } satisfies FileAttachmentParserWorkerResponse)
    }
  })()
})
