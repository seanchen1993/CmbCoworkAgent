// Capture before console-gate mutes normal logging. Never forward rejection
// values, messages, URLs or paths through this always-on channel.
const report = console.error.bind(console)
let nextReset = 0
let remaining = 0

export function reportWindowFault(
  kind: "error" | "unhandledrejection" | "react" | "workspace-refresh" | "heartbeat",
  reason: unknown
): void {
  const now = performance.now()
  if (now >= nextReset) {
    nextReset = now + 60_000
    remaining = 10
  }
  if (remaining <= 0) return
  remaining--
  let category = "unknown"
  let locations = ""
  try {
    if (reason instanceof Error) {
      const name = reason.name
      if (
        typeof name === "string" &&
        /^(Type|Range|Reference|Syntax|URI|Eval|Aggregate)?Error$/.test(name)
      ) {
        category = name
      }
      const stack = reason.stack
      if (typeof stack === "string") {
        locations = stack
          .slice(0, 4096)
          .split("\n")
          .slice(1, 6)
          .map((line) => line.match(/\.m?js:(\d{1,8}:\d{1,8})\)?\s*$/)?.[1])
          .filter(Boolean)
          .join(",")
      }
    }
  } catch {
    // Even reading a rejection's stack can throw.
  }
  report("[WindowHealth]", kind, category, locations)
}

let lastSlowUpdate = -Infinity

export function reportSlowUpdate(start: number, kind: "patch" | "rescan" | undefined): void {
  const now = performance.now()
  if (now - start < 1000 || now - lastSlowUpdate < 10_000) return
  lastSlowUpdate = now
  report(
    "[WindowHealth] slow workspace refresh",
    kind === "patch" ? "patch" : "rescan",
    Math.round(now - start)
  )
}

export function installWindowHealth(): () => void {
  const onError = (event: ErrorEvent): void => reportWindowFault("error", event.error)
  const onRejection = (event: PromiseRejectionEvent): void =>
    reportWindowFault("unhandledrejection", event.reason)
  window.addEventListener("error", onError)
  window.addEventListener("unhandledrejection", onRejection)
  const timer = window.setInterval(() => {
    try {
      window.electron.ipcRenderer.send("diagnostics:heartbeat")
    } catch (error) {
      reportWindowFault("heartbeat", error)
    }
  }, 5000)
  return () => {
    window.clearInterval(timer)
    window.removeEventListener("error", onError)
    window.removeEventListener("unhandledrejection", onRejection)
  }
}
