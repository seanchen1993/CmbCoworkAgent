import { deflate } from "node:zlib"

// Same UTF-16 checkpoint positions and UTF-8 ratio as ZCode. Keep zlib off the
// Electron event loop. Never queue more than one compression per request.
const WINDOW = 4000
const STRIDE = 256
const KEEP = 2 * WINDOW
const TRIM = 4 * WINDOW

export type RepetitionLane = "text" | "reasoning" | "tool_input"
export type WindowCheck = (window: string) => Promise<boolean>

export function isCompressible(window: string, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const input = Buffer.from(window, "utf8")
    const cancel = (): void => resolve(false)
    if (signal?.aborted) return cancel()
    deflate(input, { level: 6 }, (error, compressed) => {
      signal?.removeEventListener("abort", cancel)
      if (error) reject(error)
      else resolve(compressed.byteLength < input.byteLength * 0.08)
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

/** One SDK response. A second tool ends live checks, not the separate
 * post-aggregation check. No promise or zlib work below the next checkpoint. */
export class RepetitionDetector {
  private lanes: Partial<Record<RepetitionLane, { text: string; next: number }>> = {}
  private toolId?: string
  private detected = false
  stopped = false

  constructor(
    private readonly enabled: ReadonlySet<string>,
    private readonly check: WindowCheck = isCompressible
  ) {}

  observeTools(calls: RepetitionFrame["tool_calls"]): void {
    if (!calls?.length) return
    const { index, id } = calls[0]
    if (calls.length > 1 || index !== 0 || (id && this.toolId && id !== this.toolId))
      this.stopped = true
    this.toolId ??= id
  }

  observe(
    frame: RepetitionFrame,
    active: () => boolean
  ): Promise<RepetitionLane | undefined> | undefined {
    if (this.stopped || !active()) return
    const calls = frame.tool_calls
    this.observeTools(calls)
    if (this.stopped || this.detected) return
    const reasoning = this.append("reasoning", frame.reasoning)
    const text = this.append("text", frame.text)
    const args = this.append("tool_input", calls?.[0]?.function?.arguments)
    if (reasoning || text || args) return this.scan(active)
    return
  }

  private append(kind: RepetitionLane, delta?: string): boolean {
    if (!delta || !this.enabled.has(kind)) return false
    const lane = (this.lanes[kind] ??= { text: "", next: WINDOW })
    lane.text += delta
    if (lane.text.length > TRIM) {
      lane.next = Math.max(WINDOW, lane.next - (lane.text.length - KEEP))
      lane.text = Buffer.from(lane.text.slice(-KEEP), "utf16le").toString("utf16le")
    }
    return lane.text.length >= lane.next
  }

  private async scan(active: () => boolean): Promise<RepetitionLane | undefined> {
    for (const kind of ["reasoning", "text", "tool_input"] as const) {
      const lane = this.lanes[kind]
      while (lane && lane.text.length >= lane.next && active()) {
        const end = lane.next
        lane.next += STRIDE
        if (await this.check(lane.text.slice(end - WINDOW, end))) {
          this.detected = true
          return active() ? kind : undefined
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
