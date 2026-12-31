import { randomUUID } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import type { AssetRef } from "../../../../shared/design-codegen"
import { codegenImageMime, validateCodegenSvg } from "../../../../shared/design-codegen-media"
import { checkCodegenLimit } from "../../../../shared/design-codegen-schema"
import { canvasHash, writeCanvasFile } from "../canvas/document-store"

export class DesignSnapshotAssets {
  private readonly refs = new Map<string, AssetRef>()
  private readonly byHash = new Map<string, AssetRef>()
  private bytes = 0

  constructor(readonly directory: string) {}

  async addAsset(raw: AssetRef, bytes: Uint8Array) {
    if (raw.byteLength !== bytes.byteLength || raw.sha256 !== canvasHash(bytes)) {
      throw new Error("Exporter asset integrity mismatch")
    }
    if (raw.mimeType.startsWith("image/")) {
      if (raw.mimeType === "image/svg+xml")
        validateCodegenSvg(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
      else if (codegenImageMime(bytes) !== raw.mimeType)
        throw new Error("Exporter asset MIME mismatch")
    }
    const prior = this.byHash.get(raw.sha256)
    if (prior) return prior
    checkCodegenLimit(this.bytes + bytes.length, 128 * 1024 * 1024, "Snapshot asset cache bytes")
    const ref = { ...raw, assetId: randomUUID() }
    await mkdir(join(this.directory, "assets"), { recursive: true, mode: 0o700 })
    await writeCanvasFile(join(this.directory, "assets", ref.assetId), bytes)
    this.bytes += bytes.length
    this.refs.set(ref.assetId, ref)
    this.byHash.set(ref.sha256, ref)
    return ref
  }

  ref(id: string) {
    return this.refs.get(id)
  }
}
