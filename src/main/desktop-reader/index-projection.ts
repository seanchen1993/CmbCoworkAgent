import { createHash } from "node:crypto"
import type { parseSourceProjection } from "../attachment-reader/index-source"

// Bump for a change to parsing or projection semantics, even if output happens to match.
export const DESKTOP_PROJECTION_VERSION = "desktop-5"

// Only new on-demand Word grants include the cropped vector text layer.
// Existing signed originals retain their original text scope, even after restart.
export function wordTextVersion(name: string) {
  return /\.doc[xm]$/i.test(name) ? "word-images-3" as const : undefined
}

export type FigureRecord = import("../document-attachment-images").FigureDescription & {
  figureId: number
  candidate?: number
  resourceId?: number
  textRange?: [number, number]
}
export type WordLayer = {
  spent: Int32Array<SharedArrayBuffer>
  cached?: { sha256: string; texts: Map<number, string> }
}
export type IndexRequest = {
  word?: WordLayer
  name: string
  bytes: Uint8Array<ArrayBuffer>
  // Shared across workers for one grant and file, including failed or cancelled inflations.
  usage?: Int32Array<SharedArrayBuffer>
  target?: { index: number; count: number; sha256: string; pdfPage?: true; emf?: Int32Array<SharedArrayBuffer> }
}
type Projection = Awaited<ReturnType<typeof parseSourceProjection>> & {
  name: string
  sha256: string
  structure?: FigureRecord[]
}
export type IndexResponse =
  | { error: "limit" | "invalid" | "dimensions" | "changed" }
  | { pixels: Uint8Array }
  | { projection: Projection; digest: string; textComplete?: boolean; texts?: Map<number, string> }

/** Hash a sequence of JSON records, keeping the largest intermediate string small.
 * Newlines inside each field are escaped. Ephemeral revision IDs never enter history. */
export function projectionDigest(source: Projection) {
  const hash = createHash("sha256")
  const append = (...fields: unknown[]) => hash.update(JSON.stringify(fields)).update("\n")
  append(source.name, source.sha256, source.completeTail, source.missing)
  if (source.structure)
    append("deferred-1", source.candidates, source.structurePartial, source.structure)
  if (source.pageStarts) append("page-map-1", source.pageCount, source.pageStarts)
  if (source.visibleSheetCount) append("sheets", source.visibleSheetCount)
  // Only deferred grants receive this additional in-memory projection. The
  // legacy projection and its persisted commitment must remain unchanged.
  for (const { rows, ...sheet } of source.tables ?? []) {
    append("table-1", sheet)
    for (const row of rows) append("row", row)
  }
  if (source.wordDrawingOrder) append("word-drawings", source.wordDrawingOrder)
  for (const { number, location, text } of source.passages) append("text", number, location, text)
  for (const { number, webp } of source.figures)
    append("figure", number, createHash("sha256").update(webp).digest("hex"))
  return hash.digest("hex")
}
