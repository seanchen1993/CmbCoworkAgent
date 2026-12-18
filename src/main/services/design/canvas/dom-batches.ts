import type { DomBoard } from "../../../../shared/design-canvas-split"
import type { DomAsset, DomSnapshotNode } from "../../../../shared/design-canvas-dom-snapshot"
import { DOM_SCENE_LIMITS } from "./dom-to-scene"

export const exceedsBoardBudget = (error: unknown) =>
  /画布节点数量超出限制|画板范围过大|画布页面尺寸超出限制|画布文档或资源超出限制|画布文档超过.*大小限制|画布(?:快照|资源)超过大小限制|画布公共图层展开后超出限制|当前页面没有可放置画板的位置|scene json exceeds|invalid scene json size/i.test(
    String(error)
  )

function measure(node: DomSnapshotNode, refs: Set<string>): number {
  if (node.asset) refs.add(node.asset)
  if (node.fallback) refs.add(node.fallback)
  if (node.backgroundAsset) refs.add(node.backgroundAsset)
  for (const ref of node.backgroundAssets ?? []) if (ref) refs.add(ref)
  return 1 + (node.children?.reduce((sum, child) => sum + measure(child, refs), 0) ?? 0)
}

// The compiler and SVG rasterizer share a per-document image budget. Include
// only assets referenced by selected boards and count each content hash once.
function batchAssets(
  boards: DomBoard[],
  refs: Map<DomBoard, Set<string>>,
  assets: Record<string, DomAsset>
) {
  const selected: Record<string, DomAsset> = Object.create(null)
  let bytes = 0
  for (const board of boards) {
    for (const ref of refs.get(board)!) {
      if (selected[ref] || !Object.hasOwn(assets, ref)) continue
      const asset = assets[ref]
      bytes += asset.bytes.byteLength
      if (bytes > DOM_SCENE_LIMITS.captureAssets) throw new Error("画布文档或资源超出限制")
      selected[ref] = asset
    }
  }
  return selected
}

// Keep one source page and its interactions together when possible. Only divide
// a single capture when its actual compiled document exceeds the canvas budget.
function divide(boards: DomBoard[], weights: Map<DomBoard, number>) {
  const scopes = new Map<string, DomBoard[]>()
  for (const board of boards) {
    const group = scopes.get(board.scope) ?? []
    group.push(board)
    scopes.set(board.scope, group)
  }
  const groups = scopes.size > 1 ? [...scopes.values()] : boards.map((board) => [board])
  const total = boards.reduce((sum, b) => sum + weights.get(b)!, 0)
  let count = 0,
    split = 1,
    difference = Infinity
  for (let i = 0; i < groups.length - 1; i++) {
    count += groups[i].reduce((sum, b) => sum + weights.get(b)!, 0)
    if (Math.abs(count * 2 - total) < difference) {
      difference = Math.abs(count * 2 - total)
      split = i + 1
    }
  }
  return [groups.slice(0, split).flat(), groups.slice(split).flat()]
}

export async function* compileDomBatches<T>(
  boards: DomBoard[],
  assets: Record<string, DomAsset>,
  render: (batch: DomBoard[], assets: Record<string, DomAsset>) => Promise<T>,
  signal: AbortSignal,
  preview = false
): AsyncGenerator<{ boards: DomBoard[]; result?: T }> {
  const weights = new Map<DomBoard, number>()
  const refs = new Map<DomBoard, Set<string>>()
  for (const board of boards) {
    signal.throwIfAborted()
    const hashes = new Set<string>()
    refs.set(board, hashes)
    weights.set(
      board,
      board.snapshot.children.reduce((sum, node) => sum + measure(node, hashes), 1)
    )
  }
  const queue = [boards]
  while (queue.length) {
    signal.throwIfAborted()
    const batch = queue.shift()!
    // Bound memory before sending a multi-page selection over IPC.
    if (batch.length > 1 && batch.reduce((n, item) => n + weights.get(item)!, 0) > 40_000) {
      queue.unshift(...divide(batch, weights))
      continue
    }
    let result: T
    try {
      result = await render(batch, batchAssets(batch, refs, assets))
    } catch (error) {
      signal.throwIfAborted()
      if (!exceedsBoardBudget(error)) throw error
      if (batch.length > 1) {
        queue.unshift(...divide(batch, weights))
        continue
      }
      if (!preview)
        throw new Error(
          "单张画板「" + batch[0].choice.name + "」超出容量，请取消勾选该画板或缩小采集范围。"
        )
      yield { boards: batch }
      continue
    }
    signal.throwIfAborted()
    yield { boards: batch, result }
  }
}
