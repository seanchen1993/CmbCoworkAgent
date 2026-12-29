import { BrowserWindow, type IpcMainInvokeEvent } from "electron"

export function gitParentHwnd(event: IpcMainInvokeEvent): string | undefined {
  if (process.platform !== "win32") return undefined
  const parent = BrowserWindow.fromWebContents(event.sender)
  if (!parent || parent.isDestroyed()) return undefined
  const handle = parent.getNativeWindowHandle()
  if (handle.length === 8) return handle.readBigUInt64LE().toString()
  if (handle.length === 4) return handle.readUInt32LE().toString()
  return undefined
}
