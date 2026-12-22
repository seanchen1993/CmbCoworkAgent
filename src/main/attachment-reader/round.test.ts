import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { once } from "node:events"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  AttachmentReadRound,
  FigureBudgetError,
  READ_TEXT,
  VIEW_IMAGE,
  readerImageOverhead
} from "./round"
import { AttachmentReview } from "./review"
import { readWithModel, type ReaderReceipt } from "./transport"

const closes: (() => void)[] = []
afterEach(() => {
  closes.splice(0).forEach((close) => close())
})

function fixture(price = 128, visual = true) {
  const controller = new AbortController()
  const readers = Array.from({ length: 2 }, (_, doc) =>
    Array.from({ length: 18 }, (_, i) =>
      vi.fn(async () => Buffer.from("RIFF0000WEBP" + doc + "-" + (i + 1)))
    )
  )
  const round = new AttachmentReadRound(
    readers.map((images, doc) => ({
      sha256: "a".repeat(64),
      revision: randomUUID(),
      name: "report.docx",
      assertCurrent: () => controller.signal.throwIfAborted(),
      passages: Array.from({ length: 100 }, (_, i) => ({
        number: i + 1,
        location: "段落" + i,
        read: async () => doc + "段" + i + "x".repeat(1000)
      })),
      completeTail: true,
      figures: images.map((readWebp, index) => ({ number: index + 1, readWebp }))
    })),
    {
      assertCurrent: () => controller.signal.throwIfAborted(),
      text: true,
      image: true,
      visionToolResults: visual,
      limits: { estimatedTokensPerImage: price },
      remainingTokens: 100000,
      signal: controller.signal
    }
  )
  closes.push(round.close)
  return { round, readers, controller, ref: round.directory()[1].ref }
}

async function serve(handler: (body: string) => unknown) {
  const server = createServer(async (req, res) => {
    let input = ""
    for await (const chunk of req) input += chunk
    const result = handler(input)
    if (typeof result === "string") res.writeHead(307, { location: result }).end()
    else if (result)
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result))
    else res.destroy()
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  closes.push(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("loopback")
  return "http://127.0.0.1:" + address.port + "/v1/chat/completions"
}

describe("isolated reader", () => {
  it("clips only the inline upper bound and preserves gaps, tail and page limits", async () => {
    const read = vi.fn(async () => "x".repeat(2100))
    const round = new AttachmentReadRound(
      [
        {
          sha256: "a".repeat(64),
          revision: randomUUID(),
          name: "report.txt",
          assertCurrent: vi.fn(),
          passages: [2, 4, 5].map((number) => ({ number, location: String(number), read })),
          completeTail: false,
          figures: []
        }
      ],
      {
        desktop: true,
        text: true,
        image: false,
        visionToolResults: false,
        remainingTokens: 5000,
        assertCurrent: vi.fn(),
        signal: new AbortController().signal
      }
    )
    closes.push(round.close)
    const ref = round.directory()[0].ref
    const request = { ref, op: "range", range: [4, 20] }
    for (const range of [
      [1, 2],
      [2, 20],
      [6, 20],
      [5, 4]
    ]) {
      await expect(round.invoke(range.join("_"), READ_TEXT, { ...request, range })).rejects.toThrow(
        "授权"
      )
    }
    await expect(round.invoke("tail", READ_TEXT, { ref, op: "tail" })).rejects.toThrow("授权")
    expect(read).not.toHaveBeenCalled()
    const first = await round.invoke("first", READ_TEXT, request)
    expect(first.positions).toEqual([4])
    expect(first.cost).toBeLessThanOrEqual(4096)
    const page = JSON.parse(first.content)
    expect(page).toMatchObject({ clipped: true, through: 4, cursor: expect.any(String) })
    const next = await round.invoke("next", READ_TEXT, { ...request, cursor: page.cursor })
    expect(next.positions).toEqual([5])
    expect(JSON.parse(next.content)).toMatchObject({ clipped: true, through: 5 })
    await expect(round.invoke("over", READ_TEXT, { ...request, range: [5, 5] })).rejects.toThrow(
      "额度"
    )
  })

  it("keeps protected sessions strict about the requested end", async () => {
    const { round, ref } = fixture()
    await expect(
      round.invoke("strict", READ_TEXT, { ref, op: "range", range: [100, 101] })
    ).rejects.toThrow("授权")
  })

  it("binds positions and cursors to the recipient, version, operation and lifetime", async () => {
    const { round, controller, ref } = fixture()
    const other = fixture()
    await expect(other.round.invoke("a", READ_TEXT, { ref, op: "tail" })).rejects.toThrow()
    await expect(round.invoke("a", READ_TEXT, { ref, op: "tail", path: ".." })).rejects.toThrow()
    const first = { ref, op: "range", range: [5, 60] }
    const page = await round.invoke("b", READ_TEXT, first)
    const { cursor, through } = JSON.parse(page.content)
    expect(through).toBeGreaterThanOrEqual(5)
    await expect(
      round.invoke("c", READ_TEXT, { ...first, range: [5, 61], cursor })
    ).rejects.toThrow()
    const next = await round.invoke("d", READ_TEXT, { ...first, cursor })
    expect(next.positions[0]).toBe(through + 1)
    const search = await round.invoke("e", READ_TEXT, { ref, op: "search", query: "段99" })
    expect(search.positions).toEqual([100])
    controller.abort()
    await expect(round.invoke("b", READ_TEXT, first)).rejects.toThrow()
  })
  it.each([
    [4096, true],
    [128, false]
  ])("does not expose infeasible graphics %i %s", async (n, vision) => {
    const { round, ref, readers } = fixture(n as number, vision as boolean)
    expect(round.directory()[1]).not.toHaveProperty("figures")
    expect(round.tools().map((t) => t.function.name)).toEqual([READ_TEXT])
    await expect(round.invoke("a", VIEW_IMAGE, { ref, figureId: 12 })).rejects.toThrow()
    expect(readers[1][11]).not.toHaveBeenCalled()
  })
  it("includes the full image wrapper in the 4096-token boundary", async () => {
    const price = 4096 - readerImageOverhead(18)
    const { round, ref } = fixture(price)
    const answer = await round.invoke("a".repeat(128), VIEW_IMAGE, { ref, figureId: 18 })
    expect(answer.cost).toBe(4096)
    const over = fixture(price + 1)
    expect(over.round.directory()[1]).not.toHaveProperty("figures")
    await expect(
      over.round.invoke("a", VIEW_IMAGE, { ref: over.ref, figureId: 18 })
    ).rejects.toThrow()
  })
  it("charges duplicate calls once and refuses replay with different arguments", async () => {
    const { round, readers, ref } = fixture()
    const request = { ref, figureId: 12 }
    const result = await round.invoke("a", VIEW_IMAGE, request)
    expect(result.content).not.toContain("base64")
    expect(await round.invoke("a", VIEW_IMAGE, request)).toEqual(result)
    await expect(round.invoke("a", VIEW_IMAGE, { ref, figureId: 13 })).rejects.toThrow()
    expect(readers[1][11]).toHaveBeenCalledTimes(1)
  })
  it("requires a real receipt and source match for each independently authorized batch", async () => {
    let behavior = "early"
    let model = "first"
    const url = await serve((raw) => {
      const { messages } = JSON.parse(raw)
      const user = JSON.parse(messages[1].content)
      const { task, position } = JSON.parse(user.question)
      if (messages.length === 2 && behavior !== "early") {
        const args =
          behavior === "partial"
            ? { ref: user.directory[0].ref, op: "search", query: "original" }
            : { ref: user.directory[0].ref, op: "range", range: [position, position] }
        return {
          choices: [
            {
              message: {
                role: "assistant",
                tool_calls: [
                  {
                    id: "read",
                    type: "function",
                    function: { name: READ_TEXT, arguments: JSON.stringify(args) }
                  }
                ]
              }
            }
          ]
        }
      }
      return {
        choices: [
          {
            message: {
              role: "assistant",
              content: JSON.stringify({
                task,
                conclusion: "analysis",
                quote: behavior === "fake" ? "unrelated" : "original " + position
              })
            }
          }
        ]
      }
    })
    const review = new AttachmentReview({
      recipient: "one",
      question: "核对全文",
      signal: new AbortController().signal,
      route: () => ({ url, account: "test", key: "test", model, inputBudget: 30000 }),
      record: vi.fn(),
      missing: [],
      source: {
        assertCurrent: vi.fn(),
        revision: randomUUID(),
        sha256: "b".repeat(64),
        completeTail: true,
        figures: [],
        name: "records.txt",
        passages: Array.from({ length: 9 }, (_, i) => ({
          number: i + 1,
          location: String(i + 1),
          read: async () => "original " + (i + 1) + "x".repeat(250) + "TAIL"
        }))
      }
    })
    const early = await review.continueOne()
    expect(early.batches[0].delivery).toBe("pending")
    expect(early.batches[0].analysis).toBeUndefined()
    behavior = "partial"
    const partial = await review.continueOne()
    expect(partial.complete).toBe(false)
    expect(partial.batches[0].delivery).toBe("partial")
    expect(partial.batches[0].analysis).toBeUndefined()
    expect(partial.batches[0].evidence).toBeUndefined()
    await expect(review.continueOne()).rejects.toThrow("重复计费")
    behavior = "fake"
    const invalid = await review.continueOne(true)
    expect(invalid.batches[0].delivery).toBe("confirmed")
    expect(invalid.batches[0].evidence).toBeUndefined()
    await expect(review.continueOne()).rejects.toThrow("重复计费")
    behavior = "normal"
    for (let n = 1; n <= 9; ++n) {
      const next = await review.continueOne(n === 1)
      expect(next.complete).toBe(n === 9)
      expect(next.batches.filter((b) => b.evidence)).toHaveLength(n)
    }
    model = "second"
    expect(() => review.progress()).toThrow("接收端")
  })

  it.each([
    { size: undefined, budget: 64000 },
    { size: 1025, budget: 64000 },
    { size: 1024, budget: 1800 },
    { size: 1024, budget: 64000 }
  ])(
    "checks review figure metadata and budget before sharing a directory %o",
    async ({ size, budget }) => {
      const handler = vi.fn(() => ({
        choices: [{ message: { role: "assistant", content: "no tool call" } }]
      }))
      const url = await serve(handler)
      const readWebp = vi.fn(async () => Buffer.alloc(1024))
      const record = vi.fn()
      const review = new AttachmentReview({
        recipient: "alice",
        question: "check figure",
        signal: new AbortController().signal,
        route: () => ({
          url,
          account: "local",
          key: "test",
          model: "visual",
          inputBudget: budget,
          visionToolResults: true,
          imageLimits: { estimatedTokensPerImage: 1024, maxImageBytes: 1024 }
        }),
        record,
        missing: [],
        source: {
          assertCurrent: vi.fn(),
          revision: randomUUID(),
          sha256: "c".repeat(64),
          name: "private.webp",
          completeTail: false,
          passages: [],
          figures: [{ number: 1, size, readWebp }]
        }
      })
      if (size === 1024 && budget === 64000) {
        await expect(review.continueOne()).resolves.toMatchObject({ complete: false })
        expect(handler).toHaveBeenCalledTimes(1)
      } else {
        await expect(review.continueOne()).rejects.toBeInstanceOf(FigureBudgetError)
        expect(handler).not.toHaveBeenCalled()
        expect(record).not.toHaveBeenCalled()
      }
      expect(readWebp).not.toHaveBeenCalled()
      expect(review.progress().batches[0].delivery).toBe("pending")
    }
  )

  it.each(["disconnect", "store"])("blocks replay after a directory failure: %s", async (mode) => {
    const handler = vi.fn(() => null)
    const url = await serve(handler)
    const review = new AttachmentReview({
      recipient: "one",
      question: "核对资料",
      signal: new AbortController().signal,
      route: () => ({ url, account: "test", key: "test", model: "first", inputBudget: 30000 }),
      record: () => {
        if (mode === "store") throw new Error("full")
      },
      missing: [],
      source: {
        assertCurrent: vi.fn(),
        revision: randomUUID(),
        sha256: "b".repeat(64),
        completeTail: true,
        figures: [],
        name: "records.txt",
        passages: [{ number: 1, location: "1", read: async () => "source" }]
      }
    })
    await expect(review.continueOne()).rejects.toThrow()
    expect(review.progress().batches[0].delivery).toBe("unknown")
    await expect(review.continueOne(true)).rejects.toThrow("不能自动重发")
    expect(handler).toHaveBeenCalledTimes(mode === "store" ? 0 : 1)
  })

  it.each(["tail", "figure", "disconnect", "redirect", "swap"])(
    "uses one request per step: %s",
    async (mode) => {
      const { round, controller, readers } = fixture()
      const received: string[] = []
      const receipts: ReaderReceipt[] = []
      const target = vi.fn()
      const other = await serve(target)
      const url = await serve((raw) => {
        received.push(raw)
        if (received.length === 1) {
          const ref = JSON.parse(JSON.parse(raw).messages[1].content).directory[1].ref
          const name = mode === "tail" ? READ_TEXT : VIEW_IMAGE
          const args = name === READ_TEXT ? { ref, op: "tail" } : { ref, figureId: 12 }
          return {
            choices: [
              {
                message: {
                  role: "assistant",
                  tool_calls: [
                    {
                      id: "call_a",
                      type: "function",
                      function: { name, arguments: JSON.stringify(args) }
                    }
                  ]
                }
              }
            ]
          }
        }
        if (mode === "disconnect") return null
        if (mode === "redirect") return other
        return { choices: [{ message: { role: "assistant", content: "answer" } }] }
      })
      const request = readWithModel({
        signal: controller.signal,
        round,
        question: "Q",
        route: () => ({
          url: mode === "swap" && received.length ? other : url,
          account: "test",
          key: "fixture",
          model: "local",
          inputBudget: 100000,
          visionToolResults: true,
          imageLimits: { estimatedTokensPerImage: 128 }
        }),
        record: (receipt) => receipts.push(receipt)
      })
      if (mode === "tail" || mode === "figure") await expect(request).resolves.toBe("answer")
      else await expect(request).rejects.toThrow()
      expect(target).not.toHaveBeenCalled()
      expect(received).toHaveLength(mode === "swap" ? 1 : 2)
      expect(received[0]).not.toMatch(/段99|base64,/)
      expect(receipts[1]).toMatchObject({ status: "confirmed", kind: "directory", positions: [] })
      if (mode === "disconnect" || mode === "redirect")
        expect(receipts.at(-1)?.status).toBe("unknown")
      if (mode === "tail") {
        expect(received[1]).toContain("1段99")
        expect(received[1]).not.toMatch(/0段99|base64,/)
      }
      if (mode === "figure") {
        expect(received[1].match(/base64,/g)).toHaveLength(1)
        expect(readers.flat().filter((fn) => fn.mock.calls.length)).toEqual([readers[1][11]])
      }
      expect(() => round.directory()).toThrow()
    }
  )
})
