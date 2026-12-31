import { describe, expect, it, vi } from "vitest"
import type { DomBoard } from "../../../../shared/design-canvas-split"
import type { DomAsset, DomSnapshotNode } from "../../../../shared/design-canvas-dom-snapshot"
import { compileDomBatches } from "./dom-batches"

const bounds = { x: 0, y: 0, width: 800, height: 600 }
function board(scope: string, id: string, props: Partial<DomSnapshotNode> = {}): DomBoard {
  const child: DomSnapshotNode = { kind: "box", name: id, bounds, style: {}, ...props }
  return {
    scope,
    triggers: [],
    choice: { id, name: id, kind: "page", signature: id, width: 800, height: 600 },
    snapshot: {
      title: id,
      bounds,
      children: [{ kind: "box", name: "root", bounds, style: {}, children: [child] }]
    }
  }
}
const image = (hash: string, mib: number) => ({ hash, bytes: new Uint8Array(mib * 1024 * 1024) })

describe("DOM import batches", () => {
  it("keeps related boards together, counts shared images once and excludes unrelated assets", async () => {
    const boards = [
      board("a", "page", { asset: "one", backgroundAsset: "shared" }),
      board("b", "second", { backgroundAssets: [null, "two", "shared"] }),
      board("a", "menu", { backgroundAssets: ["one", "shared"] })
    ]
    const assets = {
      one: image("one", 3),
      two: image("two", 3),
      shared: image("shared", 2),
      unused: image("unused", 4)
    }
    const render = vi.fn(async (items: DomBoard[], selected: Record<string, DomAsset>) => ({
      names: items.map((item) => item.choice.id),
      assets: Object.keys(selected).sort()
    }))
    const output: Array<{ names: string[]; assets: string[] } | undefined> = []
    for await (const batch of compileDomBatches(
      boards,
      assets,
      render,
      new AbortController().signal
    ))
      output.push(batch.result)
    expect(output).toEqual([
      { names: ["page", "menu"], assets: ["one", "shared"] },
      { names: ["second"], assets: ["shared", "two"] }
    ])
    expect(render).toHaveBeenCalledTimes(2)
  })

  it("flags an oversized preview without dropping a subsequent board", async () => {
    const boards = [board("a", "large"), board("a", "small")]
    const render = async (items: DomBoard[]) => {
      if (items.includes(boards[0])) throw new Error("画布节点数量超出限制")
      return "thumbnail"
    }
    const signal = new AbortController().signal
    const output: Array<string | undefined> = []
    for await (const batch of compileDomBatches(boards, {}, render, signal, true))
      output.push(batch.result)
    expect(output).toEqual([undefined, "thumbnail"])
    await expect(compileDomBatches(boards, {}, render, signal).next()).rejects.toThrow(
      "单张画板「large」"
    )
  })

  it("propagates cancellation and unrelated compiler errors without retrying", async () => {
    const boards = [board("a", "page"), board("a", "dialog")]
    const controller = new AbortController()
    const error = new Error("Font face exceeds the IPC size limit")
    const render = vi.fn().mockRejectedValue(error)
    await expect(compileDomBatches(boards, {}, render, controller.signal).next()).rejects.toBe(
      error
    )
    controller.abort()
    await expect(
      compileDomBatches(boards, {}, render, controller.signal).next()
    ).rejects.toMatchObject({
      name: "AbortError"
    })
    expect(render).toHaveBeenCalledOnce()
  })
})
