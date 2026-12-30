import { afterEach, expect, it, vi } from "vitest"
import { subscribeStreamView } from "./stream-view-subscription"

afterEach(() => { vi.useRealTimers() })

it("batches only live paints, flushes stop and never replays a cancelled timer into another turn", () => {
  vi.useFakeTimers()
  let state = { isLoading: false, messageAttempts: {}, text: "" }
  let update!: () => void
  const dispose = vi.fn()
  const seen: string[] = []
  const unsubscribe = subscribeStreamView(
    listener => { update = listener; return dispose },
    () => state,
    () => seen.push(state.text)
  )
  state = { ...state, isLoading: true, text: "start" }
  update()
  for (let n = 0; n < 200; n++) {
    state = { ...state, text: String(n) }
    update()
  }
  expect(seen).toEqual(["start"])
  vi.advanceTimersByTime(50)
  expect(seen.at(-1)).toBe("199")
  state = { ...state, text: "discard" }
  update()
  state = { ...state, messageAttempts: {}, text: "retry" }
  update()
  state = { ...state, text: "delta" }
  update()
  state = { ...state, isLoading: false, text: "partial" }
  update()
  state = { ...state, isLoading: true, text: "next" }
  update()
  vi.advanceTimersByTime(100)
  expect(seen).toEqual(["start", "199", "retry", "partial", "next"])
  update()
  unsubscribe()
  expect(dispose).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
