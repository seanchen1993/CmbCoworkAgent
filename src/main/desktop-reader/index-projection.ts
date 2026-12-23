import { createHash } from "node:crypto"
import type { parseSourceProjection } from "../attachment-reader/index-source"

// Bump for a change to parsing or projection semantics, even if output happens to match.
export const DESKTOP_PROJECTION_VERSION = "desktop-2"

export type IndexRequest = { name: string; bytes: Uint8Array<ArrayBuffer> }
type Projection = Awaited<ReturnType<typeof parseSourceProjection>> & {
  name: string
  sha256: string
}
export type IndexResponse =
  | { error: "limit" | "invalid" }
  | { projection: Projection; digest: string; textComplete?: boolean }

/** Hash a sequence of JSON records, keeping the largest intermediate string small.
 * Newlines inside each field are escaped. Ephemeral revision IDs never enter history. */
export function projectionDigest(source: Projection) {
  const hash = createHash("sha256")
  const append = (...fields: unknown[]) => hash.update(JSON.stringify(fields)).update("\n")
  append(source.name, source.sha256, source.completeTail, source.missing)
  for (const { number, location, text } of source.passages) append("text", number, location, text)
  for (const { number, webp } of source.figures)
    append("figure", number, createHash("sha256").update(webp).digest("hex"))
  return hash.digest("hex")
}
