import { useState, type ReactNode } from "react"
import { SlidersHorizontal } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { getDetailCode } from "@/api/leanstar-requirements"
import { NamespaceTreeSelector } from "./RequirementCascadeSelector"
import { DraftConversationSettings } from "./DesignConversationSettings"
import { emptySelection, type DesignDraftState } from "./use-design-draft"
import type { DesignCreationSelection, TabState } from "./types"
import { DesignOutputSelector, EmptyState } from "./DesignControls"
import { designVectorConstraint } from "../../../../shared/managed-design-session"
import { matchesDesignAttachmentIdentity } from "@/lib/design-composer-attachments"

export function DesignDraftWorkspace({
  state,
  onMode,
  disabled,
  children,
  actions
}: {
  state: TabState
  onMode: (mode: "html" | "vector") => void
  disabled: boolean
  children: ReactNode
  actions: ReactNode
}) {
  return (
    <div className="design-conversation" data-welcome="true" data-testid="design-draft">
      <div className="mx-auto my-auto w-full max-w-[840px]">
        <div className="mb-4 flex justify-center">
          <DesignOutputSelector
            mode={state.outputMode ?? "html"}
            onChange={onMode}
            disabled={disabled}
            vectorConstraint={designVectorConstraint(state)}
          />
        </div>
        <EmptyState mode={state.outputMode} />
        {children}
        {actions}
      </div>
    </div>
  )
}

export function DesignDraftSettings({
  draft,
  update,
  patch,
  disabled,
  upload
}: {
  draft: DesignDraftState
  update: (patch: Partial<DesignDraftState>) => void
  patch: (patch: Partial<TabState>) => void
  disabled: boolean
  upload: () => void
}) {
  const [open, setOpen] = useState(false)
  const selection = draft.state.creationSelection ?? emptySelection()
  const change = (requirement: DesignCreationSelection["requirement"]) => {
    const old = selection.requirement.attachment
    patch({
      creationSelection: { ...selection, requirement },
      ...(old && {
        attachedFiles:
          draft.state.attachedFiles?.filter((file) => !matchesDesignAttachmentIdentity(file, old)) ?? []
      })
    })
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className="design-chrome-control" disabled={disabled}>
          <SlidersHorizontal size={14} />
          设计设置
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="max-h-[75vh] w-[min(440px,90vw)] overflow-auto text-sm"
      >
        <div className="my-4 space-y-2 border-y py-3">
          <label className="grid gap-1">
            <strong>页面模式</strong>
            <select
              className="h-9 rounded-md border bg-background px-2"
              value={draft.state.multiPageMode ?? "auto"}
              onChange={(event) =>
                patch({
                  multiPageMode: event.target.value as "single" | "auto" | "multi"
                })
              }
              disabled={disabled}
            >
              <option value="single">单页</option>
              <option value="auto">自动判断</option>
              <option value="multi">多页设计组</option>
            </select>
          </label>
          <div className="flex items-center justify-between">
            <strong>参考需求</strong>
            <button type="button" className="text-primary" onClick={upload}>
              上传需求文件
            </button>
            <button
              type="button"
              onClick={() => {
                update({ selection: null })
                change(emptySelection().requirement)
              }}
            >
              清除
            </button>
          </div>
          <NamespaceTreeSelector
            value={draft.selection}
            onChange={(next) => {
              update({ selection: next })
              change(
                next
                  ? {
                      mode: "select",
                      namespaceId: next.namespaceId,
                      pathName: next.pathName,
                      requirement: { code: next.requirement.code, title: next.requirement.title },
                      implementationDetails: next.implementationDetails.map((detail) => ({
                        title: detail.title,
                        code: getDetailCode(detail)
                      })),
                      path: null
                    }
                  : emptySelection().requirement
              )
            }}
          />
          <p className="text-xs text-muted-foreground">
            {selection.requirement.attachment?.filename ?? selection.requirement.requirement?.title}
          </p>
        </div>
        <DraftConversationSettings
          settings={draft.settings}
          onChange={(settings) => update({ settings })}
        />
      </PopoverContent>
    </Popover>
  )
}
