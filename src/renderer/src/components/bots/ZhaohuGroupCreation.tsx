import { useEffect, useId, useRef, useState } from "react"
import { Check, CircleAlert, ChevronDown, Link2, Loader2, Plus } from "lucide-react"
import { DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { botErrorMessage } from "@/lib/bot-error-message"
import {
  groupCreationMessages,
  MAX_GROUP_OPENING,
  type CreateZhaohuGroupInput,
  type CreateZhaohuGroupResult
} from "../../../../shared/bots/im-create-group"
import type { ZhaohuGroupDraft } from "./use-zhaohu-group-draft"
import type { BotImClient } from "../../../../shared/bots/im-channel"
import type { BotProjectConfigClient } from "../../../../shared/bots/work"

export function ZhaohuGroupMethod({
  create,
  disabled,
  onChange
}: {
  create: boolean
  disabled: boolean
  onChange(create: boolean): void
}) {
  const id = useId()
  return (
    <fieldset className="bot-im-group-method" disabled={disabled}>
      <legend className="sr-only">群聊接入方式</legend>
      {(
        [
          { value: "existing", label: "接入已有群", Icon: Link2, note: "在群里发送绑定指令" },
          { value: "new", label: "创建新群", Icon: Plus, note: "建群后自动接入 Bot" }
        ] as const
      ).map(({ value, label, Icon, note }) => (
        <label key={value}>
          <input
            type="radio"
            name={id}
            value={value}
            checked={create === (value === "new")}
            aria-labelledby={id + value}
            aria-describedby={id + value + "-note"}
            onChange={() => onChange(value === "new")}
          />
          <span className="bot-im-method-title">
            <Icon size={16} aria-hidden="true" />
            <strong id={id + value}>{label}</strong>
            <Check size={15} aria-hidden="true" />
          </span>
          <span id={id + value + "-note"}>{note}</span>
        </label>
      ))}
    </fieldset>
  )
}

export function ZhaohuGroupName({ draft }: { draft: ZhaohuGroupDraft }) {
  return (
    <label className="bot-im-new-name">
      <span>群聊名称</span>
      <input
        value={draft.name}
        aria-invalid={!draft.name.trim() || draft.name.trim().length > 100}
        placeholder="输入群聊名称"
        maxLength={100}
        onChange={(event) => draft.setName(event.target.value)}
      />
      {draft.name.trim().length > 100 && <small role="alert">群名不能超过 100 个字。</small>}
    </label>
  )
}

function ZhaohuGroupOpening({
  draft,
  compact = false
}: {
  draft: ZhaohuGroupDraft
  compact?: boolean
}) {
  const [expanded, setExpanded] = useState(!compact)
  const field = useRef<HTMLTextAreaElement>(null)
  const show = expanded || draft.invalidOpening
  return (
    <div className="bot-im-opening">
      <div className="bot-im-opening-label">
        <label>
          <input
            type="checkbox"
            checked={draft.welcome}
            onChange={(event) => draft.setWelcome(event.target.checked)}
          />
          发送群开场白
        </label>
        {draft.welcome && show && draft.edited !== undefined && (
          <button
            type="button"
            className="bot-im-connect-link"
            onClick={() => draft.setEdited(undefined)}
          >
            恢复默认
          </button>
        )}
        {draft.welcome && (
          <button
            type="button"
            className="bot-im-connect-link"
            aria-expanded={show}
            disabled={draft.invalidOpening}
            onClick={() => {
              setExpanded(!show)
              if (!show) requestAnimationFrame(() => field.current?.focus())
            }}
          >
            {show ? "收起" : "预览和编辑"} <ChevronDown size={14} aria-hidden="true" />
          </button>
        )}
      </div>
      {draft.welcome && show && (
        <>
          <textarea
            ref={field}
            aria-label="群开场白"
            aria-invalid={draft.invalidOpening}
            value={draft.opening}
            rows={5}
            maxLength={MAX_GROUP_OPENING}
            onChange={(event) => draft.setEdited(event.target.value)}
          />
          {draft.invalidOpening && (
            <p role="alert" className="bot-im-connect-error">
              请输入 1 至 {MAX_GROUP_OPENING} 个字，或取消发送开场白。
            </p>
          )}
        </>
      )}
    </div>
  )
}

export type GroupCreationOutcome = {
  result: CreateZhaohuGroupResult
  groupName: string
  useMain: boolean
}

export function ZhaohuGroupFooter({
  api,
  projectConfig,
  draft,
  input,
  expectedAccountScope,
  busy,
  disabled,
  compact,
  onCancel,
  onBusy,
  onResult
}: {
  api?: BotImClient
  projectConfig?: BotProjectConfigClient
  draft: ZhaohuGroupDraft
  input: Omit<CreateZhaohuGroupInput, "groupName" | "operationId" | "openingMessage">
  expectedAccountScope?: string
  busy: boolean
  disabled: boolean
  compact?: boolean
  onCancel(): void
  onBusy(busy: boolean): void
  onResult(outcome: GroupCreationOutcome): void
}) {
  const lock = useRef(false)
  useEffect(() => () => { lock.current = false }, [])
  const [issue, setIssue] = useState<string>()
  const blocked =
    disabled || busy || draft.invalid || !input.botId || !api?.createGroup
  async function submit() {
    if (blocked || lock.current || !api?.createGroup) return
    lock.current = true
    setIssue(undefined)
    onBusy(true)
    const operationId = crypto.randomUUID()
    const groupName = draft.name.trim()
    let result: CreateZhaohuGroupResult
    try {
      const status = await api.status().catch(() => undefined)
      if (!status?.connected || !status.scope || !status.available) {
        setIssue(status?.connected ? "当前连接未开启 Bot 接入，请联系管理员。" : "请先连接招乎，再点击「创建并接入」。")
        return
      }
      // A draft opened offline has no authenticated socket scope yet.
      if ((expectedAccountScope !== undefined && expectedAccountScope !== status.accountScope) ||
          (input.expectedScope && input.expectedScope !== status.scope)) {
        setIssue("招乎账号或环境已变化，请重新打开建群窗口。")
        return
      }
      // The board may have no main thread yet. Opening or cancelling the dialog
      // must not create one. The main process rechecks the pinned target before provisioning.
      const { selection } = input
      let expectedProjectThreadId = input.expectedProjectThreadId
      if (selection.mode === "space_connect" && !expectedProjectThreadId) {
        const project = await projectConfig?.ensureMainThread(selection.projectId)
        if (!project?.mainThreadId || project.projectId !== selection.projectId ||
            project.spaceId !== selection.spaceId || project.defaultBotId !== input.botId) {
          setIssue("项目或负责 Bot 已变化，请重新打开招乎接入。")
          return
        }
        expectedProjectThreadId = project.mainThreadId
      }
      if (!lock.current) return
      result = await api.createGroup({
        ...input,
        ...(expectedProjectThreadId ? { expectedProjectThreadId } : {}),
        expectedScope: status.scope,
        operationId,
        groupName,
        ...(draft.welcome ? { openingMessage: draft.opening.trim() } : {})
      })
    } catch (cause) {
      result = {
        status: "failed",
        operationId,
        botId: input.botId,
        message: botErrorMessage(cause, "未能完成建群，请先在招乎确认群聊是否已创建。")
      }
    } finally {
      lock.current = false
      onBusy(false)
    }
    // No binding was reserved. Keep the draft and selection intact for reconnect or retry.
    if (result.status === "failed" && result.unavailableReason) {
      setIssue(groupCreationMessages[result.unavailableReason])
      return
    }
    onResult({ result, groupName, useMain: input.selection.mode === "connect_current" })
  }

  return (
    <footer className="bot-im-create-footer">
      {issue && <p role="alert" className="bot-im-create-issue"><CircleAlert size={15} aria-hidden="true" />{issue}</p>}
      <fieldset className="bot-im-connect-field" disabled={busy}>
        <ZhaohuGroupOpening draft={draft} compact={compact} />
      </fieldset>
      <div className="bot-im-create-actions">
        <button type="button" className="bot-im-connect-button" onClick={onCancel} disabled={busy}>
          取消
        </button>
        <button
          type="button"
          className="bot-im-connect-button bot-im-connect-primary"
          onClick={() => void submit()}
          disabled={blocked}
        >
          {busy ? (
            <>
              <Loader2 size={15} className="animate-spin" aria-hidden="true" />
              正在创建…
            </>
          ) : (
            input.selection.mode === "space_connect" && input.selection.replaceBindingId ? "创建并换绑" : "创建并接入"
          )}
        </button>
      </div>
    </footer>
  )
}

export function ZhaohuGroupResult({
  outcome,
  onBack,
  backLabel = "返回接入设置",
  onOpen,
  busy,
  error
}: {
  outcome: GroupCreationOutcome
  onBack(): void
  backLabel?: string
  onOpen?(): void
  busy?: boolean
  error?: string | null
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    heading.current?.focus()
  }, [])
  const { result, groupName } = outcome
  const connected = result.status === "connected"
  const Icon = connected ? Check : CircleAlert
  const title = connected
    ? "群聊已创建，Bot 已接入"
    : result.status === "pending"
      ? "群聊已创建，Bot 待接入"
      : "未能完成建群"
  return (
    <>
      <header
        className="bot-im-connect-header bot-im-receipt-heading"
        data-state={connected ? "active" : result.status}
      >
        <span className="bot-im-receipt-icon" aria-hidden="true">
          <Icon size={18} />
        </span>
        <DialogTitle tabIndex={-1} ref={heading}>
          {title}
        </DialogTitle>
        <DialogDescription className="sr-only">招乎群创建结果</DialogDescription>
      </header>
      <div className="bot-im-connect-body bot-im-receipt-body">
        {groupName && <strong className="[overflow-wrap:anywhere]">{groupName}</strong>}
        <p role="status">
          {result.message ??
            (connected ? "在群里 @CMBDevClaw Bot 就可以开始交流。" : "请在招乎确认是否已建群。")}
        </p>
        {error && (
          <p role="alert" className="bot-im-connect-error">
            {error}
          </p>
        )}
        <footer className="bot-im-receipt-actions">
          <button type="button" className="bot-im-connect-link" disabled={busy} onClick={onBack}>
            {backLabel}
          </button>
          {connected && onOpen && (
            <button
              type="button"
              disabled={busy}
              className="bot-im-connect-button bot-im-connect-primary bot-im-receipt-next"
              onClick={onOpen}
            >
              打开群聊
            </button>
          )}
        </footer>
      </div>
    </>
  )
}
