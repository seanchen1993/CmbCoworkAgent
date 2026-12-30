import { expect, it, vi } from "vitest"
import type { BrowserWindow } from "electron"
import { configureBotFeatureWindow, openBoardHandoff } from "./feature-window"
import { notifyIfBackground } from "../services/notify"

const desktop = vi.hoisted(() => ({
  focused: true, show: vi.fn(), on: vi.fn(), send: vi.fn(), restore: vi.fn(), focus: vi.fn()
}))
vi.mock("../agent/agent-run-service", () => ({ createBrowserWindowAgentRunDelivery: vi.fn() }))
vi.mock("electron", () => ({
  BrowserWindow: { getFocusedWindow: () => desktop.focused && { isFocused: () => true } },
  Notification: class {
    static isSupported() { return true }
    show = desktop.show
    on = desktop.on
  }
}))

it("前台不弹，后台通知点击恢复主窗口并定位到原任务", () => {
  const win = { ...desktop, isMinimized: () => true, isDestroyed: () => false,
    webContents: { send: desktop.send, isDestroyed: () => false } }
  configureBotFeatureWindow(() => win as unknown as BrowserWindow)
  const notify = () => notifyIfBackground("TASK-1 · 检查报告", "审核中 · 报告已提交", () => openBoardHandoff("work", 23))
  notify()
  expect(desktop.show).not.toHaveBeenCalled()
  desktop.focused = false
  notify()
  expect(desktop.show).toHaveBeenCalledOnce()
  expect(desktop.on).toHaveBeenCalledWith("click", expect.any(Function))
  desktop.on.mock.calls[0][1]()
  expect(desktop.restore).toHaveBeenCalledOnce()
  expect(desktop.focus).toHaveBeenCalledOnce()
  expect(desktop.send).toHaveBeenCalledWith("bots:board:open", "local", "work", 23)
  configureBotFeatureWindow(() => null)
  desktop.on.mock.calls[0][1]()
  expect(desktop.send).toHaveBeenCalledOnce()
})
