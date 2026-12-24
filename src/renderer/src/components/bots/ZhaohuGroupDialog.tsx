import { useEffect, useMemo, useRef, useState } from "react"
import { ChevronDown } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { botErrorMessage } from "@/lib/bot-error-message"
import { prepareCandidates, type ZhaohuGroupRequest } from "@/lib/create-zhaohu-group"
import type { BotClient, BotDefinition } from "../../../../shared/bots/contracts"
import {
  MAX_GROUP_INVITEES,
  type CreateZhaohuGroupOptions
} from "../../../../shared/bots/im-create-group"
import { usesBotMainThread } from "../../../../shared/bots/im-channel"
import { TaskAssigneePicker } from "../task-board/TaskAssigneePicker"
import { BotGroupChatStart } from "./BotGroupChatStart"
import { groupStartDraft, useGroupStartSelection } from "./use-group-start-selection"
import { ZhaohuGroupMembers } from "./ZhaohuGroupMembers"
import {
  ZhaohuGroupName,
  ZhaohuGroupFooter,
  ZhaohuGroupResult,
  type GroupCreationOutcome
} from "./ZhaohuGroupCreation"
import { useZhaohuGroupDraft } from "./use-zhaohu-group-draft"
import "./bot-im-channel-dialog.css"

type Ready = { bots: BotDefinition[]; scope: string }

export default function ZhaohuGroupDialog({
  client,
  request,
  onOpen
}: {
  client: BotClient
  request: ZhaohuGroupRequest
  onOpen(botId: string, conversationId?: string): void
}) {
  const titleRef = useRef<HTMLHeadingElement>(null)
  const [ready, setReady] = useState<Ready>()
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<GroupCreationOutcome>()
  const close = () => {
    if (!busy) request.finish(outcome?.result ?? { status: "cancelled" })
  }

  useEffect(() => {
    let live = true
    async function load() {
      const api = client.im
      if (!api?.createGroup) throw new Error("当前版本暂不支持创建招乎群。")
      const status = await api.status()
      if (!status.available || !status.scope) throw new Error("请先登录并连接招乎。")
      if (!status.groupCreation)
        throw new Error("当前网关暂不支持建群，可在招乎建群后使用绑定指令接入。")
      const bots = (await client.snapshot()).bots.filter((bot) => !bot.archived && !bot.deleting)
      if (!bots.length) throw new Error("暂无可用的 Bot，请先新建或恢复一个 Bot。")
      if (live) setReady({ bots, scope: status.scope })
    }
    void load().catch((error) => {
      if (live)
        setOutcome({
          result: { status: "failed", message: botErrorMessage(error, "未能加载建群信息。") },
          groupName: "",
          useMain: false
        })
    })
    return () => {
      live = false
    }
  }, [client])

  const result = outcome?.result
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent
        data-bot-settings
        className="bot-im-connect z-[70] [--bot-hover:var(--muted)]"
        overlayClassName="z-[70]"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          titleRef.current?.focus()
        }}
        data-group-receipt={outcome ? "" : undefined}
      >
        {outcome ? (
          <ZhaohuGroupResult
            outcome={outcome}
            onBack={close}
            backLabel="关闭"
            onOpen={
              result?.botId && (outcome.useMain || result.conversationId)
                ? () => {
                    close()
                    onOpen(result.botId!, outcome.useMain ? undefined : result.conversationId)
                  }
                : undefined
            }
          />
        ) : (
          <>
            <header className="bot-im-connect-header">
              <DialogTitle tabIndex={-1} ref={titleRef}>
                创建招乎协作群
              </DialogTitle>
              <DialogDescription className="sr-only">
                确认群成员、服务 Bot 和共享内容后，在招乎创建一个新群。
              </DialogDescription>
            </header>
            {ready ? (
              <ZhaohuGroupForm
                client={client}
                options={request.options}
                ready={ready}
                busy={busy}
                onBusy={setBusy}
                onCancel={close}
                onResult={setOutcome}
              />
            ) : (
              <p className="bot-im-connect-body" role="status">
                正在读取建群信息…
              </p>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

export function ZhaohuGroupForm({
  client,
  options,
  ready,
  busy,
  onBusy,
  onCancel,
  onResult
}: {
  client: BotClient
  options: CreateZhaohuGroupOptions
  ready: Ready
  busy: boolean
  onBusy(busy: boolean): void
  onCancel(): void
  onResult(outcome: GroupCreationOutcome): void
}) {
  const { bots, scope } = ready
  const directory = useMemo(() => prepareCandidates(options.candidates), [options.candidates])
  const [selected, setSelected] = useState(
    () => new Set(directory.candidates.filter((item) => item.selected).map((item) => item.openId))
  )
  const [botId, setBotId] = useState(
    options.suggestedBotId ?? (bots.length === 1 ? bots[0].id : undefined)
  )
  const bot = bots.find((item) => item.id === botId)
  const [draft, setDraft] = useState(() => {
    const initial = groupStartDraft()
    if (bot && options.defaultContextMode && !usesBotMainThread(bot.threadContext?.mode))
      initial.start = options.defaultContextMode
    return initial
  })
  const [share, setShare] = useState(!!options.businessContext)
  const { picker, selection, awaitingRecent, needsImport } = useGroupStartSelection({
    bot: bot ?? bots[0],
    works: client.works,
    groupStart: draft,
    createKey: scope,
    enabled: !!bot
  })
  const background = share ? options.businessContext : undefined
  const creation = useZhaohuGroupDraft(bot?.name ?? "群助手", options, background?.title)

  return (
    <>
      <div className="bot-im-connect-body !pb-4">
        <fieldset
          className="flex min-w-0 flex-col gap-4 pt-1 [&_.bot-im-connect-group-chat]:!mt-0"
          disabled={busy}
        >
          <ZhaohuGroupName draft={creation} />
          <ZhaohuGroupMembers selected={selected} onSelect={setSelected} directory={directory} />
          <div className="flex items-center justify-between gap-3">
            <strong className="text-sm font-semibold">服务 Bot</strong>
            <TaskAssigneePicker
              bots={bots}
              selected={bot}
              disabled={busy}
              onSelect={(id) => {
                if (botId !== id) {
                  setBotId(id)
                  setDraft(groupStartDraft())
                }
              }}
            />
          </div>
          {bot && (
            <BotGroupChatStart key={bot.id} {...picker} disabled={busy} onChange={setDraft} />
          )}
          {needsImport && (
            <p role="alert" className="text-xs text-destructive">
              请至少选一项要带入的内容。
            </p>
          )}
          {options.businessContext && (
            <div className="space-y-1">
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  className="size-3.5 accent-foreground"
                  checked={share}
                  onChange={(event) => setShare(event.target.checked)}
                />
                <strong className="text-sm font-semibold">带入业务背景</strong>
                <span className="text-xs text-[var(--im-muted)]">Bot 在群里回答时可参考</span>
              </label>
              <details className="group ml-5 break-words text-xs text-[var(--im-muted)]">
                <summary className="flex cursor-pointer items-center gap-1 py-1 [overflow-wrap:anywhere]">
                  {options.businessContext.title}
                  <ChevronDown
                    size={13}
                    className="shrink-0 group-open:rotate-180"
                    aria-hidden="true"
                  />
                </summary>
                <div className="max-h-32 overflow-y-auto whitespace-pre-wrap break-all">
                  {options.businessContext.description}
                  {options.businessContext.links?.map((link, index) => (
                    <p key={index}>{link}</p>
                  ))}
                </div>
              </details>
            </div>
          )}
        </fieldset>
      </div>
      <ZhaohuGroupFooter
        onCancel={onCancel}
        api={client.im}
        draft={creation}
        busy={busy}
        onBusy={onBusy}
        onResult={onResult}
        disabled={awaitingRecent || needsImport || selected.size > MAX_GROUP_INVITEES}
        input={{
          expectedScope: scope,
          botId: bot?.id ?? "",
          selection,
          members: directory.candidates
            .filter((item) => selected.has(item.openId))
            .map(({ openId, name }) => ({ openId, name })),
          ...(background ? { businessContext: background } : {})
        }}
      />
    </>
  )
}
