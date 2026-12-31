import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { BotWorkConversationResolution } from "../../../../shared/bots/conversation"

export function BotUnlinkDialog({
  link, hasOpenPages, confirming, onCancel, onConfirm, onReturn
}: {
  link: BotWorkConversationResolution
  hasOpenPages: boolean
  confirming: boolean
  onCancel(): void
  onConfirm(): void
  onReturn(tab: "computer" | "details"): void
}) {
  const { work } = link
  return (
    <Dialog open onOpenChange={open => { if (!open && !confirming) onCancel() }}>
      <DialogContent data-bot-settings className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>解除任务关联</DialogTitle>
          <DialogDescription className="break-words">
            「{work.title}」的原会话、消息和目录将保留，未发送草稿会停放。
            {hasOpenPages && " 此任务的电脑仍有打开的网页。解除关联后，页面和未提交内容不会转到普通会话。"}
          </DialogDescription>
        </DialogHeader>
        {hasOpenPages && (
          <Button variant="outline" disabled={confirming} onClick={() => { onCancel(); onReturn("computer") }}>回到原电脑</Button>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={confirming} onClick={onCancel}>取消</Button>
          <Button disabled={confirming} onClick={event => { if (event.isTrusted) onConfirm() }}>
            {confirming ? "解除中…" : "确认解除"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
