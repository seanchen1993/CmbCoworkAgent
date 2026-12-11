import * as DialogPrimitive from "@radix-ui/react-dialog"
import { X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogDescription, DialogOverlay, DialogPortal, DialogTitle } from "@/components/ui/dialog"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotBoardWorkItem } from "../../../../shared/bots/work"
import type { OpenWorkThread } from "./board-actions"
import { TaskDetailContent, type TaskDetailTab } from "./TaskDetailContent"

export function TaskDetailDrawer({
  client,
  work,
  projectName,
  initialTab,
  error,
  onClose,
  onChanged,
  onOpenWorkThread,
  onOpenBoardWork
}: {
  client: BotClient
  work?: BotBoardWorkItem
  projectName?: string
  initialTab?: TaskDetailTab
  error?: string
  onClose(): void
  onChanged(): void
  onOpenBoardWork?(workId: string): void
  onOpenWorkThread: OpenWorkThread
}) {
  const closeButton = (
    <DialogPrimitive.Close asChild>
      <Button size="icon" variant="ghost" className="size-7 rounded-lg" aria-label="关闭任务详情">
        <X className="size-4" />
      </Button>
    </DialogPrimitive.Close>
  )
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogPortal>
        <DialogOverlay />
        <DialogPrimitive.Content
          data-cmb-modal-dialog="true"
          className="fixed inset-y-0 right-0 z-50 flex w-full max-w-lg flex-col border-l border-border bg-background shadow-xl outline-none [-webkit-app-region:no-drag] motion-safe:animate-in motion-safe:slide-in-from-right motion-safe:duration-200"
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
              key={work.id}
              client={client}
              work={work}
              projectName={projectName}
              initialTab={initialTab}
              inDialog
              closeButton={closeButton}
              onChanged={onChanged}
              onDeleted={onClose}
              onOpenBoardWork={onOpenBoardWork}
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
