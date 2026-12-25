// Serialize approved executions with runtime updates. Do not swap the
// interpreter while a task still owns file or package handles.
let state: "idle" | "task" | "updating" = "idle"
export function enterFileTask() {
  if (state !== "idle") return false
  state = "task"
  return true
}
const waiting = new Set<() => void>()

// Wait only after approval. Transfer ownership directly to the oldest live caller.
export async function acquireFileTask(signal: AbortSignal) {
  signal.throwIfAborted()
  if (state !== "task") return enterFileTask()
  return new Promise<boolean>((resolve, reject) => {
    const cancel = () => {
      waiting.delete(grant)
      reject(signal.reason)
    }
    const grant = () => {
      waiting.delete(grant)
      signal.removeEventListener("abort", cancel)
      resolve(true)
    }
    waiting.add(grant)
    signal.addEventListener("abort", cancel, { once: true })
  })
}

export function leaveFileTask() {
  if (state !== "task") return
  const next = waiting.values().next().value
  if (next) next()
  else state = "idle"
}
export function beginRuntimeUpdate() {
  if (state !== "idle") throw new Error("正在处理文件或更新，请在任务结束后重试。")
  state = "updating"
}
export function runtimeUpdateFailed() {
  if (state === "updating") state = "idle"
}
