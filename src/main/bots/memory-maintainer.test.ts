import { describe, expect, it, vi } from "vitest"
import { BotMemoryMaintainer, type BotMemoryBatch } from "./memory-maintainer"

const batch = (botId: string, conversation: string, editVersion = 1): BotMemoryBatch => ({
  botId,
  conversation,
  userText: conversation,
  editVersion,
  threadId: `thread-${botId}`,
  modelRef: null
})
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

describe("Bot background memory batches", () => {
  it("lets unrelated Bots run while serializing each audience and discarding stale edit epochs", async () => {
    const received: BotMemoryBatch[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const maintainer = new BotMemoryMaintainer(async (incoming) => {
      received.push(incoming)
      if (received.length === 1) await gate
    })
    maintainer.enqueue(batch("a", "first"))
    await tick()
    maintainer.enqueue(batch("a", "second"))
    maintainer.enqueue(batch("a", "third"))
    maintainer.enqueue(batch("b", "stale"))
    maintainer.enqueue(batch("b", "after deletion", 2))
    maintainer.enqueue({ ...batch("c", "before disabling"), botVersion: 1 })
    maintainer.enqueue({ ...batch("c", "after re-enabling"), botVersion: 3 })
    await tick()
    expect(received.map((item) => item.conversation)).toEqual([
      "first",
      "after deletion",
      "after re-enabling"
    ])
    release()
    await tick()
    expect(received.map((item) => item.conversation)).toEqual([
      "first",
      "after deletion",
      "after re-enabling",
      "second\n\nthird"
    ])
    expect(received.map((item) => item.userText)).toEqual([
      "first",
      "after deletion",
      "after re-enabling",
      "second\n\nthird"
    ])
    await maintainer.close()
  })
  it("coalesces supplements only inside the same private chat or group", async () => {
    const received: BotMemoryBatch[] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const maintainer = new BotMemoryMaintainer(async incoming => {
      received.push(incoming)
      if (received.length === 1) await gate
    })
    maintainer.enqueue(batch("same-bot", "first"))
    await tick()
    maintainer.enqueue({ ...batch("same-bot", "A1"), groupId: "a" })
    maintainer.enqueue(batch("same-bot", "private"))
    maintainer.enqueue({ ...batch("same-bot", "B1"), groupId: "b" })
    maintainer.enqueue({ ...batch("same-bot", "A2"), groupId: "a" })
    await tick()
    expect(received.map((item) => item.userText)).toEqual(["first", "A1\n\nA2", "B1"])
    release()
    await tick()
    expect(received.slice(1).map(({ groupId, userText }) => [groupId, userText]))
      .toEqual([["a", "A1\n\nA2"], ["b", "B1"], [undefined, "private"]])
    await maintainer.close()
  })

  it("bounds conversation size and aborts the active request without starting pending work", async () => {
    const received: BotMemoryBatch[] = [],
      signals: AbortSignal[] = []
    const maintainer = new BotMemoryMaintainer(async (incoming, signal) => {
      received.push(incoming)
      signals.push(signal)
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true })
      )
    })
    maintainer.enqueue(batch("a", "x".repeat(40_000)))
    await tick()
    maintainer.enqueue(batch("b", "pending"))
    await maintainer.close()
    maintainer.enqueue(batch("c", "too late"))
    await tick()
    expect(received).toHaveLength(1)
    expect(received[0].conversation.length).toBeLessThanOrEqual(12_000)
    expect(received[0].userText.length).toBeLessThanOrEqual(12_000)
    expect(signals[0].aborted).toBe(true)
  })
  it("continues other Bots after an extraction failure", async () => {
    const onError = vi.fn(),
      received: string[] = []
    const maintainer = new BotMemoryMaintainer(async (incoming) => {
      received.push(incoming.botId)
      if (incoming.botId === "a") throw new Error("provider failed")
    }, onError)
    maintainer.enqueue(batch("a", "first"))
    maintainer.enqueue(batch("b", "second"))
    await tick()
    expect(received).toEqual(["a", "b"])
    expect(onError).toHaveBeenCalledTimes(1)
    await maintainer.close()
  })
})

it("drains every pending audience even when over 200 private/group scopes finish together", async () => {
  const seen = new Set<string>()
  const release = Promise.withResolvers<void>()
  const maintainer = new BotMemoryMaintainer(async (input) => {
    seen.add(input.threadId)
    await release.promise
  })
  try {
    for (let i = 0; i < 202; i++) {
      maintainer.enqueue({
        ...batch("bot-" + (i % 101), "entry"),
        threadId: "t" + i,
        groupId: i >= 101 ? "g" : undefined
      })
      if (!i) await tick()
    }
    release.resolve()
    await tick()
    expect(seen.size).toBe(202)
  } finally {
    release.resolve()
    await maintainer.close()
  }
})

it("stops all active extractions and never calls the model for queued scopes after close", async () => {
  const active = new Set<string>()
  const aborted = new Set<string>()
  const maintainer = new BotMemoryMaintainer(async (item, signal) => {
    active.add(item.botId)
    await new Promise<void>((resolve) =>
      signal.addEventListener(
        "abort",
        () => {
          aborted.add(item.botId)
          resolve()
        },
        { once: true }
      )
    )
  })
  for (let i = 0; i < 12; i++) maintainer.enqueue(batch(String(i), "turn"))
  await tick()
  const started = new Set(active)
  await maintainer.close()
  expect(started.size).toBeGreaterThan(1)
  expect(started.size).toBeLessThan(12)
  expect(active).toEqual(started)
  expect(aborted).toEqual(started)
})
