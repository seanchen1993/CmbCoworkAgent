import { useEffect, useState } from "react"
import { Check, Ellipsis, Forward, X } from "lucide-react"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import type { BotQuestionGroupShare } from "../../../../shared/bots/im-channel"
import type { UserInputRequest } from "@/types"

const deliveryChanged = "bot-question-group-share"

export function BotQuestionHeader({ request, title, titleId, onIgnore }: {
  request: UserInputRequest
  title: string
  titleId: string
  onIgnore(): void
}) {
  const { requestId, botTaskId } = request
  const eligible = !!botTaskId && !request.kind && !request.originalGroupSenderOnly
  const [target, setTarget] = useState<BotQuestionGroupShare | null>(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState("")
  const dismiss = request.kind === "bot_conversation_action" ? "取消操作" : request.questions.length > 1 ? "跳过全部问题" : "跳过问题"
  useEffect(() => {
    const api = window.api?.bots?.im?.questionGroupShare
    if (!eligible || !botTaskId || !api) return
    let active = true
    let revision = 0
    const refresh = () => {
      const current = ++revision
      void api(botTaskId, requestId, false).then(value => {
        if (!active || revision !== current) return
        setTarget(value)
        if (value?.state === "sent") setError("")
      }).catch(() => {})
    }
    const changed = (event: Event) => {
      if ((event as CustomEvent<string>).detail === requestId) refresh()
    }
    refresh()
    window.addEventListener(deliveryChanged, changed)
    return () => {
      active = false
      window.removeEventListener(deliveryChanged, changed)
    }
  }, [eligible, botTaskId, requestId])

  async function share() {
    if (!botTaskId || !target || sending || target.state === "sent") return
    setSending(true)
    setError("")
    try {
      const result = await window.api.bots.im!.questionGroupShare!(botTaskId, requestId, true)
      setTarget(result)
      if (!result) setError("问题或群连接已变化，请在 App 中查看。")
      window.dispatchEvent(new CustomEvent(deliveryChanged, { detail: requestId }))
    } catch {
      setError("未能确认送达，请稍后重试。")
    } finally {
      setSending(false)
    }
  }

  return <>
    <header>
      <span id={titleId}>{title}</span>
      {target && !target.mentionNames ? <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className="bot-question-dismiss" aria-label="更多问题操作" title="更多操作">
            <Ellipsis size={17} aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" collisionPadding={12} className="bot-question-share-menu">
          <DropdownMenuItem disabled={sending || target.state === "sent"} onSelect={() => void share()}>
            {target.state === "sent" ? <Check /> : <Forward />}
            <span className="bot-question-share-destination">
              <span>{target.state === "sent" ? "已发到群" : "请群成员回答"}</span>
              <small title={target.groupName}>{target.groupName}</small>
            </span>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onIgnore}><X />{dismiss}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu> : <button type="button" className="bot-question-dismiss" aria-label={dismiss}
        title={dismiss} onClick={onIgnore}><X size={16} aria-hidden="true" /></button>}
    </header>
    {error ? <p className="bot-question-share-note" role="alert">{error}</p> :
      target?.state === "unconfirmed" ? <p className="bot-question-share-note" role="alert">
        未确认群提醒是否送达，请在「{target.groupName}」核对，或直接在这里回答。
      </p> : (sending || target?.state === "sent") && <p className="bot-question-share-note" role="status">
        <Forward size={14} aria-hidden="true" />
        <span className="min-w-0 break-words">{sending ? "正在发送…" : target?.mentionNames ?
          `已提交至「${target.groupName}」 · ${target.mentionNames.map(name => "@" + name).join(" ")} · 等待回答` :
          `已发到「${target?.groupName}」，等待回答`}</span>
      </p>}
  </>
}
