import { rename } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

// Keep a completed copy available while a Windows handle temporarily denies rename.
const retryDelaysMs = [100, 250, 500, 1000, 2000, 2000, 2000]
const sharingErrors = new Set(["EBUSY", "EPERM", "EACCES"])

function isSharingError(error: unknown): error is { code: string } {
  return (
    process.platform === "win32" &&
    sharingErrors.has((error as NodeJS.ErrnoException | null)?.code ?? "")
  )
}

export async function withWindowsSharingRetry(
  operation: () => Promise<void>,
  signal?: AbortSignal,
  setWaiting?: (waiting: boolean) => void
): Promise<void> {
  let waiting = false
  try {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted()
      try {
        await operation()
        return
      } catch (error) {
        if (!isSharingError(error) || attempt >= retryDelaysMs.length) throw error
        if (!waiting) {
          waiting = true
          setWaiting?.(true)
        }
        await delay(retryDelaysMs[attempt], undefined, { signal })
      }
    }
  } finally {
    if (waiting) setWaiting?.(false)
  }
}

export function renameWithSharingRetry(
  temp: string,
  dest: string,
  signal?: AbortSignal,
  setWaiting?: (waiting: boolean) => void
): Promise<void> {
  return withWindowsSharingRetry(() => rename(temp, dest), signal, setWaiting)
}

export async function renameStagedFile(
  temp: string,
  payload: string,
  name: string,
  signal?: AbortSignal,
  setWaiting?: (waiting: boolean) => void
): Promise<void> {
  try {
    await renameWithSharingRetry(temp, join(payload, name), signal, setWaiting)
  } catch (error) {
    if (!isSharingError(error)) throw error
    const message =
      "Windows 仍无法为暂存文件改名（" +
      error.code +
      "）。" +
      "请关闭可能占用该文件的程序并检查目标目录的写入权限，然后点“重试”。" +
      "要继续使用原数据，可点“撤回未提交的迁移”。\n文件：" +
      name
    throw Object.assign(new Error(message, { cause: error }), { code: error.code })
  }
}
