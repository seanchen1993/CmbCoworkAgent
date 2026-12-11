// Electron provides FileReader in both the renderer and its isolated preload world.
// It can abort the actual Blob read before the host makes the next permit available.
export async function readFileJobBytes(file: Blob, signal: AbortSignal): Promise<ArrayBuffer> {
  signal.throwIfAborted()
  if (typeof FileReader === "undefined") return readWithoutFileReader(file, signal)
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader()
    const abort = () => {
      reader.abort()
      reject(signal.reason)
    }
    signal.addEventListener("abort", abort, { once: true })
    reader.onloadend = () => {
      signal.removeEventListener("abort", abort)
      if (signal.aborted) reject(signal.reason)
      else if (reader.result instanceof ArrayBuffer) resolve(reader.result)
      else reject(reader.error ?? new Error("文件读取失败，请重新选择"))
    }
    try { reader.readAsArrayBuffer(file) }
    catch (error) { signal.removeEventListener("abort", abort); reject(error) }
  })
}

// A non-DOM File implementation only supplies arrayBuffer(). Keep its permit until
// the underlying read settles, even if the caller has already cancelled its ticket.
const activeReads = new Set<Promise<void>>()
async function readWithoutFileReader(file: Blob, signal: AbortSignal): Promise<ArrayBuffer> {
  while (activeReads.size >= 4) {
    await Promise.race(activeReads)
    signal.throwIfAborted()
  }
  const read = file.arrayBuffer()
  const settled = read.then(() => undefined, () => undefined)
  activeReads.add(settled)
  try {
    const result = await read
    signal.throwIfAborted()
    return result
  } finally { activeReads.delete(settled) }
}
