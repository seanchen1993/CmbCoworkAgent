import { expect, it } from "vitest"
import {
  acquireFileTask,
  beginRuntimeUpdate,
  enterFileTask,
  leaveFileTask,
  runtimeUpdateFailed
} from "./lifecycle"
it("serializes package changes and update handoff, releases failed attempts", () => {
  expect(enterFileTask()).toBe(true)
  expect(() => beginRuntimeUpdate()).toThrow()
  expect(enterFileTask()).toBe(true)
  expect(enterFileTask()).toBe(false)
  leaveFileTask()
  expect(() => beginRuntimeUpdate()).toThrow()
  leaveFileTask()
  beginRuntimeUpdate()
  expect(enterFileTask()).toBe(false)
  expect(() => beginRuntimeUpdate()).toThrow()
  runtimeUpdateFailed()
  expect(enterFileTask()).toBe(true)
  leaveFileTask()
})

it("admits two programs, then hands off in order and removes cancelled waiters", async () => {
  const live = new AbortController().signal
  const cancelled = new AbortController()
  expect(await acquireFileTask(live)).toBe(true)
  expect(await acquireFileTask(live)).toBe(true)
  const waiting = acquireFileTask(cancelled.signal)
  const third = acquireFileTask(live)
  const fourth = acquireFileTask(live)
  cancelled.abort()
  await expect(waiting).rejects.toMatchObject({ name: "AbortError" })
  expect(enterFileTask()).toBe(false)
  leaveFileTask()
  expect(() => beginRuntimeUpdate()).toThrow()
  expect(await third).toBe(true)
  expect(enterFileTask()).toBe(false)
  leaveFileTask()
  expect(await fourth).toBe(true)
  leaveFileTask()
  expect(() => beginRuntimeUpdate()).toThrow()
  leaveFileTask()
  beginRuntimeUpdate()
  expect(await acquireFileTask(live)).toBe(false)
  runtimeUpdateFailed()
})
