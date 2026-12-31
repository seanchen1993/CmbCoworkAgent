import { useId } from "react"
import type { CodegenCanvasScope, CodegenScope } from "../../../../../shared/design-codegen"

export function DesignScopePicker({
  title,
  scope,
  kind,
  artboards,
  disabled,
  onKindChange,
  onArtboardsChange,
  onRefresh
}: {
  title: string
  scope?: CodegenCanvasScope
  kind: CodegenScope["kind"]
  artboards: string[]
  disabled?: boolean
  onKindChange: (kind: CodegenScope["kind"]) => void
  onArtboardsChange: (nodeIds: string[]) => void
  onRefresh: () => void
}) {
  const name = useId()
  return (
    <fieldset className="space-y-2" disabled={disabled}>
      <legend className="font-medium">{title}</legend>
      <div className="flex flex-wrap gap-4 text-sm">
        <label>
          <input
            type="radio"
            name={name}
            checked={kind === "selected-layers"}
            onChange={() => onKindChange("selected-layers")}
          />{" "}
          所选图层（{scope?.selection.length ?? 0}）
        </label>
        <label>
          <input
            type="radio"
            name={name}
            checked={kind === "selected-artboards"}
            onChange={() => onKindChange("selected-artboards")}
          />{" "}
          选择画板
        </label>
        <button type="button" className="underline" onClick={onRefresh}>
          刷新选区
        </button>
      </div>
      {kind === "selected-artboards" && scope && (
        <div className="grid max-h-36 gap-1 overflow-auto rounded border p-2 text-sm">
          {scope.artboards.length ? (
            scope.artboards.map((board) => (
              <label key={board.id}>
                <input
                  type="checkbox"
                  checked={artboards.includes(board.id)}
                  onChange={(event) =>
                    onArtboardsChange(
                      event.target.checked
                        ? [...artboards, board.id]
                        : artboards.filter((id) => id !== board.id)
                    )
                  }
                />{" "}
                {board.name}
              </label>
            ))
          ) : (
            <p>当前页面没有可选画板。</p>
          )}
        </div>
      )}
    </fieldset>
  )
}
