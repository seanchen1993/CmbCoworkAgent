import "../bots/bots.css"
import { useId, useState, type FormEvent } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import type { BoardBotProfile } from "../../../../shared/bots/work"
import type { CreateBotDraftWorkInput } from "../../../../shared/bots/work"
import { botErrorMessage } from "@/lib/bot-error-message"
import { BotPicker } from "./ProjectBotBindingSection"
import { taskDraftFields } from "./board-actions"

export function TaskCreateDialog({ projectId, bots, onClose, onCreate }: {
  projectId?: string
  bots: BoardBotProfile[]
  onClose(): void
  onCreate(input: CreateBotDraftWorkInput): Promise<void>
}) {
  const id = useId()
  const [title, setTitle] = useState("")
  const [goal, setGoal] = useState("")
  const [botId, setBotId] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [attempt, setAttempt] = useState<{ key: string; input: string }>()
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    const fields = taskDraftFields(title, goal, botId, projectId)
    if (fields.error) {
      setError(fields.error)
      return
    }
    const input = JSON.stringify(fields.input)
    const key = attempt?.input === input ? attempt.key : crypto.randomUUID()
    setAttempt({ key, input })
    setBusy(true)
    setError("")
    try {
      await onCreate({ ...fields.input, requestKey: key })
      onClose()
    } catch (cause) {
      setError(botErrorMessage(cause, "无法创建任务，请重试。"))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
      <DialogContent data-bot-settings className="p-5 sm:rounded-2xl">
        <DialogHeader><DialogTitle>新建任务</DialogTitle></DialogHeader>
        <form className="grid gap-4" onSubmit={event => void submit(event)}>
          <div className="grid gap-2">
            <label className="text-sm font-medium" htmlFor={`${id}-title`}>任务标题</label>
            <Input
              className="rounded-xl bg-[var(--bot-elevated)] shadow-none"
              id={`${id}-title`}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              disabled={busy}
              maxLength={160}
            />
          </div>
          <div className="grid gap-2">
            <label className="text-sm font-medium" htmlFor={`${id}-goal`}>任务要求</label>
            <textarea
              className="min-h-20 w-full resize-y rounded-xl border border-input bg-[var(--bot-elevated)] px-3 py-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              id={`${id}-goal`}
              value={goal}
              onChange={(event) => setGoal(event.target.value)}
              disabled={busy}
              rows={4}
              maxLength={30000}
            />
          </div>
          {!projectId && <div className="grid gap-2">
            <label className="text-sm font-medium" htmlFor={`${id}-bot`}>负责 Bot</label>
            <BotPicker id={`${id}-bot`} bots={bots} value={botId} onChange={setBotId} disabled={busy}
              triggerClassName="rounded-xl bg-[var(--bot-elevated)] shadow-none" />
            {!bots.some(bot => !bot.archived && !bot.deleting) && <p className="text-xs text-muted-foreground">请先创建一个 Bot。</p>}
          </div>}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" className="rounded-lg" onClick={onClose} disabled={busy}>取消</Button>
            <Button type="submit" className="rounded-lg" disabled={busy}>{busy ? "正在创建…" : "创建任务"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
