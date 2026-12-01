import { EventEmitter } from "node:events"
import type { BrowserWindow } from "electron"
import { afterEach, expect, it, vi } from "vitest"
import type { ApprovalRequest } from "../types"
import {
  prepareShellApprovalDelivery,
  setShellApprovalWindowProvider
} from "./shell-approval-delivery"

const request: ApprovalRequest = {
  id: "request",
  tool_call: { id: "call", name: "execute", args: {} },
  safety_level: "needs_approval",
  operation: "execute",
  cwd: "/workspace",
  allowed_decisions: ["approve", "reject"],
  allowed_approval_types: ["approve", "reject"]
}

function mainWindow(crashed = false) {
  const contents = Object.assign(new EventEmitter(), {
    id: 7,
    isDestroyed: () => false,
    isCrashed: () => crashed,
    send: vi.fn()
  })
  const window = { webContents: contents, isDestroyed: () => false }
  setShellApprovalWindowProvider(() => window as unknown as BrowserWindow)
  return contents
}

afterEach(() => setShellApprovalWindowProvider(() => null))

it.each(["no-chat-window", "crashed-chat-window"])("reports an unavailable %s", (kind) => {
  if (kind === "crashed-chat-window") mainWindow(true)
  const unavailable = vi.fn()
  const delivery = prepareShellApprovalDelivery("t", request, undefined, unavailable)
  delivery.send()
  expect(delivery.targetIds).toEqual([])
  expect(unavailable).toHaveBeenCalledOnce()
  delivery.dispose()
})

it("settles when the chat renderer disappears during an approval", () => {
  const contents = mainWindow()
  const unavailable = vi.fn()
  const delivery = prepareShellApprovalDelivery("t", request, undefined, unavailable)
  delivery.send()
  expect(contents.send).toHaveBeenCalledWith("approval:request:t", request)
  contents.emit("render-process-gone")
  expect(unavailable).toHaveBeenCalledOnce()
  delivery.dispose()
  expect(contents.listenerCount("destroyed")).toBe(0)
})

it("can still receive an IM decision after desktop delivery fails", () => {
  const contents = mainWindow()
  contents.send.mockImplementation(() => {
    throw new Error("closed")
  })
  let publicationFailed!: () => void
  const stopTracking = vi.fn()
  const remote = {
    canPublish: () => true,
    trackHeadlessApproval(_id: string, failed: () => void) {
      publicationFailed = failed
      return stopTracking
    }
  }
  const unavailable = vi.fn()
  const delivery = prepareShellApprovalDelivery("t", request, remote, unavailable)
  delivery.send()
  expect(unavailable).not.toHaveBeenCalled()
  publicationFailed()
  expect(unavailable).toHaveBeenCalledOnce()
  delivery.dispose()
  expect(stopTracking).toHaveBeenCalledOnce()
})
