import { afterEach, describe, expect, it, vi } from "vitest"
import { trackChatWidthAnchor } from "./chat-scroll-width-anchor"

function setup(withParagraph = false, nearNextMessage = false) {
  let width = 1100
  let scrollHeight = withParagraph ? 2100 : 1100
  let scrollTop = 430
  let absoluteRowTop = withParagraph ? 200 : 460
  let absoluteParagraphTop = 710
  let paragraphHeight = 120
  let lineOffset = 0
  let paragraphMounted = withParagraph
  let paragraphExpanded = withParagraph
  let canRestore = true
  let notifyResize = () => {}
  let notifyExpansion = () => {}
  const frames = new Map<number, FrameRequestCallback>()
  let nextFrame = 0
  const mountRow = vi.fn()
  const nodes = (...children: unknown[]) =>
    Object.assign(children, {
      item: (index: number) => children[index] ?? null
    })
  const measureRow = vi.fn(() => {
    const top = absoluteRowTop - scrollTop
    const height = nearNextMessage ? 700 : withParagraph ? 1_500 : 160
    return { top, bottom: top + height, height }
  })
  const paragraph = {
    closest: (selector: string) => {
      if (selector === "[data-chat-message-id]") return row
      if (selector === "[data-chat-expanded-markdown]" && paragraphExpanded) return paragraph
      return null
    },
    get parentNode() {
      return row
    },
    get childNodes(): ReturnType<typeof nodes> {
      return nodes(textNode)
    },
    getBoundingClientRect: () => ({
      top: absoluteParagraphTop - scrollTop,
      bottom: absoluteParagraphTop - scrollTop + paragraphHeight,
      height: paragraphHeight
    })
  }
  const createTextNode = () => {
    const text = "The same line of the settled reply"
    return {
      nodeType: 3,
      length: text.length,
      substringData: (start: number, count: number) => text.slice(start, start + count),
      parentElement: paragraph,
      parentNode: paragraph
    }
  }
  let textNode = createTextNode()
  const row = {
    dataset: { chatMessageId: "message" },
    getBoundingClientRect: measureRow,
    get childNodes(): ReturnType<typeof nodes> {
      return paragraphMounted ? nodes(paragraph) : nodes()
    }
  }
  const nextRow = {
    dataset: { chatMessageId: "next" },
    getBoundingClientRect: () => ({ top: 920 - scrollTop, bottom: 1_020 - scrollTop, height: 100 }),
    childNodes: nodes()
  }
  const measureLine = () => {
    const top = absoluteParagraphTop + lineOffset - scrollTop
    return { top, bottom: top + 18, height: 18 }
  }
  Object.assign(row, {
    ownerDocument: {
      elementFromPoint: (x: number, y: number) =>
        paragraphMounted && x > 0 && x < width && y > 0 && y < 600 ? paragraph : null,
      caretRangeFromPoint: () => ({
        startContainer: textNode,
        startOffset: 7,
        getBoundingClientRect: measureLine
      }),
      createRange: () => ({
        setStart: vi.fn(),
        collapse: vi.fn(),
        getBoundingClientRect: measureLine
      })
    }
  })
  const viewport = Object.assign(new EventTarget(), {
    getBoundingClientRect: () => ({ top: 0, bottom: 600, left: 0, right: width }),
    querySelectorAll: () => (nearNextMessage ? [row, nextRow] : [row]),
    querySelector: (selector: string) => (selector.includes('="next"') ? nextRow : row),
    clientHeight: 600
  })
  vi.stubGlobal("Node", { TEXT_NODE: 3 })
  Object.defineProperties(viewport, {
    clientWidth: { get: () => width },
    scrollHeight: { get: () => scrollHeight },
    scrollTop: {
      get: () => scrollTop,
      set: (value) => {
        scrollTop = value
      }
    }
  })
  vi.stubGlobal("CSS", { escape: (value: string) => value })
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(measure: () => void) {
        notifyResize = measure
      }
      observe = vi.fn()
      disconnect = vi.fn()
    }
  )
  vi.stubGlobal(
    "MutationObserver",
    class {
      constructor(change: () => void) {
        notifyExpansion = change
      }
      observe = vi.fn()
      disconnect = vi.fn()
    }
  )
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback)
    return nextFrame
  })
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id))
  const tracked = trackChatWidthAnchor(
    viewport as unknown as HTMLElement,
    () => canRestore,
    mountRow,
    withParagraph
  )
  const flush = () => {
    for (let run = 0; frames.size > 0 && run < 15; run++) {
      const pending = [...frames.values()]
      frames.clear()
      pending.forEach((callback) => callback(0))
    }
  }
  return {
    notifyResize,
    flush,
    mountRow,
    measureRow,
    tracked,
    readingY: () => absoluteRowTop - scrollTop,
    paragraphY: () => absoluteParagraphTop - scrollTop,
    lineY: () => measureLine().top,
    moveLine: (offset: number) => {
      lineOffset = offset
    },
    replaceTextNode: () => {
      textNode = createTextNode()
    },
    moveParagraphTo: (top: number) => {
      absoluteParagraphTop = top
    },
    resizeParagraph: (height: number) => {
      paragraphHeight = height
    },
    unmountParagraph: () => {
      paragraphMounted = false
    },
    expandParagraph: () => {
      paragraphExpanded = true
      notifyExpansion()
    },
    collapseParagraph: () => {
      paragraphExpanded = false
      notifyExpansion()
    },
    moveViewportTo: (top: number, deliver = true) => {
      scrollTop = top
      if (deliver) viewport.dispatchEvent(new Event("scroll"))
    },
    finishScrolling: () => viewport.dispatchEvent(new Event("scrollend")),
    resize: (nextWidth: number, nextHeight: number, nextRowTop: number, deliver = true) => {
      width = nextWidth
      scrollHeight = nextHeight
      absoluteRowTop = nextRowTop
      if (scrollTop > scrollHeight - viewport.clientHeight) {
        scrollTop = scrollHeight - viewport.clientHeight
        viewport.dispatchEvent(new Event("scroll"))
      }
      if (deliver) notifyResize()
    },
    setCanRestore: (next: boolean) => {
      canRestore = next
    }
  }
}

afterEach(() => vi.unstubAllGlobals())

describe("chat width scroll anchor", () => {
  it("preserves the same visible row offset when a split opens and then the viewport widens", () => {
    const chat = setup()
    expect(chat.readingY()).toBe(30)
    chat.resize(620, 1250, 540)
    chat.flush()
    expect(chat.readingY()).toBe(30)
    chat.resize(1100, 1100, 460)
    expect(chat.readingY()).toBe(-40)
    chat.flush()
    expect(chat.readingY()).toBe(30)
    expect(chat.mountRow).not.toHaveBeenCalled()
    chat.tracked.disconnect()
  })

  it("holds the visible paragraph when prose within the same message wraps after a split", () => {
    const chat = setup(true)
    expect(chat.paragraphY()).toBe(280)
    chat.moveParagraphTo(1010)
    chat.resize(620, 2800, 200)
    chat.flush()
    expect(chat.paragraphY()).toBe(280)
    chat.moveParagraphTo(710)
    chat.resize(1100, 2100, 200)
    chat.flush()
    expect(chat.paragraphY()).toBe(280)
    chat.tracked.disconnect()
  })

  it("falls back to the original message offset when the paragraph unmounts", () => {
    const chat = setup(true)
    chat.unmountParagraph()
    chat.moveParagraphTo(1010)
    chat.resize(620, 2800, 250)
    chat.flush()
    expect(chat.readingY()).toBe(-230)
    chat.tracked.disconnect()
  })

  it("uses the paragraph at the viewport center even when the next row is visible", () => {
    const chat = setup(true, true)
    chat.moveParagraphTo(910)
    chat.resize(620, 2800, 250)
    chat.flush()
    expect(chat.paragraphY()).toBe(280)
    chat.tracked.disconnect()
  })

  it("uses the line returned by the caret hit test in the margin between paragraphs", () => {
    const chat = setup(true)
    chat.moveParagraphTo(738)
    chat.finishScrolling()
    chat.moveParagraphTo(1010)
    chat.resize(620, 2800, 250)
    chat.flush()
    expect(chat.paragraphY()).toBe(308)
    chat.tracked.disconnect()
  })

  it("keeps the same line in a long paragraph after wrapping and a DOM remount", () => {
    const chat = setup(true)
    chat.moveParagraphTo(360)
    chat.resizeParagraph(1400)
    chat.moveLine(360)
    chat.finishScrolling()
    const lineY = chat.lineY()
    chat.resizeParagraph(1800)
    chat.moveLine(650)
    chat.replaceTextNode()
    chat.resize(620, 2800, 250)
    chat.flush()
    expect(chat.lineY()).toBe(lineY)
    chat.tracked.disconnect()
  })

  it("uses the row after the reply returns to a folded or streaming preview", () => {
    const chat = setup(true)
    chat.collapseParagraph()
    chat.moveParagraphTo(1010)
    chat.resize(620, 2800, 250)
    chat.flush()
    expect(chat.readingY()).toBe(-230)
    chat.tracked.disconnect()
  })

  it("captures the expanded text even when expanding did not move the viewport", () => {
    const chat = setup(true)
    chat.collapseParagraph()
    chat.resize(620, 2500, 200)
    chat.flush()
    chat.expandParagraph()
    const lineY = chat.lineY()
    chat.moveParagraphTo(920)
    chat.resize(850, 2500, 250)
    chat.flush()
    expect(chat.lineY()).toBe(lineY)
    chat.tracked.disconnect()
  })

  it("refreshes the text location when an expansion overlaps a pending width correction", () => {
    const chat = setup(true)
    chat.collapseParagraph()
    chat.resize(880, 2200, 200)
    chat.expandParagraph()
    chat.flush()
    const lineY = chat.lineY()
    chat.moveParagraphTo(920)
    chat.resize(620, 2500, 250)
    chat.flush()
    expect(chat.lineY()).toBe(lineY)
    chat.tracked.disconnect()
  })

  it("uses the reader's latest position and ignores same-width content growth", () => {
    const chat = setup()
    chat.moveViewportTo(390)
    chat.finishScrolling()
    expect(chat.readingY()).toBe(70)
    chat.measureRow.mockClear()
    chat.resize(1100, 1250, 460)
    chat.flush()
    expect(chat.measureRow).not.toHaveBeenCalled()
    chat.resize(620, 1300, 540)
    chat.flush()
    expect(chat.readingY()).toBe(70)
    chat.tracked.disconnect()
  })

  it("retains the snapshot after an inner scroll gesture that leaves the viewport in place", () => {
    const chat = setup()
    chat.resize(620, 1250, 540)
    chat.tracked.cancel()
    chat.flush()
    expect(chat.readingY()).toBe(30)
    chat.tracked.disconnect()
  })

  it("does not treat a later width clamp as movement from an earlier inner scroll", () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(1000)
    try {
      const chat = setup()
      chat.tracked.cancel()
      clock.mockReturnValue(1200)
      chat.resize(620, 990, 400)
      chat.flush()
      expect(chat.readingY()).toBe(30)
      chat.tracked.disconnect()
    } finally {
      clock.mockRestore()
    }
  })

  it("continues width restoration if reflow clamps the viewport during an inner scroll", () => {
    const chat = setup()
    chat.tracked.cancel()
    chat.resize(620, 990, 400)
    chat.flush()
    expect(chat.readingY()).toBe(30)
    chat.tracked.disconnect()
  })

  it("invalidates an old snapshot when the viewport has moved and is still scrolling", () => {
    const chat = setup()
    chat.tracked.cancel()
    chat.measureRow.mockClear()
    chat.moveViewportTo(390)
    expect(chat.measureRow).not.toHaveBeenCalled()
    chat.resize(620, 1250, 540)
    chat.flush()
    expect(chat.readingY()).toBe(150)
    chat.tracked.disconnect()
  })

  it("keeps the snapshot when width reflow scrolls the viewport before the observer runs", () => {
    const chat = setup()
    chat.resize(620, 990, 400)
    expect(chat.readingY()).toBe(10)
    chat.flush()
    expect(chat.readingY()).toBe(30)
    chat.tracked.disconnect()
  })

  it("yields to explicit scroll and stops restoring when reading is no longer detached", () => {
    const chat = setup()
    chat.resize(620, 1250, 540)
    chat.tracked.cancel()
    chat.moveViewportTo(500)
    chat.flush()
    expect(chat.readingY()).toBe(40)
    chat.finishScrolling()
    chat.resize(1100, 1100, 460)
    chat.setCanRestore(false)
    chat.flush()
    expect(chat.readingY()).toBe(-40)
    chat.tracked.disconnect()
  })

  it("does not restore a stale anchor after an explicit gesture during a width transition", () => {
    const chat = setup()
    chat.resize(850, 1400, 540)
    chat.tracked.cancel()
    chat.resize(700, 1400, 560, false)
    chat.moveViewportTo(620)
    chat.notifyResize()
    chat.resize(620, 1400, 580)
    chat.flush()
    expect(chat.readingY()).toBe(-60)
    chat.tracked.disconnect()
  })

  it("yields when Chromium has already applied wheel scrolling before the passive wheel callback", () => {
    const chat = setup()
    chat.resize(850, 1400, 540)
    chat.moveViewportTo(620, false)
    chat.tracked.cancel()
    chat.resize(620, 1400, 580)
    chat.flush()
    expect(chat.readingY()).toBe(-40)
    chat.tracked.disconnect()
  })

  it("preserves an explicit jump made before the resize observer delivers", () => {
    const chat = setup()
    chat.resize(620, 1250, 540, false)
    chat.tracked.cancel(true)
    chat.moveViewportTo(500)
    chat.notifyResize()
    chat.flush()
    expect(chat.readingY()).toBe(40)
    chat.tracked.disconnect()
  })
})
