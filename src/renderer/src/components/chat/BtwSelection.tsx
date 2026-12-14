import { useEffect, useState, type RefObject } from "react"
import { MessageSquareText } from "lucide-react"
import type { BtwReference } from "@/lib/btw-references"

function sourceId(row: HTMLElement) {
  return row.dataset.compactSourceMessageId ?? row.dataset.chatMessageId
}

function selectedRow(root: HTMLElement) {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || !selection.rangeCount) return
  const rowAt = (node: Node | null, endpoint = true) => {
    const element = node instanceof Element ? node : node?.parentElement
    if (!element || (endpoint && element.closest("button, input, textarea, [role=button], time, [role=dialog]"))) return
    return element.closest<HTMLElement>("[data-compact-source-message-id], [data-chat-message-id]")
  }
  const row = rowAt(selection.anchorNode)
  const end = rowAt(selection.focusNode)
  if (!row || !end || !root.contains(row) || !root.contains(end)) return
  const container = row.closest<HTMLElement>("[data-chat-message-id]") ?? row
  if (row !== end && sourceId(row) !== sourceId(end)) return
  const range = selection.getRangeAt(0)
  if (!container.contains(end)) {
    // A compact group can display the start of this message in the preceding row.
    const texts = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT)
    texts.currentNode = range.startContainer
    for (let node: Node | null = texts.currentNode; node && range.comparePoint(node, 0) <= 0; node = texts.nextNode()) {
      if (node.nodeType !== Node.TEXT_NODE || !range.intersectsNode(node) || !node.textContent?.trim()) continue
      const owner = rowAt(node, false)
      if (!owner || sourceId(owner) !== sourceId(row) || node.parentElement?.closest("[data-turn-file-card]")) return
    }
  }
  const fileCard = container.querySelector("[data-turn-file-card]")
  if (fileCard && range.intersectsNode(fileCard)) return
  const text = selection.toString()
  return text.trim() ? { selection, row, text } : undefined
}

export function BtwSelection({ root, parentId, onAddToSide }: {
  root: RefObject<HTMLDivElement | null>
  parentId: string
  onAddToSide: (reference: BtwReference) => void
}) {
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null)
  useEffect(() => {
    const chat = root.current
    if (!chat) return
    const clear = () => setPosition(null)
    function update() {
      const target = selectedRow(chat!)
      if (!target) { clear(); return }
      const box = target.selection.getRangeAt(0).getBoundingClientRect()
      const bounds = chat!.getBoundingClientRect()
      setPosition({ x: Math.max(4, Math.min(box.left - bounds.left, bounds.width - 150)), y: Math.max(4, box.top - bounds.top - 34) })
    }
    const onKey = (e: KeyboardEvent) => e.key === "Escape" ? clear() : update()
    const clearOnOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Element && event.target.closest("[data-chat-selection-actions]"))) clear()
    }
    chat.addEventListener("pointerup", update)
    chat.addEventListener("keyup", onKey)
    document.addEventListener("pointerdown", clearOnOutside)
    chat.addEventListener("scroll", clear, true)
    return () => {
      document.removeEventListener("pointerdown", clearOnOutside)
      chat.removeEventListener("keyup", onKey)
      chat.removeEventListener("pointerup", update)
      chat.removeEventListener("scroll", clear, true)
    }
  }, [root, parentId])
  function addReference() {
    setPosition(null)
    const target = root.current && selectedRow(root.current)
    if (!target) return
    const rowId = sourceId(target.row)
    if (!rowId) return
    onAddToSide({ parentId, rowId, role: target.row.dataset.messageRole || "assistant", text: target.text })
    target.selection.removeAllRanges()
  }

  if (!position) return null
  return (
    <button type="button" data-chat-selection-actions data-add-side-selection
      style={{ left: position.x, top: position.y }}
      className="absolute z-30 flex h-8 items-center gap-1.5 rounded-lg border bg-popover px-2 text-xs shadow-md hover:bg-muted"
      onMouseDown={event => event.preventDefault()} onClick={addReference}>
      <MessageSquareText className="size-3.5" />在辅助对话中提问
    </button>
  )
}
