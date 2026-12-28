import { useEffect, useRef, type ReactNode } from "react"
import { ArrowUpRight, Check, CircleAlert, MessageCircle, RefreshCw } from "lucide-react"
import type { BotImBinding, BotImConversation } from "../../../../shared/bots/im-channel"
import { DialogDescription, DialogTitle } from "@/components/ui/dialog"

export function BotImBindingReceipt({
  binding, botName, group, instruction, switchNotice, sharingNote, offline, error, busy, refreshing,
  onRefresh, onBack, onOpen, onSettings
}: {
  binding: BotImBinding
  botName: string
  group?: BotImConversation
  instruction: ReactNode
  switchNotice: string | null
  sharingNote?: string
  offline: boolean
  error: string | null
  busy: boolean
  refreshing: boolean
  onRefresh(): void
  onBack(): void
  onOpen?: () => void
  onSettings?: () => void
}) {
  const state = binding.localError ? "error" : binding.state
  const personal = binding.kind === "dm"
  const channel = personal ? "私聊" : "群聊"
  const title = {
    pending: personal ? "在招乎私聊发送接入指令" : "在招乎群发送接入指令",
    active: channel + "已接入",
    revoked: channel + "接入已撤销",
    expired: "接入指令已过期",
    error: channel + "接入未完成"
  }[state]
  const Icon = state === "active" ? Check : state === "pending" ? MessageCircle : CircleAlert
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus() }, [state])

  const groupName = binding.peerLabel || group?.title
  // Older copy receipts include the task count but predate the explicit history flag.
  const history = binding.copiedPrivateHistory ?? (binding.copiedWorkCount !== undefined)
  const imported = [
    history && "私聊记录",
    binding.copiedWorkCount && `${binding.copiedWorkCount} 项任务`,
    binding.copiedWorkspaceFileCount && `${binding.copiedWorkspaceFileCount} 个工作空间文件`
  ].filter(Boolean).join("、")
  const ready = state === "active" || state === "pending"
  const hadConversation = !!(group || binding.conversationKey)
  const canOpen = !!onOpen && (state === "active" || (!personal && state === "revoked" && hadConversation))
  const openLabel = personal ? "打开主对话" : binding.contextMode === "connect_current" ? "打开 Bot 对话" : "打开群对话"
  const hasBack = !group || state !== "pending"

  return <>
    <header className="bot-im-connect-header bot-im-receipt-heading" data-state={state}>
      <span className="bot-im-receipt-icon" aria-hidden="true"><Icon size={18} /></span>
      <DialogTitle ref={heading} tabIndex={-1}>{title}</DialogTitle>
      <DialogDescription className="sr-only">{botName}的招乎{channel}连接状态</DialogDescription>
    </header>
    <div className="bot-im-connect-body bot-im-receipt-body">
      {state === "pending" && switchNotice && <p className="bot-im-connect-hint">{switchNotice}</p>}
      {state === "pending" && (
        <div>{instruction || (personal
          ? <p>请用本人账号将此前生成的接入指令私发给 @CMBDevClaw Bot。</p>
          : <p>用本人账号在{group?.title ? `「${group.title}」` : "目标群"}发送此前生成的接入指令。</p>)}</div>
      )}
      <dl className="bot-im-receipt-summary">
        {!personal && groupName && <div><dt>招乎群聊</dt><dd>{groupName}</dd></div>}
        <div><dt>{personal ? "服务 Bot" : "群内 Bot"}</dt><dd>{botName}</dd></div>
        {ready && personal && <div><dt>对话方式</dt><dd>{binding.dmGroup ? "群专属会话。" : "与 App 主对话共用聊天记录和任务。"}{sharingNote}</dd></div>}
        {ready && !personal && imported && <div><dt>{state === "active" ? "已带入" : "将带入"}</dt><dd>{imported}</dd></div>}
        {ready && !personal && binding.contextMode === "connect_current" && <div><dt>对话方式</dt><dd>{state === "pending" ? "将接到当前 Bot 对话" : "已接到当前 Bot 对话"}</dd></div>}
        {ready && !personal && binding.contextMode === "reuse_bot_thread" && <div><dt>对话方式</dt><dd>与 App 主对话共享</dd></div>}
      </dl>
      {ready && !personal && binding.copiedWorkspaceFileCount === 0 && !binding.copiedWorkCount && (
        <p className="bot-im-connect-hint">私聊工作空间里没有可带入的文件。</p>
      )}
      {state === "pending" && offline && <p className="bot-im-connect-hint">连接招乎后即可查看接入结果。
        {onSettings && <button className="bot-im-connect-link" onClick={onSettings}>去连接招乎</button>}
      </p>}
      {state === "error" && <p role="alert" className="bot-im-connect-error">{binding.localError} 可撤销此接入后重新绑定。</p>}
      {state === "expired" && <p className="bot-im-connect-hint">请返回{group ? "本群连接" : "接入设置"}，重新生成指令。</p>}
      {state === "revoked" && <p className="bot-im-connect-hint">{hadConversation ? "已停止接收新消息，已有记录仍可查看。" : "这条指令已失效，可以重新接入。"}</p>}
      {error && <p role="alert" className="bot-im-connect-error">{error}</p>}
      <footer className="bot-im-receipt-actions">
        {hasBack && <button type="button" className={canOpen || state === "pending" ? "bot-im-connect-link" : "bot-im-connect-button bot-im-connect-primary"}
          disabled={busy} onClick={onBack}>{group ? "返回本群连接" : "返回接入设置"}</button>}
        {state === "pending" && <button type="button" className="bot-im-connect-link bot-im-receipt-next"
          disabled={busy || refreshing} onClick={onRefresh}><RefreshCw size={14} aria-hidden="true" />刷新状态</button>}
        {canOpen && <button type="button" className="bot-im-connect-button bot-im-connect-primary bot-im-receipt-next"
          disabled={busy} onClick={onOpen}>{openLabel} <ArrowUpRight size={15} aria-hidden="true" /></button>}
      </footer>
    </div>
  </>
}
