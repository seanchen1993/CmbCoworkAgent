import * as DialogPrimitive from "@radix-ui/react-dialog"
import { useRef } from "react"
import { X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogDescription, DialogOverlay, DialogPortal, DialogTitle } from "@/components/ui/dialog"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BoardBotProfile, BotBoardWorkItem } from "../../../../shared/bots/work"
import type { BoardMovePrompt, OpenWorkThread } from "./board-actions"
import { TaskDetailContent, type TaskDetailTab } from "./TaskDetailContent"

export function TaskDetailDrawer({
  client,
  work,
  bot,
  projectName,
  initialTab,
  initialPrompt,
  error,
  onClose,
  onChanged,
  onOpenWorkThread
}: {
  client: BotClient
  work?: BotBoardWorkItem
  bot?: BoardBotProfile
  projectName?: string
  initialTab?: TaskDetailTab
  initialPrompt?: BoardMovePrompt
  error?: string
  onClose(): void
  onChanged(): void
  onOpenWorkThread: OpenWorkThread
}) {
  const pendingSave = useRef<Promise<boolean> | null>(null)
  const close = async () => {
    // Closing controls keep focus until we can await the save triggered by blur.
    const field = document.activeElement
    if (field instanceof HTMLTextAreaElement && field.dataset.taskField) field.blur()
    if (!pendingSave.current || (await pendingSave.current)) onClose()
  }
  const closeButton = (
    <DialogPrimitive.Close asChild>
      <Button
        size="icon"
        variant="ghost"
        className="size-7 rounded-lg"
        aria-label="关闭任务详情"
        onMouseDown={event => event.preventDefault()}
      >
        <X className="size-4" />
      </Button>
    </DialogPrimitive.Close>
  )
  return (
    <Dialog open onOpenChange={open => { if (!open) void close() }}>
      <DialogPortal>
        <DialogOverlay onMouseDown={event => event.preventDefault()} />
        <DialogPrimitive.Content
          data-cmb-modal-dialog="true"
          data-bot-settings
          onEscapeKeyDown={event => {
            if (event.target instanceof HTMLTextAreaElement && event.target.dataset.taskField) event.preventDefault()
          }}
          className="fixed inset-y-0 right-0 z-50 flex w-full max-w-lg flex-col border-l border-border bg-background shadow-xl outline-none [--muted:var(--bot-hover)] [-webkit-app-region:no-drag] motion-safe:animate-in motion-safe:slide-in-from-right motion-safe:duration-200"
        >
          <DialogDescription className="sr-only">查看和处理任务</DialogDescription>
          {error && (
            <div className="flex items-center gap-2 border-b border-border px-5 py-3" role="alert">
              <span className="flex-1 text-sm text-destructive">{error}</span>
              <Button size="sm" variant="outline" onClick={onChanged}>重试</Button>
              {!work && closeButton}
            </div>
          )}
          {work ? (
            <TaskDetailContent
              key={`${work.id}:${initialPrompt ?? ""}`}
              client={client}
              work={work}
              bot={bot}
              projectName={projectName}
              initialTab={initialTab}
              initialPrompt={initialPrompt}
              inDialog
              closeButton={closeButton}
              onMetaSave={saving => {
                pendingSave.current = saving
                void saving.finally(() => {
                  pendingSave.current = null
                })
              }}
              onChanged={onChanged}
              onDeleted={onClose}
              onOpenWorkThread={onOpenWorkThread}
            />
          ) : !error ? (
            <>
              <header className="flex items-center justify-between border-b border-border px-5 py-3">
                <DialogTitle>任务详情</DialogTitle>
                {closeButton}
              </header>
              <div className="p-5">
                <p role="status" className="text-sm text-muted-foreground">正在读取任务…</p>
              </div>
            </>
          ) : null}
        </DialogPrimitive.Content>
      </DialogPortal>
    </Dialog>
  )
}
