import { createRequire } from "node:module"
import { readFile } from "node:fs/promises"
import { setImmediate as yieldToMain } from "node:timers/promises"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>()
  return { ...fs, readFile: vi.fn(fs.readFile) }
})

const require = createRequire(import.meta.url)

describe("Chinese search dictionary", () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
  })

  it("leaves the dictionary unopened on import and on English-only searches", async () => {
    const { prepareChineseTokenizer } = await import("./chinese-tokenizer")
    expect(prepareChineseTokenizer("find_project_v2")).toBeUndefined()
    expect(readFile).not.toHaveBeenCalled()
  })

  it("yields while opening one dictionary for concurrent searches and preserves word boundaries", async () => {
    // segment's tokenizer modules have process-local state: collect the reference results
    // before constructing the search instance.
    const reference = new (require("segment"))()
    reference.useDefault()
    const inputs = [
      "数据库连接池",
      "工作流运行状态",
      "浏览器自动化测试",
      "采纳率统计",
      "跨会话搜索",
      "研发效能看板",
      "项目部署单元",
      "南京市长江大桥",
      "一九八八年",
      "查找项目文档与工作区"
    ]
    const expected = inputs.map((text) =>
      reference.doSegment(text, { simple: true, stripPunctuation: true })
    )
    const { prepareChineseTokenizer, tokenizeChinese } = await import("./chinese-tokenizer")
    const first = Promise.all([
      prepareChineseTokenizer(...inputs.slice(0, 5)),
      prepareChineseTokenizer(...inputs.slice(5))
    ])
    let beats = 0
    let done = false
    const heartbeat = (async () => {
      while (!done) {
        await yieldToMain()
        beats++
      }
    })()
    try {
      await first
    } finally {
      done = true
      await heartbeat
    }
    expect(beats).toBeGreaterThan(2)
    expect(inputs.map(tokenizeChinese)).toEqual(expected)
    await prepareChineseTokenizer("工作流")
    expect(readFile).toHaveBeenCalledTimes(4)
  })

  it("discards a failed partial load and can retry", async () => {
    vi.mocked(readFile)
      .mockResolvedValueOnce("伪造|0x1000|4\n")
      .mockRejectedValueOnce(new Error("read interrupted"))
    const { prepareChineseTokenizer, tokenizeChinese } = await import("./chinese-tokenizer")
    await expect(prepareChineseTokenizer("测试")).rejects.toThrow("read interrupted")
    await prepareChineseTokenizer("数据库连接池")
    expect(tokenizeChinese("数据库连接池")).toEqual(["数据库", "连接", "池"])
  })

  it("retains single-line groups and words with shared attributes across successive activations", async () => {
    vi.mocked(readFile)
      .mockResolvedValueOnce("玥玥|0x100000|99999\n")
      .mockResolvedValueOnce("鑫玥|0x100000|99999\n鑫龘|0x100000|99999\n")
      .mockResolvedValueOnce("鑫龘|0x100000|100000\n")
      .mockResolvedValueOnce("")
    const { prepareChineseTokenizer, tokenizeChinese } = await import("./chinese-tokenizer")
    await prepareChineseTokenizer("玥")
    expect(tokenizeChinese("玥玥")).toEqual(["玥玥"])
    await prepareChineseTokenizer("鑫龘")
    expect(tokenizeChinese("鑫玥")).toEqual(["鑫玥"])
    expect(tokenizeChinese("鑫龘")).toEqual(["鑫龘"])
    expect(tokenizeChinese("玥玥")).toEqual(["玥玥"])
    expect(readFile).toHaveBeenCalledTimes(4)
  })
})
