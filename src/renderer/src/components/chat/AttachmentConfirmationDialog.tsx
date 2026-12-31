import { useEffect } from "react"
import { Button } from "@/components/ui/button"
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle
} from "@/components/ui/dialog"
import { useAttachmentConfirmation } from "@/lib/attachment-confirmation"

export function AttachmentConfirmationDialog() {
  const prompt = useAttachmentConfirmation((state) => state.pending)
  useEffect(() => () => useAttachmentConfirmation.getState().pending?.answer(false), [])
  if (!prompt) return null
  return (
    <Dialog open onOpenChange={(open) => { if (!open) prompt.answer(false) }}>
      <DialogContent data-attachment-confirmation
        className="flex max-h-[85vh] w-[calc(100%-2rem)] max-w-md flex-col gap-4 sm:rounded-2xl">
        <DialogHeader className="pr-5 text-left">
          <DialogTitle>{prompt.title}</DialogTitle>
          <DialogDescription>{prompt.description}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-3 overflow-y-auto rounded-xl bg-muted/50 p-3 text-xs leading-5 [overflow-wrap:anywhere]">
          {prompt.groups.map(([heading, ...lines], index) => (
            <section key={index}>
              <h3 className="font-medium text-foreground">{heading}</h3>
              {lines.map((line, i) => <p key={i} className="text-muted-foreground">{line}</p>)}
            </section>
          ))}
        </div>
        <DialogFooter className="gap-2 sm:space-x-0">
          <Button variant="outline" onClick={() => prompt.answer(false)}>返回修改</Button>
          <Button onClick={() => prompt.answer(true)}>{prompt.action}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
