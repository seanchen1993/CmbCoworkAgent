import type { ChatScrollSessionAnchor } from "./chat-scroll-session-store"

const messageSelector = "[data-chat-message-id]"
const expandedMarkdownAttribute = "data-chat-expanded-markdown"
const expandedMarkdownSelector = `[${expandedMarkdownAttribute}]`
const settleFrames = 3
const maxRestoreFrames = 10
const scrollGestureGraceMs = 50

type TextAnchor = {
  path: number[]
  offset: number
  context: string
  offsetFromViewportTop: number
}

type ChatWidthAnchor = ChatScrollSessionAnchor & {
  text?: TextAnchor
}

function textContext(node: Text, offset: number): string {
  const start = Math.max(0, offset - 16)
  return node.substringData(start, offset + 16 - start)
}

function isExpandedText(node: Node, row: HTMLElement): node is Text {
  const parent = node.parentElement
  return (
    node.nodeType === Node.TEXT_NODE &&
    parent?.closest(messageSelector) === row &&
    Boolean(parent.closest(expandedMarkdownSelector)) &&
    !parent.closest("[data-chat-search-ignore]")
  )
}

function captureTextAnchor(
  row: HTMLElement,
  x: number,
  y: number,
  top: number,
  bottom: number
): TextAnchor | undefined {
  const document = row.ownerDocument
  if (!document.elementFromPoint(x, y)?.closest(expandedMarkdownSelector)) return
  const caret = document.caretRangeFromPoint?.(x, y)
  if (!caret || !isExpandedText(caret.startContainer, row)) return
  const { startContainer, startOffset } = caret
  const rect = caret.getBoundingClientRect()
  if (!rect.height || rect.bottom <= top || rect.top >= bottom) return
  const context = textContext(startContainer, startOffset)
  if (!context) return

  // Store child indexes rather than holding the text node across a virtual row remount.
  const path: number[] = []
  for (let node: Node = startContainer; node !== row; ) {
    const parent = node.parentNode
    if (!parent) return
    path.push(Array.prototype.indexOf.call(parent.childNodes, node))
    node = parent
  }
  return { path, offset: startOffset, context, offsetFromViewportTop: rect.top - top }
}

function measureTextAnchor(row: HTMLElement, anchor: TextAnchor): DOMRect | undefined {
  let node: Node = row
  for (let index = anchor.path.length - 1; index >= 0; index--) {
    const child = node.childNodes.item(anchor.path[index])
    if (!child) return
    node = child
  }
  if (
    !isExpandedText(node, row) ||
    anchor.offset > node.length ||
    textContext(node, anchor.offset) !== anchor.context
  )
    return
  const range = row.ownerDocument.createRange()
  range.setStart(node, anchor.offset)
  range.collapse(true)
  const rect = range.getBoundingClientRect()
  return rect.height ? rect : undefined
}

export function captureReadingAnchor(
  viewport: HTMLElement,
  retainText = false
): ChatWidthAnchor | undefined {
  const { top, bottom, left, right } = viewport.getBoundingClientRect()
  if (bottom <= top) return undefined
  let anchor: ChatScrollSessionAnchor | undefined
  let textRow: HTMLElement | undefined
  let textAnchor: ChatScrollSessionAnchor | undefined
  const y = (top + bottom) / 2
  for (const row of viewport.querySelectorAll<HTMLElement>(messageSelector)) {
    const messageId = row.dataset.chatMessageId
    const rect = row.getBoundingClientRect()
    if (!messageId || rect.bottom <= top || rect.top >= bottom) continue
    const offsetFromViewportTop = rect.top - top
    if (retainText && rect.top < top && rect.bottom > y) {
      textRow = row
      textAnchor = { messageId, offsetFromViewportTop }
    }
    if (anchor && Math.abs(offsetFromViewportTop) >= Math.abs(anchor.offsetFromViewportTop))
      continue
    anchor = { messageId, offsetFromViewportTop }
  }
  if (!textRow || !textAnchor) return anchor
  const text = captureTextAnchor(textRow, (left + right) / 2, y, top, bottom)
  if (text) return { ...textAnchor, text }
  return anchor
}

export function trackChatWidthAnchor(
  viewport: HTMLElement,
  canRestore: () => boolean,
  mountAnchorRow: (messageId: string) => void,
  retainText = false
): { cancel: (forgetAnchor?: boolean) => void; disconnect: () => void } {
  let width = viewport.clientWidth
  let anchor: ChatWidthAnchor | undefined
  let frame: number | undefined
  let restoredTop: number | undefined
  let lastObservedTop = viewport.scrollTop
  let scrollGesture: { top: number; expires: number } | undefined
  let expansionChanged = false

  const cancel = (): void => {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
  }
  const forget = (): void => {
    anchor = undefined
    restoredTop = undefined
    scrollGesture = undefined
    expansionChanged = false
  }
  const yieldToScrollGesture = (top: number): boolean => {
    if (scrollGesture && performance.now() > scrollGesture.expires) scrollGesture = undefined
    if (!scrollGesture || top === scrollGesture.top) return false
    if (top < scrollGesture.top) {
      const bottom = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
      // When reflow lowers the scroll limit, the browser can clamp even after an inner gesture.
      if (scrollGesture.top > bottom && top === bottom) {
        scrollGesture.top = top
        return false
      }
    }
    cancel()
    forget()
    return true
  }
  const recordProgrammaticScroll = (): void => {
    lastObservedTop = viewport.scrollTop
    if (scrollGesture) scrollGesture.top = lastObservedTop
  }
  const invalidateOnScroll = (): void => {
    if (!anchor) return
    lastObservedTop = viewport.scrollTop
    if (yieldToScrollGesture(lastObservedTop)) return
    // Inner scroll gestures leave the viewport alone. Width reflow can scroll it before ResizeObserver runs.
    if (frame !== undefined || restoredTop === lastObservedTop || viewport.clientWidth !== width)
      return
    forget()
  }
  const remember = (): void => {
    if (
      frame !== undefined ||
      viewport.clientWidth !== width ||
      (!expansionChanged && restoredTop === viewport.scrollTop)
    )
      return
    if (!canRestore()) {
      forget()
      return
    }
    lastObservedTop = viewport.scrollTop
    scrollGesture = undefined
    expansionChanged = false
    anchor = captureReadingAnchor(viewport, retainText)
  }
  const expansionObserver = retainText ? new MutationObserver(() => {
    // The reader can expand in place, including while the width is still settling.
    expansionChanged = true
    remember()
  }) : undefined
  const observer = new ResizeObserver(() => {
    const nextWidth = viewport.clientWidth
    if (nextWidth === width) return
    width = nextWidth
    if (!width || !canRestore()) {
      cancel()
      forget()
      return
    }
    if (!anchor) {
      remember()
      return
    }
    cancel()
    const { messageId, offsetFromViewportTop, text } = anchor
    const selector = `${messageSelector}[data-chat-message-id="${CSS.escape(messageId)}"]`
    let attempts = 0
    let stableFrames = 0
    let mounted = false
    const restore = (): void => {
      frame = undefined
      if (yieldToScrollGesture(viewport.scrollTop)) return
      if (!canRestore()) {
        forget()
        return
      }
      const row = viewport.querySelector<HTMLElement>(selector)
      if (row) {
        const textRect = text && measureTextAnchor(row, text)
        const rect = textRect ?? row.getBoundingClientRect()
        const offset =
          text && textRect
            ? text.offsetFromViewportTop
            : Math.max(offsetFromViewportTop, 1 - rect.height)
        const delta = rect.top - viewport.getBoundingClientRect().top - offset
        const top = Math.max(
          0,
          Math.min(viewport.scrollHeight - viewport.clientHeight, viewport.scrollTop + delta)
        )
        if (Math.abs(top - viewport.scrollTop) > 1) {
          viewport.scrollTop = top
          recordProgrammaticScroll()
          stableFrames = 0
        } else {
          stableFrames++
        }
      } else if (!mounted) {
        mounted = true
        mountAnchorRow(messageId)
        recordProgrammaticScroll()
      }
      attempts++
      if (stableFrames < settleFrames && attempts < maxRestoreFrames) {
        frame = requestAnimationFrame(restore)
      } else {
        restoredTop = viewport.scrollTop
        if (expansionChanged) remember()
      }
    }
    // Virtuoso measures newly wrapped rows on the next animation frame.
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(restore)
    })
  })

  viewport.addEventListener("scroll", invalidateOnScroll, { passive: true })
  viewport.addEventListener("scrollend", remember)
  remember()
  observer.observe(viewport)
  expansionObserver?.observe(viewport, {
    attributes: true,
    attributeFilter: [expandedMarkdownAttribute],
    subtree: true
  })
  return {
    cancel: (forgetAnchor = false) => {
      if (forgetAnchor) {
        cancel()
        forget()
      } else if (anchor) {
        // A passive wheel callback can run after Chromium has already moved the viewport.
        scrollGesture = { top: lastObservedTop, expires: performance.now() + scrollGestureGraceMs }
        yieldToScrollGesture(viewport.scrollTop)
      }
    },
    disconnect: () => {
      cancel()
      observer.disconnect()
      expansionObserver?.disconnect()
      viewport.removeEventListener("scroll", invalidateOnScroll)
      viewport.removeEventListener("scrollend", remember)
    }
  }
}
