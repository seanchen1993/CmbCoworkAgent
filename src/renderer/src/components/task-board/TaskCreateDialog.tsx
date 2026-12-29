import "../bots/bots.css"
import { lazy, useRef, useState, type FormEvent } from "react"
import { Loader2, Pencil } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { botErrorMessage } from "@/lib/bot-error-message"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BoardBotProfile, CreateBotDraftWorkInput } from "../../../../shared/bots/work"
import { botWorkTitle } from "../../../../shared/message-title"
import { AssigneeName, TaskAssigneePicker } from "./TaskAssigneePicker"
import { taskDraftFields } from "./board-actions"

const BotEditor = lazy(() => import("../bots/BotEditor").then(module => ({ default: module.BotEditor })))

export function TaskCreateDialog({ client, projectId, projectBot, bots, botsError, refreshBots, onClose, onCreate }: {
  client: BotClient
  projectId?: string
  projectBot?: BoardBotProfile
  bots?: BoardBotProfile[]
  botsError?: string
  refreshBots(): void
  onClose(): void
  onCreate(input: CreateBotDraftWorkInput): Promise<void>
}) {
  const goalInput = useRef<HTMLTextAreaElement>(null)
  const [title, setTitle] = useState("")
  const [editingTitle, setEditingTitle] = useState(false)
  const [goal, setGoal] = useState("")
  const [botId, setBotId] = useState("")
  const [newBotName, setNewBotName] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [attempt, setAttempt] = useState<{ key: string; input: string }>()
  const available = bots?.filter(bot => !bot.archived && !bot.deleting)
  const selected = available?.find(bot => bot.id === botId)

  // Keep the task draft mounted while the existing Bot editor owns the dialog.
  if (newBotName !== null) return (
    <BotEditor client={client} bot={null} initialName={newBotName} createLabel="创建并选用"
      onClose={() => setNewBotName(null)}
      onSaved={bot => {
        setBotId(bot.id)
        setError("")
        setNewBotName(null)
        refreshBots()
      }} />
  )

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    const fields = taskDraftFields(title, goal, selected?.id ?? "", projectId)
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
      <DialogContent data-bot-settings
        className="max-h-[calc(100dvh-32px)] w-[calc(100vw-32px)] grid-cols-1 gap-3.5 overflow-y-auto rounded-[20px] p-5 sm:rounded-[20px] [&>button:last-child]:rounded-full [&>button:last-child]:p-2 [&>button:last-child:hover]:bg-background-interactive"
        onOpenAutoFocus={event => { event.preventDefault(); goalInput.current?.focus() }}
        onEscapeKeyDown={event => {
          if (!editingTitle) return
          event.preventDefault()
          if (event.target instanceof HTMLInputElement) event.target.value = title
          goalInput.current?.focus()
        }}>
        <DialogTitle className="sr-only">新建任务</DialogTitle>
        <DialogDescription className="sr-only">填写任务要求即可自动生成标题，创建后保存到待办。</DialogDescription>
        <div className="mr-8 flex h-6 items-center text-base font-semibold">
          {editingTitle ? (
            <input autoFocus aria-label="任务标题（选填）" maxLength={160} defaultValue={title}
              className="h-7 min-w-0 flex-1 border-b bg-transparent outline-none placeholder:text-muted-foreground"
              placeholder={goal.trim() ? botWorkTitle(goal) : "留空自动生成标题"}
              onBlur={event => { setTitle(event.target.value.trim()); setEditingTitle(false); setError("") }}
              onKeyDown={event => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return
                event.preventDefault()
                goalInput.current?.focus()
              }} />
          ) : (
            <button type="button" disabled={busy} className="group inline-flex min-w-0 items-center gap-2 rounded-md text-left focus-visible:outline-2"
              title={title || "自定义标题，留空自动生成"} aria-label="自定义任务标题" onClick={() => setEditingTitle(true)}>
              <span className="truncate">{title || "新建任务"}</span>
              <Pencil size={13} className="shrink-0 text-muted-foreground opacity-60 group-hover:opacity-100" aria-hidden="true" />
            </button>
          )}
        </div>
        <form className="grid grid-cols-1 gap-4" onSubmit={event => void submit(event)}>
          <textarea aria-label="任务要求" ref={goalInput} required placeholder="希望 Bot 完成什么？"
            className="w-full resize-none rounded-2xl border border-border bg-[var(--bot-elevated)] px-3.5 py-3 text-sm leading-6 outline-none transition-colors placeholder:text-muted-foreground focus:border-input disabled:opacity-50 dark:border-white/10 dark:bg-black/15 dark:focus:border-white/25"
            rows={4} maxLength={30000} disabled={busy} value={goal}
            onChange={event => { setGoal(event.target.value); setError("") }} />
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          {!projectId && botsError && <p role="alert" className="text-sm text-destructive">
            {botsError} <button type="button" className="underline" onClick={refreshBots}>重试</button>
          </p>}
          <div className="flex min-w-0 items-center gap-3">
            {projectId ? projectBot && (
              <span className="inline-flex min-w-0 items-center gap-2 text-[13px] text-muted-foreground" title="项目负责 Bot">
                <AssigneeName bot={projectBot} />
              </span>
            ) : available ? (
              <TaskAssigneePicker bots={available} selected={selected} disabled={busy}
                onSelect={id => { setBotId(id); setError("") }} onCreate={setNewBotName} />
            ) : !botsError && <span role="status" className="text-xs text-muted-foreground">正在读取 Bot…</span>}
            <Button type="submit" className="ml-auto rounded-full px-5 text-[13px] disabled:bg-foreground/10 disabled:text-foreground/45 disabled:opacity-100"
              disabled={busy || !goal.trim() || (!projectId && !selected)}>
              {busy && <Loader2 className="animate-spin" aria-hidden="true" />}
              创建任务
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
