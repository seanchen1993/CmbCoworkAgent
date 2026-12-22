import path from "node:path"
import { capturedFrameReference } from "../../../shared/design-captured-frame"
import { readAuthorizedRendererFile, RendererFileAccessDeniedError } from "../renderer-file-read-auth"
import { isAbsoluteProvenancePath } from "../workspace-metadata"

export type CapturePreviewPath = (owner: number, sessionId: string) => string | undefined

type CapturePreviewMatch = {
  artifact: string
  directory: string
  target: string
  entry: string
  id: string
  kind: "frame" | "asset"
}

function matchCapturePreviewPath(file: string, kind: "text" | "data"): CapturePreviewMatch | undefined {
  if (!isAbsoluteProvenancePath(file)) return
  const target = path.resolve(file)
  const directory = path.dirname(target)
  const artifact = path.dirname(directory)
  const id = /^(ds_[\w-]+)_design-main$/.exec(path.basename(artifact))?.[1]
  if (!id || path.basename(path.dirname(artifact)) !== ".cmb-design") return

  const directoryName = path.basename(directory)
  if (directoryName !== "frames" && directoryName !== "assets") return
  const name = path.basename(target)
  const frameId = /^((?:f_\d{1,3}))(?:-[a-f0-9]{64})?\.html$/.exec(name)?.[1]
  const frame = directoryName === "frames" && kind === "text" && Boolean(frameId) &&
    capturedFrameReference(frameId!, "frames/" + name, false)
  const asset = directoryName === "assets" && (
    kind === "text"
      ? /^[a-f0-9]{24}\.css$/.test(name)
      : /^[a-f0-9]{24}\.(?:png|jpg|jpeg|gif|bmp|svg|webp|avif|ico|woff2?|ttf|otf|bin)$/.test(name)
  )
  return { artifact, directory, target, entry: path.join(artifact, "index.html"), id,
    kind: frame ? "frame" : asset ? "asset" : "asset" }
}

/** Only the files emitted by writeLocalizedCapture, updateCapturedFrames and saveAsset
 * qualify. The renderer-supplied path is a lookup key, never the source of authority. */
export async function readCapturePreviewFile(
  owner: number, file: string, kind: "text" | "data", lookup: CapturePreviewPath
) {
  const match = matchCapturePreviewPath(file, kind)
  if (!match) return
  if (lookup(owner, match.id) !== match.entry)
    throw new RendererFileAccessDeniedError("网页快照资源不可访问", "access-denied")
  if (match.kind === "asset" && path.basename(match.directory) === "assets") {
    const name = path.basename(match.target)
    const validAsset = kind === "text"
      ? /^[a-f0-9]{24}\.css$/.test(name)
      : /^[a-f0-9]{24}\.(?:png|jpg|jpeg|gif|bmp|svg|webp|avif|ico|woff2?|ttf|otf|bin)$/.test(name)
    if (!validAsset)
      throw new RendererFileAccessDeniedError("网页快照资源不可访问", "access-denied")
  }
  if (match.kind === "asset" && path.basename(match.directory) === "frames")
    throw new RendererFileAccessDeniedError("网页快照资源不可访问", "access-denied")
  if (match.kind === "frame" && path.basename(match.directory) !== "frames")
    throw new RendererFileAccessDeniedError("网页快照资源不可访问", "access-denied")

  const result = await readAuthorizedRendererFile({
    senderId: owner, filePath: match.target, authorizedRoots: [match.directory], exactManagedFile: true,
    maxBytes: (match.kind === "frame" ? 15 : 10) * 1024 * 1024
  })
  if (lookup(owner, match.id) !== match.entry)
    throw new RendererFileAccessDeniedError("网页快照资源不可访问", "access-denied")
  return result
}
