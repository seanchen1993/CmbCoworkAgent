// Each Windows sandbox can commit up to 1 GiB. Allow a second conversation to
// progress while bounding memory and keeping updates strictly exclusive.
const capacity = 2
let active = 0
let updating = false
export function enterFileTask() {
  if (updating || active === capacity) return false
  active++
  return true
}
const waiting = new Set<() => void>()

// Wait only after approval. Transfer a slot directly to the oldest live caller.
export async function acquireFileTask(signal: AbortSignal) {
  signal.throwIfAborted()
  if (updating || active < capacity) return enterFileTask()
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
  if (!active) return
  const next = waiting.values().next().value
  if (next) next()
  else active--
}
export function beginRuntimeUpdate() {
  if (active || updating) throw new Error("正在处理文件或更新，请在任务结束后重试。")
  updating = true
}
export function runtimeUpdateFailed() {
  updating = false
}
