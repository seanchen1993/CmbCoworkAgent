import { extname } from "node:path"
import {
  chatImageExtensions, MAX_ATTACHMENT_IMAGE_BYTES, MAX_ATTACHMENT_PICKER_FILES, MAX_ATTACHMENT_TOTAL_BYTES
} from "../shared/file-attachment"

class ImageDecodeSlots {
  private running = 0
  private reservedBytes = 0
  private readonly waiting: (() => void)[] = []

  constructor(private readonly capacity: number) {}

  async run<T>(size: number, wait: boolean, signal: AbortSignal | undefined,
    decode: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted()
    if (this.running >= this.capacity && !wait ||
        this.running + this.waiting.length >= MAX_ATTACHMENT_PICKER_FILES ||
        this.reservedBytes + size > MAX_ATTACHMENT_TOTAL_BYTES)
      throw new Error("其他图片正在处理，请稍后重试")
    this.reservedBytes += size
    try {
      if (this.running < this.capacity) this.running++
      else await new Promise<void>((resolve, reject) => {
        const grant = () => {
          signal?.removeEventListener("abort", abort)
          this.running++
          resolve()
        }
        const abort = () => {
          this.waiting.splice(this.waiting.indexOf(grant), 1)
          reject(signal?.reason)
        }
        this.waiting.push(grant)
        signal?.addEventListener("abort", abort, { once: true })
      })
      try {
        signal?.throwIfAborted()
        return await decode()
      } finally {
        this.running--
        this.waiting.shift()?.()
      }
    } finally {
      this.reservedBytes -= size
    }
  }
}

const sendSlots = new ImageDecodeSlots(3)
const previewSlots = new ImageDecodeSlots(2)
type Preview = { thumbnail: boolean; maxBytes: number }

/** Decode and normalize in the image worker. A validation-only call publishes no asset. */
export function decodeChatImage(name: string, bytes: ArrayBuffer, tempPath?: string, signal?: AbortSignal) {
  return decode(name, bytes, signal, tempPath)
}

export function decodeInlineChatImage(name: string, bytes: ArrayBuffer, signal?: AbortSignal) {
  return decode(name, bytes, signal, undefined, true)
}

/** History decoding cannot consume an upload slot. */
export function decodePreviewImage(name: string, bytes: ArrayBuffer, preview?: Preview, signal?: AbortSignal) {
  return decode(name, bytes, signal, undefined, true, preview, true)
}

async function decode(name: string, bytes: ArrayBuffer, signal?: AbortSignal, tempPath?: string,
  includeData = false, preview?: Preview, history = false) {
  const extension = extname(name).toLowerCase()
  if (!chatImageExtensions.includes(extension) || !bytes.byteLength || bytes.byteLength > MAX_ATTACHMENT_IMAGE_BYTES)
    throw new Error("图片格式或大小超限")
  const slots = history ? previewSlots : sendSlots
  return slots.run(bytes.byteLength, history || !!signal, signal, async () => {
    const { default: launch } = await import("./chat-image-worker?nodeWorker")
    signal?.throwIfAborted()
    const worker = launch({
      workerData: { bytes, extension, tempPath, includeData, preview }, transferList: [bytes],
      resourceLimits: { maxOldGenerationSizeMb: 128 }
    })
    const result = Promise.withResolvers<{ width: number; height: number; normalizedBytes: number; data?: Uint8Array }>()
    // The Worker "online" event precedes module loading. Wait for our own
    // handshake before terminating on cancellation, keeping the slot reserved.
    let ready = false
    const abort = () => {
      if (ready) result.reject(signal?.reason)
    }
    signal?.addEventListener("abort", abort, { once: true })
    const timer = setTimeout(() => result.reject(new Error("图片解析超时")), 15_000)
    try {
      worker.once("error", result.reject)
      worker.once("exit", () => result.reject(new Error("图片解析任务已结束")))
      worker.on("message", value => {
        if (!ready) {
          if (value !== "ready") return result.reject(new Error("图片解析任务未就绪"))
          ready = true
          if (signal?.aborted) abort()
          else worker.postMessage("decode")
          return
        }
        if (value.error) result.reject(new Error(value.error))
        else result.resolve(value)
      })
      return await result.promise
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      // The staging owner may remove the temporary file as soon as this promise settles.
      await worker.terminate()
    }
  })
}
