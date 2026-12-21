import { readFrame, writeFrame } from "./frames"
import { indexProtectedSource } from "./index-source"
import { parseSchema } from "./protocol"

/** One job, one input. The host owns the LPAC process and enforces the wall clock. */
export async function parseProtectedFrame(frame: unknown) {
  const request = parseSchema.parse(frame)
  const { snapshot, missing } = await indexProtectedSource(
    {
      original: Buffer.from(request.original, "base64"),
      consent: true,
      name: request.name,
      operation: request.operation,
      sha256: request.sha256
    },
    {
      authorized: () => true,
      signal: new AbortController().signal,
      sheetRange: request.sheetRange,
      allowPdfTextLayer: request.allowPdfTextLayer || undefined,
      allowUncroppedSlides: request.allowUncroppedSlides || undefined
    }
  )
  const { parserVersion, completeTail, passages, figures } = snapshot
  return {
    type: "parsed",
    snapshot: {
      parserVersion,
      completeTail,
      passages,
      figures: figures.map(({ number, webp }) => ({
        number,
        webp: Buffer.from(webp).toString("base64")
      }))
    },
    missing
  }
}

export async function runParser() {
  try {
    writeFrame(await parseProtectedFrame(readFrame()))
  } catch {
    writeFrame({ type: "error" })
  }
}
