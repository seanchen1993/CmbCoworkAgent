import { expect, it, vi } from "vitest"
import type { BrowserWindow } from "electron"
import { configureBotFeatureWindow, confirmWorkOriginals } from "./feature-window"

const show = vi.hoisted(() => vi.fn())
vi.mock("electron", () => ({ dialog: { showMessageBox: show } }))
vi.mock("../agent/agent-run-service", () => ({}))

it("requires a visible owner and final confirmation of all pages", async () => {
  const request = { bot: "Assistant", title: "Edit\n\u202Ereport", existing: true,
    files: Array.from({ length: 11 }, (_, i) => "File-" + i + ".txt") }
  const signal = new AbortController().signal
  configureBotFeatureWindow(() => null)
  expect(await confirmWorkOriginals(request, signal)).toBe(false)
  expect(show).not.toHaveBeenCalled()
  const owner = { isVisible: () => true, isDestroyed: () => false,
    webContents: { isDestroyed: () => false } } as BrowserWindow
  configureBotFeatureWindow(() => owner)
  show.mockResolvedValueOnce({ response: 1 }).mockResolvedValueOnce({ response: 0 })
  expect(await confirmWorkOriginals(request, signal)).toBe(false)
  const [first, last] = show.mock.calls.map(call => call[1])
  expect(first).toMatchObject({ buttons: ["不转交", "下一页"], defaultId: 0, cancelId: 0 })
  expect(first.detail).toContain("已有任务　Edit��report")
  expect(first.detail).not.toContain("File-10.txt")
  expect(last.buttons).toEqual(["不转交", "允许转交全部文件"])
  expect(last.detail).toContain("File-10.txt")
  show.mockResolvedValue({ response: 1 })
  expect(await confirmWorkOriginals(request, signal)).toBe(true)
  show.mockImplementationOnce(() => { configureBotFeatureWindow(() => null); return { response: 1 } })
  expect(await confirmWorkOriginals(request, signal)).toBe(false)
})
