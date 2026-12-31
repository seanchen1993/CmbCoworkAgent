import { useEffect, useRef } from "react"
import { X } from "lucide-react"
import { OutlinedDrawStroke } from "./DesignDraw"
import type { DesignAnnotationHistoryEntry } from "./types"

export function DesignAnnotationHistory({
  entries,
  onClose
}: {
  entries: DesignAnnotationHistoryEntry[]
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])
  return (
    <dialog
      ref={dialog}
      aria-label="注释历史"
      onCancel={onClose}
      className="m-auto max-h-[80vh] w-[480px] max-w-[90vw] rounded-xl border border-border bg-popover p-0 text-popover-foreground shadow-xl backdrop:bg-black/40"
    >
      <div className="flex items-center justify-between border-b border-border px-5 py-4">
        <div>
          <h2 className="text-sm font-semibold">注释历史</h2>
          <p className="mt-1 text-xs text-muted-foreground">更新前的注释与绘制标记，按修改批次保留</p>
        </div>
        <button
          type="button"
          aria-label="关闭注释历史"
          onClick={onClose}
          className="rounded p-1 text-muted-foreground transition-colors hover:bg-background-interactive hover:text-foreground"
        >
          <X size={16} />
        </button>
      </div>
      <div className="max-h-[60vh] overflow-y-auto p-5">
        {entries.length === 0 && (
          <p className="py-8 text-center text-sm text-muted-foreground">
            暂无历史注释，设计更新成功后会自动归档。
          </p>
        )}
        {[...entries].reverse().map((entry) => {
          const points = entry.drawStrokes.flatMap((stroke) => stroke.points)
          const minX = Math.min(...points.map((p) => p.x)) - 12
          const minY = Math.min(...points.map((p) => p.y)) - 12
          const width = Math.max(...points.map((p) => p.x)) - minX + 12
          const height = Math.max(...points.map((p) => p.y)) - minY + 12
          return (
            <article
              key={entry.id}
              className="mb-4 rounded-lg border border-border bg-background-secondary/40 p-4 last:mb-0"
            >
              <div className="flex justify-between gap-3 text-xs text-muted-foreground">
                <time>{new Date(entry.createdAt).toLocaleString("zh-CN", { hour12: false })}</time>
                <span>
                  版本 {entry.revision}
                  {entry.variationId ? ` · 方案 ${entry.variationId.toUpperCase()}` : ""}
                </span>
              </div>
              <p className="my-3 whitespace-pre-wrap break-words text-sm font-medium">
                {entry.instruction}
              </p>
              {entry.comments.map((comment) => (
                <div key={comment.id} className="mb-3 border-l-2 border-status-warning pl-3 text-sm">
                  <p className="mb-1 text-xs text-muted-foreground">注释 · {comment.elementDesc}</p>
                  <p className="whitespace-pre-wrap break-words">{comment.text}</p>
                </div>
              ))}
              {!!entry.drawStrokes.length && (
                <details className="mb-3 text-xs text-muted-foreground">
                  <summary className="cursor-pointer">
                    {entry.drawStrokes.length} 个绘制标记
                  </summary>
                  {!!points.length && (
                    <svg
                      role="img"
                      aria-label="历史绘制标记"
                      viewBox={`${minX} ${minY} ${width} ${height}`}
                      className="mt-2 max-h-40 w-full rounded bg-background-secondary"
                    >
                      {entry.drawStrokes.map((stroke) => (
                        <OutlinedDrawStroke
                          key={stroke.id}
                          geometry={{ points: stroke.points.map((p) => `${p.x},${p.y}`).join(" ") }}
                          color={stroke.color}
                          width={stroke.width}
                        />
                      ))}
                    </svg>
                  )}
                </details>
              )}
              {entry.drawNotes.map((note) => (
                <div key={note.id} className="mb-3 border-l-2 border-status-critical pl-3 text-sm">
                  <p className="mb-1 text-xs text-muted-foreground">
                    绘制说明{note.elements.length ? ` · ${note.elements.join("、")}` : ""}
                  </p>
                  <p className="whitespace-pre-wrap break-words">{note.text}</p>
                </div>
              ))}
            </article>
          )
        })}
      </div>
    </dialog>
  )
}
