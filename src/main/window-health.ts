import { app, type BrowserWindow, type IpcMainEvent } from "electron"

export function logWindowMetrics(window: BrowserWindow, reason: string): void {
  try {
    const renderer = window.webContents.getOSProcessId()
    const processes = app
      .getAppMetrics()
      .filter(({ pid, type }) => pid === renderer || pid === process.pid || type === "GPU")
      .map(({ pid, type, cpu, memory }) => ({
        pid,
        type,
        cpuPercent: Math.round(cpu.percentCPUUsage * 10) / 10,
        workingSetKB: memory.workingSetSize
      }))
    console.info("[WindowHealth]", { reason, renderer, processes })
  } catch {
    console.warn("[WindowHealth] metrics unavailable", reason)
  }
}

export function monitorMainWindow(window: BrowserWindow): void {
  const contents = window.webContents
  let lastBeat = performance.now()
  let lastSample = lastBeat
  let stalled = false
  let seen = false
  const reset = (): void => {
    lastBeat = performance.now()
    seen = false
    stalled = false
  }
  // No renderer data is logged. Only the current top frame of this WebContents
  // can mark itself alive, including deployments using a remote renderer URL.
  const beat = (event: IpcMainEvent): void => {
    if (contents.isDestroyed() || !event.senderFrame || event.senderFrame !== contents.mainFrame)
      return
    const now = performance.now()
    if (stalled)
      console.info("[WindowHealth] heartbeat resumed", { gapMs: Math.round(now - lastBeat) })
    stalled = false
    seen = true
    lastBeat = now
  }
  const childGone = (_event: unknown, details: Electron.Details): void => {
    if (details.type !== "GPU") return
    console.warn("[WindowHealth] GPU exited", {
      reason: details.reason,
      exitCode: details.exitCode
    })
    logWindowMetrics(window, "gpu-exit")
  }
  const timer = setInterval(() => {
    if (window.isDestroyed() || contents.isDestroyed()) return
    const now = performance.now()
    if (!window.isVisible() || window.isMinimized()) {
      reset()
      return
    }
    if (!stalled && now - lastBeat >= 20_000) {
      stalled = true
      console.warn("[WindowHealth] heartbeat missing", { seen, gapMs: Math.round(now - lastBeat) })
      logWindowMetrics(window, "heartbeat-missing")
      lastSample = now
    } else if (now - lastSample >= 60_000) {
      logWindowMetrics(window, stalled ? "still-missing" : "periodic")
      lastSample = now
    }
  }, 5000)
  contents.ipc.on("diagnostics:heartbeat", beat)
  contents.on("did-finish-load", reset)
  window.on("show", reset)
  window.on("restore", reset)
  app.on("child-process-gone", childGone)
  window.once("closed", () => {
    clearInterval(timer)
    app.off("child-process-gone", childGone)
  })
}
