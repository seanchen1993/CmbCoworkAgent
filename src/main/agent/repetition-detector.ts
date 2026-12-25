import { deflate } from "node:zlib"

// Same UTF-16 checkpoint positions and UTF-8 ratio as ZCode. Keep zlib off the
// Electron event loop. Never queue more than one compression per request.
const WINDOW = 4000
const STRIDE = 256
const KEEP = 2 * WINDOW
const TRIM = 4 * WINDOW

export type RepetitionLane = "text" | "reasoning" | "tool_input"
export type WindowCheck = (window: string) => Promise<boolean>

export function isCompressible(
  window: string,
  signal?: AbortSignal,
  onHit?: (ratio: number) => void
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const input = Buffer.from(window, "utf8")
    const cancel = (): void => resolve(false)
    if (signal?.aborted) return cancel()
    deflate(input, { level: 6 }, (error, compressed) => {
      signal?.removeEventListener("abort", cancel)
      if (error) reject(error)
      else {
        const hit = compressed.byteLength < input.byteLength * 0.08
        if (hit) onHit?.(compressed.byteLength / input.byteLength)
        resolve(hit)
      }
    })
    signal?.addEventListener("abort", cancel, { once: true })
  })
}

export interface RepetitionFrame {
  text?: string
  reasoning?: string
  tool_calls?: Array<{
    index?: number
    id?: string
    function?: { name?: string; arguments?: string }
  }>
}

export interface StreamHit {
  lane: RepetitionLane
  tail: string
  local: boolean
  brokenChars?: number
  observedChars: number
}

export interface StreamDetector {
  observe(frame: RepetitionFrame, active: () => boolean): StreamHit | Promise<StreamHit | undefined> | undefined
}

/** One SDK response. No promise or zlib work below the next checkpoint. */
export class RepetitionDetector implements StreamDetector {
  private lanes: Partial<Record<RepetitionLane, { text: string; next: number; trimmed: number }>> =
    {}

  constructor(
    private readonly enabled: ReadonlySet<string>,
    private readonly check: WindowCheck = isCompressible,
    private readonly cooldownRemaining?: (lane: RepetitionLane) => number | undefined
  ) {}

  observe(frame: RepetitionFrame, active: () => boolean): Promise<StreamHit | undefined> | undefined {
    if (!active()) return
    const calls = frame.tool_calls
    const reasoning = this.append("reasoning", frame.reasoning)
    const text = this.append("text", frame.text)
    const args = this.append("tool_input", calls?.[0]?.function?.arguments)
    if (reasoning || text || args) return this.scan(active)
    return
  }

  private append(kind: RepetitionLane, delta?: string): boolean {
    if (!delta || !this.enabled.has(kind)) return false
    const lane = (this.lanes[kind] ??= { text: "", next: WINDOW, trimmed: 0 })
    lane.text += delta
    if (lane.text.length > TRIM) {
      lane.trimmed += lane.text.length - KEEP
      lane.next = Math.max(WINDOW, lane.next - (lane.text.length - KEEP))
      lane.text = Buffer.from(lane.text.slice(-KEEP), "utf16le").toString("utf16le")
    }
    if (lane.text.length < lane.next) return false
    // The remaining count is measured at the end of this delta. A large
    // delta can span both skipped checkpoints and the first eligible one.
    const remaining = this.cooldownRemaining?.(kind)
    if (remaining !== undefined) {
      const resumeAt = lane.text.length + remaining
      while (lane.next <= lane.text.length && lane.next < resumeAt) lane.next += STRIDE
    }
    return lane.text.length >= lane.next
  }

  private async scan(active: () => boolean): Promise<StreamHit | undefined> {
    for (const kind of ["reasoning", "text", "tool_input"] as const) {
      const lane = this.lanes[kind]
      while (lane && lane.text.length >= lane.next && active()) {
        const end = lane.next
        lane.next += STRIDE
        const tail = lane.text.slice(end - WINDOW, end)
        if (await this.check(tail)) {
          // An allowed window must not cause the rest of this same large delta
          // to be submitted again on the next small increment.
          if (lane.next <= lane.text.length)
            lane.next += (Math.floor((lane.text.length - lane.next) / STRIDE) + 1) * STRIDE
          return active()
            ? { lane: kind, tail, local: true, observedChars: lane.trimmed + end }
            : undefined
        }
      }
    }
    return
  }
}

// A length finish can already be buffered before the SDK delivers the last delta.
export async function repeatsIncompleteFile(raw: string, signal: AbortSignal): Promise<boolean> {
  return raw.length >= WINDOW && isCompressible(raw.slice(-WINDOW), signal)
}
