import { expect, it } from "vitest"
import { acquireFileTask, beginRuntimeUpdate, enterFileTask, leaveFileTask, runtimeUpdateFailed } from "./lifecycle"
it("serializes package changes and update handoff, releases failed attempts", () => {
  expect(enterFileTask()).toBe(true)
  expect(() => beginRuntimeUpdate()).toThrow()
  expect(enterFileTask()).toBe(false)
  leaveFileTask()
  beginRuntimeUpdate()
  expect(enterFileTask()).toBe(false)
  expect(() => beginRuntimeUpdate()).toThrow()
  runtimeUpdateFailed()
  expect(enterFileTask()).toBe(true)
  leaveFileTask()
})

it("queues concurrent programs in order and removes cancelled waiters", async () => {
  const live = new AbortController().signal
  const cancelled = new AbortController()
  expect(await acquireFileTask(live)).toBe(true)
  const second = acquireFileTask(cancelled.signal)
  const third = acquireFileTask(live)
  cancelled.abort()
  await expect(second).rejects.toMatchObject({ name: "AbortError" })
  leaveFileTask()
  expect(() => beginRuntimeUpdate()).toThrow()
  expect(await third).toBe(true)
  leaveFileTask()
  beginRuntimeUpdate()
  expect(await acquireFileTask(live)).toBe(false)
  runtimeUpdateFailed()
})
