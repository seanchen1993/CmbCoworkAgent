import { rename } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

// Keep a completed copy available while a Windows handle temporarily denies rename.
const retryDelaysMs = [100, 250, 500, 1000, 2000, 2000, 2000]
const sharingErrors = new Set(["EBUSY", "EPERM", "EACCES"])

export async function renameStagedFile(
  temp: string,
  payload: string,
  name: string,
  signal?: AbortSignal,
  setWaiting?: (waiting: boolean) => void
): Promise<void> {
  const dest = join(payload, name)
  let waiting = false
  try {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted()
      try {
        await rename(temp, dest)
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (process.platform !== "win32" || !code || !sharingErrors.has(code)) throw error
        if (attempt >= retryDelaysMs.length) {
          const message =
            "Windows 仍无法为暂存文件改名（" +
            code +
            "）。" +
            "请关闭可能占用该文件的程序并检查目标目录的写入权限，然后点“重试”。" +
            "要继续使用原数据，可点“撤回未提交的迁移”。\n文件：" +
            name
          throw Object.assign(new Error(message, { cause: error }), { code })
        }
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
