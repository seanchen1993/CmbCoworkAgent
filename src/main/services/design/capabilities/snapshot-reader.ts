import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { join } from "node:path"
import type {
  CanvasCodegenOutput,
  CanvasCodegenRequest
} from "../../../../shared/design-canvas-codegen-ipc"
import type {
  DesignAssetReadRequest,
  DesignBaselineRequest
} from "../../../../shared/design-capability"
import {
  CODEGEN_LIMITS,
  CodegenError,
  type AssetChunk,
  type BaselineResult,
  type ContextSection,
  type Section
} from "../../../../shared/design-codegen"
import { canonicalCodegenJson } from "../../../../shared/design-codegen-config"
import { checkCodegenLimit } from "../../../../shared/design-codegen-schema"
import { canvasHash, type PinnedCodegenSnapshot } from "../canvas/document-store"
import type { runCodegenExporter } from "../canvas/codegen-exporter-host"
import type { DesignSnapshotAssets } from "./snapshot-assets"

export type SnapshotPageRequest =
  | { section: "summary" }
  | { section: Section; limit?: number; cursor?: string }

export class DesignSnapshotPages {
  readonly cursors = new Map<string, { section: string; offset: number }>()

  constructor(readonly projection: CanvasCodegenOutput) {}

  page(request: SnapshotPageRequest): ContextSection {
    if (request.section === "summary") return { section: "summary", value: this.projection.summary }
    const limit = request.limit ?? CODEGEN_LIMITS.pageDefault
    checkCodegenLimit(limit, CODEGEN_LIMITS.pageMax, "Context page size")
    const cursor = request.cursor && this.cursors.get(request.cursor)
    if (request.cursor && (!cursor || cursor.section !== request.section)) {
      throw new CodegenError("INVALID_INPUT", "Invalid context cursor")
    }
    const offset = cursor ? cursor.offset : 0
    const page = <T>(all: readonly T[]) => {
      const items = all.slice(offset, offset + limit)
      const nextOffset = offset + items.length
      let nextCursor: string | undefined
      if (nextOffset < all.length) {
        nextCursor = [...this.cursors].find(
          ([, entry]) => entry.section === request.section && entry.offset === nextOffset
        )?.[0]
        if (!nextCursor) {
          nextCursor = randomUUID()
          this.cursors.set(nextCursor, { section: request.section, offset: nextOffset })
        }
      }
      return { items, nextCursor }
    }
    switch (request.section) {
      case "nodes":
        return { section: "nodes", value: page(this.projection.nodes) }
      case "components":
        return { section: "components", value: page(this.projection.components) }
      case "tokens":
        return { section: "tokens", value: page(this.projection.tokens) }
      case "assets":
        return { section: "assets", value: page(this.projection.assets.map((asset) => asset.ref)) }
    }
  }
}

type ExportOptions = Pick<CanvasCodegenRequest, "framework" | "styling" | "designSystemId">
type BaselineOptions = Omit<DesignBaselineRequest, "snapshotId">
type AssetOptions = Omit<DesignAssetReadRequest, "snapshotId">

/** A single view of a pin. Cursor and asset IDs belong to this view and its artifact store. */
export class DesignSnapshotReader {
  private initialOutput?: Promise<DesignSnapshotPages>
  private readonly baselines = new Map<string, Promise<BaselineResult>>()
  private readonly operations = new Set<Promise<unknown>>()
  private assetTail: Promise<unknown> = Promise.resolve()

  constructor(
    readonly pin: PinnedCodegenSnapshot,
    private readonly artifacts: DesignSnapshotAssets,
    private readonly exporter: typeof runCodegenExporter,
    private readonly jobId: string,
    private readonly signal: AbortSignal,
    private readonly defaults: ExportOptions = {},
    private readonly assertCurrent = () => signal.throwIfAborted()
  ) {}

  initial() {
    if (this.initialOutput) return this.initialOutput
    const output = this.track(
      this.export(this.defaults).then((projection) => new DesignSnapshotPages(projection))
    )
    this.initialOutput = output
    void output.catch(() => {
      this.initialOutput = undefined
    })
    return output
  }

  async getContext(request: SnapshotPageRequest) {
    const pages = await this.initial()
    this.assertCurrent()
    return pages.page(request)
  }

  async exportBaseline(request: BaselineOptions) {
    const { projection } = await this.initial()
    this.assertCurrent()
    const ids = request.nodeIds ?? this.pin.source.nodeIds
    const requested = new Set(ids)
    const allowed = new Set(projection.nodes.map((node) => node.id))
    if (requested.size !== ids.length || ids.some((id) => !allowed.has(id))) {
      throw new CodegenError("ACCESS_DENIED", "Export nodes outside the authorized selection")
    }
    const roots: string[] = []
    const covered = new Set<string>()
    for (const node of projection.nodes) {
      if (node.parentId && covered.has(node.parentId)) covered.add(node.id)
      else if (requested.has(node.id)) {
        covered.add(node.id)
        roots.push(node.id)
      }
    }
    checkCodegenLimit(roots.length, 250, "Baseline roots")
    const { framework, styling, tokenFormat } = request
    if (
      projection.baseline &&
      framework === this.defaults.framework &&
      styling === this.defaults.styling &&
      (!tokenFormat || tokenFormat === styling) &&
      roots.length === this.pin.source.nodeIds.length &&
      roots.every((id, i) => id === this.pin.source.nodeIds[i])
    ) {
      return projection.baseline
    }
    const key = canonicalCodegenJson({ roots, framework, styling, tokenFormat })
    let pending = this.baselines.get(key)
    if (!pending) {
      checkCodegenLimit(this.baselines.size + 1, 12, "Baseline variations per snapshot")
      pending = this.track(
        this.export({ nodeIds: roots, framework, styling, tokenFormat }).then((output) => {
          if (!output.baseline) throw new Error("Exporter did not return a baseline")
          return output.baseline
        })
      )
      this.baselines.set(key, pending)
      void pending.catch(() => this.baselines.delete(key))
    }
    const result = await pending
    this.assertCurrent()
    return result
  }

  readAsset(request: AssetOptions): Promise<AssetChunk> {
    return this.track(this.readChunk(request))
  }

  async settle() {
    await Promise.allSettled([...this.operations])
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.operations.add(work)
    void work.then(
      () => this.operations.delete(work),
      () => this.operations.delete(work)
    )
    return work
  }

  private async readChunk({
    assetId,
    offset = 0,
    length = CODEGEN_LIMITS.assetChunk
  }: AssetOptions) {
    this.assertCurrent()
    const asset = this.artifacts.ref(assetId)
    if (!asset) throw new CodegenError("ACCESS_DENIED", "Asset is outside this design snapshot")
    checkCodegenLimit(length, CODEGEN_LIMITS.assetChunk, "Asset chunk")
    if (offset > asset.byteLength)
      throw new CodegenError("INVALID_INPUT", "Asset offset is past EOF")
    const bytes = Buffer.alloc(Math.min(length, asset.byteLength - offset))
    const file = await open(
      join(this.artifacts.directory, "assets", asset.assetId),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
    )
    try {
      const { bytesRead } = await file.read(bytes, 0, bytes.length, offset)
      this.assertCurrent()
      if (bytesRead !== bytes.length) throw new Error("Incomplete asset read")
      const next = offset + bytesRead
      return {
        base64: bytes.toString("base64"),
        offset,
        nextOffset: next < asset.byteLength ? next : undefined,
        asset
      }
    } finally {
      await file.close()
    }
  }

  private async export(
    options: Omit<CanvasCodegenRequest, "source" | "sceneJson" | "images" | "jobId">
  ) {
    this.assertCurrent()
    const output = await this.exporter(this.pin, { ...options, jobId: this.jobId }, this.signal)
    // Serialize asset publication across concurrent exports into the same artifact store.
    const task = this.assetTail.then(() => this.importOutput(output))
    this.assetTail = task.catch(() => undefined)
    return task
  }

  private async importOutput(output: CanvasCodegenOutput) {
    this.assertCurrent()
    const assets = new Map<string, Awaited<ReturnType<DesignSnapshotAssets["addAsset"]>>>()
    for (const { ref, bytes } of output.assets) {
      this.assertCurrent()
      assets.set(ref.assetId, await this.artifacts.addAsset(ref, bytes))
    }
    const remap = (value?: string) => (value && assets.get(value)?.assetId) || undefined
    output.assets = output.assets.map(({ ref }) => ({
      ref: assets.get(ref.assetId)!,
      bytes: new Uint8Array()
    }))
    output.summary.referenceAssetId = remap(output.summary.referenceAssetId)
    for (const node of output.nodes) node.assetIds = node.assetIds?.flatMap((id) => remap(id) ?? [])
    if (output.baseline) {
      output.baseline.assets = output.baseline.assets.map((ref) => assets.get(ref.assetId)!)
      for (const file of output.baseline.files) {
        this.assertCurrent()
        if (file.content.type === "asset") {
          const assetId = remap(file.content.assetId)
          if (!assetId) throw new Error("Baseline file refers to an unavailable asset")
          file.content = { type: "asset", assetId }
        } else if (Buffer.byteLength(file.content.text) > 64 * 1024) {
          const bytes = Buffer.from(file.content.text)
          const ref = await this.artifacts.addAsset(
            {
              assetId: "",
              byteLength: bytes.length,
              mimeType: "text/plain",
              sha256: canvasHash(bytes),
              suggestedPath: file.path
            },
            bytes
          )
          output.baseline.assets.push(ref)
          file.content = { type: "asset", assetId: ref.assetId }
        }
      }
    }
    this.assertCurrent()
    return output
  }
}
