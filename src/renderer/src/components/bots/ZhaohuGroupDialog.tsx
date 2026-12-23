import { useEffect, useMemo, useRef, useState } from "react"
import { CheckCircle2, ChevronDown, CircleAlert, Loader2 } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { botErrorMessage } from "@/lib/bot-error-message"
import { prepareCandidates, type ZhaohuGroupRequest } from "@/lib/create-zhaohu-group"
import type { BotClient, BotDefinition } from "../../../../shared/bots/contracts"
import {
  defaultZhaohuOpening,
  MAX_GROUP_INVITEES,
  MAX_GROUP_OPENING,
  type CreateZhaohuGroupOptions,
  type CreateZhaohuGroupResult
} from "../../../../shared/bots/im-create-group"
import { usesBotMainThread } from "../../../../shared/bots/im-channel"
import { TaskAssigneePicker } from "../task-board/TaskAssigneePicker"
import { BotGroupChatStart } from "./BotGroupChatStart"
import { groupStartDraft, useGroupStartSelection } from "./use-group-start-selection"
import { ZhaohuGroupMembers } from "./ZhaohuGroupMembers"
import "./bot-im-channel-dialog.css"

const primary = "bot-im-connect-button bot-im-connect-primary"
const field =
  "block w-full rounded-xl border border-[var(--im-line)] bg-transparent px-3 py-2 outline-none focus:border-foreground/50"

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
  const [result, setResult] = useState<CreateZhaohuGroupResult>()
  const [useMain, setUseMain] = useState(false)
  const close = () => {
    if (!busy) request.finish(result ?? { status: "cancelled" })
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
        setResult({ status: "failed", message: botErrorMessage(error, "未能加载建群信息。") })
    })
    return () => {
      live = false
    }
  }, [client])

  const connected = result?.status === "connected"
  const title = connected
    ? "群聊已创建，Bot 已接入"
    : result?.status === "pending"
      ? "群聊已创建，Bot 待接入"
      : result
        ? "未能完成建群"
        : "创建招乎协作群"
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
      >
        <header className="bot-im-connect-header">
          <DialogTitle tabIndex={-1} ref={titleRef} className="flex items-center gap-2">
            {result &&
              (connected ? (
                <CheckCircle2 size={20} color="var(--im-online)" aria-hidden="true" />
              ) : (
                <CircleAlert size={20} aria-hidden="true" />
              ))}
            {title}
          </DialogTitle>
          <DialogDescription className="sr-only">
            确认群成员、服务 Bot 和共享内容后，在招乎创建一个新群。
          </DialogDescription>
        </header>
        {result ? (
          <div className="bot-im-connect-body">
            <p role="status" className="whitespace-pre-line break-words text-[var(--im-muted)]">
              {result.message ??
                (connected
                  ? "在招乎群里 @CMBDevClaw Bot 就可以开始交流。"
                  : "请在招乎确认是否已建群。")}
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button type="button" className="bot-im-connect-button" onClick={close}>
                关闭
              </button>
              {connected && result.botId && (useMain || result.conversationId) && (
                <button
                  type="button"
                  className={primary}
                  onClick={() => {
                    close()
                    onOpen(result.botId!, useMain ? undefined : result.conversationId)
                  }}
                >
                  打开群聊
                </button>
              )}
            </div>
          </div>
        ) : ready ? (
          <ZhaohuGroupForm
            client={client}
            options={request.options}
            ready={ready}
            busy={busy}
            onBusy={setBusy}
            onCancel={close}
            onResult={(receipt, main) => {
              setUseMain(main)
              setResult(receipt)
            }}
          />
        ) : (
          <p className="bot-im-connect-body" role="status">
            正在读取建群信息…
          </p>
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
  onResult(result: CreateZhaohuGroupResult, main: boolean): void
}) {
  const { bots, scope } = ready
  const directory = useMemo(() => prepareCandidates(options.candidates), [options.candidates])
  const [selected, setSelected] = useState(
    () => new Set(directory.candidates.filter((item) => item.selected).map((item) => item.openId))
  )
  const [name, setName] = useState(options.groupName ?? "")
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
  const [welcome, setWelcome] = useState(options.openingMessage !== false)
  const [edited, setEdited] = useState(
    typeof options.openingMessage === "string" ? options.openingMessage : undefined
  )
  const lock = useRef(false)
  const { picker, selection, awaitingRecent, needsImport } = useGroupStartSelection({
    bot: bot ?? bots[0],
    works: client.works,
    groupStart: draft,
    createKey: scope,
    enabled: !!bot
  })
  const background = share ? options.businessContext : undefined
  const openingField = useRef<HTMLTextAreaElement>(null)
  const topic = background?.title ?? (!options.source && name === options.groupName ? "" : name)
  const opening = edited ?? defaultZhaohuOpening(bot?.name ?? "群助手", topic, options.source?.type)
  const openingInvalid = welcome && (!opening.trim() || opening.trim().length > MAX_GROUP_OPENING)
  const invalid =
    !bot ||
    !name.trim() ||
    name.trim().length > 100 ||
    awaitingRecent ||
    needsImport ||
    selected.size > MAX_GROUP_INVITEES ||
    openingInvalid

  async function createGroup() {
    const api = client.im
    if (invalid || !bot || busy || lock.current || !api?.createGroup) return
    lock.current = true
    onBusy(true)
    const operationId = crypto.randomUUID()
    try {
      const result = await api.createGroup({
        operationId,
        expectedScope: scope,
        botId: bot.id,
        groupName: name.trim(),
        selection,
        members: directory.candidates
          .filter((item) => selected.has(item.openId))
          .map(({ openId, name }) => ({ openId, name })),
        ...(background ? { businessContext: background } : {}),
        ...(welcome ? { openingMessage: opening.trim() } : {})
      })
      onResult(result, selection.mode === "connect_current")
    } catch (cause) {
      onResult(
        {
          status: "failed",
          operationId,
          botId: bot.id,
          message: botErrorMessage(cause, "未能完成建群，请先在招乎确认群聊是否已创建。")
        },
        false
      )
    } finally {
      onBusy(false)
    }
  }

  return (
    <>
      <div className="bot-im-connect-body !pb-4">
        <fieldset
          className="flex min-w-0 flex-col gap-4 pt-1 [&_.bot-im-connect-group-chat]:!mt-0"
          disabled={busy}
        >
          <label className="block">
            <span className="mb-2 block text-sm font-semibold">群聊名称</span>
            <input
              className={field}
              value={name}
              placeholder="输入群聊名称"
              maxLength={100}
              onChange={(event) => setName(event.target.value)}
            />
            {name.trim().length > 100 && <small role="alert">群名不能超过 100 个字。</small>}
          </label>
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
          <div>
            <div className="flex items-center justify-between gap-2">
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  className="size-3.5 accent-foreground"
                  checked={welcome}
                  onChange={(event) => setWelcome(event.target.checked)}
                />
                <strong className="text-sm font-semibold">发送群开场白</strong>
              </label>
              {welcome && edited !== undefined && (
                <button
                  type="button"
                  className="bot-im-connect-link"
                  onClick={() => setEdited(undefined)}
                >
                  恢复默认
                </button>
              )}
            </div>
            {welcome && (
              <>
                <textarea
                  ref={openingField}
                  aria-label="群开场白"
                  className={field + " mt-2 min-h-24 resize-y leading-5"}
                  value={opening}
                  rows={5}
                  maxLength={MAX_GROUP_OPENING}
                  onChange={(event) => setEdited(event.target.value)}
                />
                {openingInvalid && (
                  <p role="alert" className="text-xs text-destructive">
                    请输入 1 至 {MAX_GROUP_OPENING} 个字，或取消发送开场白。
                  </p>
                )}
              </>
            )}
          </div>
        </fieldset>
      </div>
      <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--im-line)] px-5 py-3">
        {welcome && (
          <button
            type="button"
            className="bot-im-connect-link mr-auto min-w-0 text-left !text-[var(--im-muted)]"
            disabled={busy}
            onClick={() => openingField.current?.focus()}
          >
            预览开场白
          </button>
        )}
        <button type="button" className="bot-im-connect-button" onClick={onCancel} disabled={busy}>
          取消
        </button>
        <button
          type="button"
          className={primary}
          onClick={() => void createGroup()}
          disabled={busy || invalid}
        >
          {busy ? (
            <>
              <Loader2 size={15} className="animate-spin" />
              正在创建…
            </>
          ) : (
            "创建并接入"
          )}
        </button>
      </footer>
    </>
  )
}
