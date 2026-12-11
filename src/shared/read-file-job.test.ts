import { afterEach, describe, expect, it, vi } from "vitest"
import { readFileJobBytes } from "./read-file-job"

afterEach(() => vi.unstubAllGlobals())

describe("file job byte reads", () => {
  it("aborts Chromium's actual FileReader before allowing a replacement", async () => {
    let stopped = false
    class Reader {
      onloadend?: () => void
      readAsArrayBuffer = vi.fn()
      abort() { stopped = true; this.onloadend?.() }
    }
    vi.stubGlobal("FileReader", Reader)
    const ctrl = new AbortController()
    const read = expect(readFileJobBytes(new Blob(), ctrl.signal)).rejects.toThrow("cancelled")
    ctrl.abort(new Error("cancelled"))
    expect(stopped).toBe(true)
    await read
  })

  it("keeps non-abortable fallback reads charged until they settle", async () => {
    vi.stubGlobal("FileReader", undefined)
    const complete: (() => void)[] = []
    const blob = new Blob(["x"])
    vi.spyOn(blob, "arrayBuffer").mockImplementation(() =>
      new Promise(resolve => complete.push(() => resolve(new ArrayBuffer(1)))))
    const controllers = Array.from({ length: 5 }, () => new AbortController())
    const reads = controllers.map(controller => readFileJobBytes(blob, controller.signal))
    const outcomes = Promise.allSettled(reads)
    controllers[0].abort(new Error("cancelled"))
    expect(complete).toHaveLength(4)
    complete[0]()
    await vi.waitFor(() => expect(complete).toHaveLength(5))
    complete.slice(1).forEach(finish => finish())
    expect((await outcomes).map(x => x.status)).toEqual(["rejected", "fulfilled", "fulfilled", "fulfilled", "fulfilled"])
  })
})

