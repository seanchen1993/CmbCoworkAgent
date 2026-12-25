import { expect, it } from "vitest"
import { beginRuntimeUpdate, enterFileTask, leaveFileTask, runtimeUpdateFailed } from "./lifecycle"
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
