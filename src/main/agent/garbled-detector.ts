import type { RepetitionFrame, RepetitionLane, StreamDetector, StreamHit } from "./repetition-detector"

export const GARBLED_WINDOW = 192
const CONTEXT = 2048

export class GarbledDetector implements StreamDetector {
  private lanes: Partial<
    Record<RepetitionLane, { text: string; pending: number; observed: number }>
  > = {}

  constructor(private readonly enabled: ReadonlySet<string>) {}

  observe(frame: RepetitionFrame): StreamHit | undefined {
    let hit: StreamHit | undefined
    for (const lane of ["reasoning", "text", "tool_input"] as const) {
      const delta = lane === "tool_input" ? frame.tool_calls?.[0]?.function?.arguments : frame[lane]
      if (!delta || !this.enabled.has(lane)) continue
      const state = (this.lanes[lane] ??= { text: "", pending: 0, observed: 0 })
      for (let offset = 0; offset < delta.length;) {
        const size = Math.min(GARBLED_WINDOW - state.pending, delta.length - offset)
        state.text = (state.text + delta.slice(offset, offset + size)).slice(-CONTEXT)
        state.observed += size
        state.pending += size
        offset += size
        if (state.pending < GARBLED_WINDOW) continue
        state.pending = 0
        let broken = 0
        for (const char of state.text.slice(-GARBLED_WINDOW)) {
          const code = char.charCodeAt(0)
          if (char === "\uFFFD" || (code < 32 && !"\n\r\t".includes(char)) || code === 127) broken++
        }
        if (broken >= 8 && !hit?.local) {
          hit = {
            lane,
            tail: state.text,
            local: broken >= 32,
            brokenChars: broken,
            observedChars: state.observed
          }
        }
      }
    }
    return hit
  }
}
