import { createHash } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  WORKSPACE_ORDER_KEY,
  commitWorkspaceOrder,
  decodeWorkspaceOrder,
  digestWorkspaceKeys,
  mergeWorkspaceMove,
  planWorkspaceMove,
  projectWorkspaceOrder,
  readWorkspaceOrder,
  workspaceRanks
} from "./workspace-order"

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const empty = { pinned: [], regular: [] }
const hashes = new Map(["A", "B", "C", "D", "E", "F", "__no_workspace__"].map((key) => [key, key]))
const none = new Set<string>()

function stalledDigest() {
  let resolve!: (result: ArrayBuffer) => void
  const promise = new Promise<ArrayBuffer>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe("workspace order projection", () => {
  it("preserves defaults without hashing, including the workspace-less group", () => {
    const keys = ["B", "A", "C", "__no_workspace__"]
    const pinned = new Set(["B"])
    const result = projectWorkspaceOrder(keys, pinned, workspaceRanks(empty), new Map())
    expect(result.keys).toBe(keys)
    expect(result.missing).toEqual([])
    const plan = planWorkspaceMove(keys, pinned, keys, keys[3], "A", "before")!
    const order = mergeWorkspaceMove(empty, plan, hashes)
    expect(order).toEqual({ pinned: [], regular: ["__no_workspace__", "A", "C"] })
  })

  it("holds only new rows in a ranked section until their hashes are available", () => {
    const keys = ["B", "D", "A", "C", "E", "F"]
    const pinned = new Set(["B", "D"])
    const ranks = workspaceRanks({ pinned: [], regular: ["C", "A", "E"] })
    const partial = new Map([
      ["A", "A"],
      ["C", "C"]
    ])
    const result = projectWorkspaceOrder(keys, pinned, ranks, partial)
    expect(result.keys).toEqual(["B", "D", "C", "A"])
    expect(result.missing).toEqual(["E", "F"])
    expect([...result.waiting]).toEqual(["regular"])
  })

  it("retains slots across missing pages and repinning, appending new keys in default order", () => {
    const order = { pinned: ["B", "E"], regular: ["A", "B", "C", "D"] }
    const pinned = new Set(["B", "E"])
    const visible = ["B", "E", "A", "C", "D", "F"]
    const plan = planWorkspaceMove(visible, pinned, visible.slice(0, 5), "D", "A", "before")!
    const next = mergeWorkspaceMove(order, plan, hashes)
    expect(next).toEqual({ pinned: ["B", "E"], regular: ["D", "B", "A", "C", "F"] })
    const unpinned = projectWorkspaceOrder(
      ["E", "A", "B", "C", "D", "F"],
      new Set(["E"]),
      workspaceRanks(next),
      hashes
    )
    expect(unpinned.keys).toEqual(["E", "D", "B", "A", "C", "F"])
  })

  it("rejects stale, cross-section, same-position and non-prefix actions", () => {
    const all = ["C", "A", "B", "D"]
    const pinned = new Set(["C"])
    for (const [prefix, from, to] of [
      [all, "C", "A"],
      [all, "B", "B"],
      [all, "A", "B"],
      [all, "E", "D"],
      [["C", "A", "D"], "D", "A"],
      [all.slice(0, 3), "D", "B"]
    ] as const) {
      expect(planWorkspaceMove(all, pinned, [...prefix], from, to, "before")).toBeNull()
    }
  })

  it("preserves all nonparticipating slots over successive moves through changing windows", () => {
    let order: { pinned: string[]; regular: string[] } = empty
    const all = ["A", "B", "C", "D", "E", "F"]
    let seed = 18503
    function random(n: number) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return Math.floor((seed / 2 ** 32) * n)
    }
    for (let i = 0; i < 500; i++) {
      const loaded = all.filter(() => random(6) > 0)
      const visible = projectWorkspaceOrder(loaded, none, workspaceRanks(order), hashes).keys
      const prefix = visible.slice(0, 2 + random(5))
      if (prefix.length < 2) continue
      const from = random(prefix.length)
      const to = (from + 1 + random(prefix.length - 1)) % prefix.length
      const plan = planWorkspaceMove(
        visible,
        none,
        prefix,
        prefix[from],
        prefix[to],
        from < to ? "after" : "before"
      )!
      const next = mergeWorkspaceMove(order, plan, hashes)
      const expected = visible.slice()
      expected.splice(to, 0, ...expected.splice(from, 1))
      expect(projectWorkspaceOrder(loaded, none, workspaceRanks(next), hashes).keys).toEqual(
        expected
      )
      expect(next.regular.slice().sort()).toEqual(
        [...new Set([...loaded, ...order.regular])].sort()
      )
      order.regular.forEach((key, index) => {
        if (!prefix.includes(key)) expect(next.regular[index]).toBe(key)
      })
      order = next
    }
  })
})

describe("workspace order persistence", () => {
  it("hashes exact UTF-8 JSON keys without path normalization or recording names", async () => {
    const keys = ["C:/项目/a", "D:/项目/a", "C:/项目/A", "C:\\项目\\a", "__no_workspace__"]
    const ids = await digestWorkspaceKeys(keys, new AbortController().signal)
    for (const key of keys) {
      const expected = createHash("sha256")
        .update(JSON.stringify(["workspace-order-v1", key]))
        .digest("hex")
      expect(ids.get(key)).toBe(expected)
    }
    const order = { pinned: [ids.get(keys[0])!], regular: [...ids.values()] }
    const raw = JSON.stringify(order)
    expect(raw).not.toContain("项目")
    expect(decodeWorkspaceOrder(raw)).toEqual(order)
  })

  it("caps concurrent hashing and abandons old batches on cancellation", async () => {
    const { promise, resolve } = stalledDigest()
    const digest = vi.spyOn(crypto.subtle, "digest").mockReturnValue(promise)
    const controller = new AbortController()
    const batch = digestWorkspaceKeys(Object.keys(new Array(50).fill(0)), controller.signal)
    expect(digest).toHaveBeenCalledTimes(8)
    controller.abort()
    await expect(batch).rejects.toThrow()
    resolve(new ArrayBuffer(32))
    await promise
    expect(digest).toHaveBeenCalledTimes(8)
  })

  it("abandons a stalled digest after two seconds without launching more work", async () => {
    vi.useFakeTimers()
    const { promise, resolve } = stalledDigest()
    const digest = vi.spyOn(crypto.subtle, "digest").mockReturnValue(promise)
    const batch = digestWorkspaceKeys(
      Array.from({ length: 12 }, (_, i) => String(i)),
      new AbortController().signal
    )
    const done = expect(batch).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(2000)
    await done
    resolve(new ArrayBuffer(32))
    await promise
    expect(digest).toHaveBeenCalledTimes(8)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("fails safely when Web Crypto is unavailable", async () => {
    vi.stubGlobal("crypto", undefined)
    await expect(digestWorkspaceKeys(["test"], new AbortController().signal)).rejects.toThrow()
  })

  it("separates missing records from inaccessible and malformed data", () => {
    expect(decodeWorkspaceOrder(null)).toEqual(empty)
    const id = "a".repeat(64)
    const invalid = [
      undefined,
      "",
      "null",
      "{}",
      "{",
      " ".repeat(512 * 1024) + JSON.stringify(empty),
      JSON.stringify({ ...empty, pinned: [id, id] }),
      JSON.stringify({ ...empty, regular: [id.toUpperCase()] }),
      JSON.stringify({ ...empty, pinned: [id.slice(1)] }),
      JSON.stringify({ ...empty, v2: true })
    ]
    for (const raw of invalid) expect(decodeWorkspaceOrder(raw)).toBeNull()
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error()
      }
    })
    expect(readWorkspaceOrder()).toBeUndefined()
    expect(commitWorkspaceOrder(null, null, empty)).toContain("失败")
  })

  it("checks both raw values, writes once, and resets only the v1 key", () => {
    const old = "broken"
    const getItem = vi.fn((key: string) => (key === WORKSPACE_ORDER_KEY ? old : "[]"))
    const storage = { getItem, setItem: vi.fn(), removeItem: vi.fn() }
    vi.stubGlobal("localStorage", storage)
    expect(commitWorkspaceOrder(old, null, empty)).toContain("变化")
    expect(commitWorkspaceOrder(null, "[]", null)).toContain("变化")
    expect(storage.setItem).not.toHaveBeenCalled()
    expect(storage.removeItem).not.toHaveBeenCalled()
    expect(commitWorkspaceOrder(old, "[]", null)).toBeNull()
    expect(storage.removeItem).toHaveBeenCalledExactlyOnceWith(WORKSPACE_ORDER_KEY)
    getItem.mockReturnValue("[]")
    expect(commitWorkspaceOrder("[]", "[]", empty)).toBeNull()
    expect(storage.setItem).toHaveBeenCalledExactlyOnceWith(
      WORKSPACE_ORDER_KEY,
      JSON.stringify(empty)
    )
  })

  it("rejects excess length without truncation and reports quota and removal failures", () => {
    function fail() {
      throw new Error()
    }
    const storage = { getItem: () => null, setItem: vi.fn(fail), removeItem: vi.fn(fail) }
    vi.stubGlobal("localStorage", storage)
    const huge = Array.from({ length: 8000 }, (_, i) => i.toString(16).padStart(64, "0"))
    expect(commitWorkspaceOrder(null, null, { ...empty, regular: huge })).toContain("长度")
    expect(storage.setItem).not.toHaveBeenCalled()
    expect(commitWorkspaceOrder(null, null, empty)).toContain("保存失败")
    expect(commitWorkspaceOrder(null, null, null)).toContain("重置失败")
  })
})
