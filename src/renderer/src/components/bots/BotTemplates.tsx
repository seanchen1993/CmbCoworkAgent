import { useEffect, useId, useMemo, useRef, useState } from "react"
import {
  ArrowLeft,
  ArrowUpRight,
  UserRound,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  FileArchive,
  PackageMinus,
  RefreshCw,
  Search,
  SlidersHorizontal
} from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import type { BotDefinition } from "../../../../shared/bots/contracts"
import type {
  BotMarketItem,
  BotPackagePreview,
  BotTemplateClient,
  TemplateChoice,
  TemplateConnectionChoice
} from "../../../../shared/bots/templates"
import { botErrorMessage } from "@/lib/bot-error-message"

import { BotTemplateContents, mcpSetupText, templateConnectionsLabel } from "./BotTemplateContents"
import { PreviewFiles, PreviewInstructions, SharedMemories } from "./BotTemplatePreviewSections"
import { BotMarketCover } from "./BotMarketCover"
import { BotAvatar } from "./BotAvatar"
import {
  renderUploaderProfile,
  useMarketUploaderProfiles
} from "../customize/MarketPanel/MarketUploaderProfile"
import { templateSelectionLimits } from "../../../../shared/bots/templates"

function useAction() {
  const lock = useRef(false)
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("")
  const run = async (fn: () => Promise<unknown>) => {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError("")
    try {
      await fn()
    } catch (e) {
      setError(botErrorMessage(e))
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  return { busy, run, error }
}
function Status({ error, busy }: { error: string; busy: boolean }) {
  return (
    <>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {busy && (
        <p role="status" className="text-sm text-muted-foreground">
          正在处理…
        </p>
      )}
    </>
  )
}

function SharedInstructions({ text }: { text: string }) {
  const id = useId()
  const paragraph = useRef<HTMLParagraphElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [overflows, setOverflows] = useState(false)
  useEffect(() => {
    const node = paragraph.current
    if (!node || expanded) return
    const measure = () => setOverflows(node.scrollHeight > node.clientHeight + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [text, expanded])
  return (
    <section className="rounded-xl bg-[var(--bot-panel)] px-4 py-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-muted-foreground">随模板分享的职责</h3>
        {(overflows || expanded) && (
          <button
            type="button"
            aria-controls={id}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            className="inline-flex items-center gap-1 rounded text-xs text-muted-foreground hover:text-foreground"
          >
            {expanded ? "收起职责" : "展开全文"}
            <ChevronDown aria-hidden size={13} className={expanded ? "rotate-180" : ""} />
          </button>
        )}
      </div>
      <p
        ref={paragraph}
        id={id}
        className={
          "mt-1.5 whitespace-pre-wrap text-sm leading-relaxed [overflow-wrap:anywhere]" +
          (expanded ? "" : " line-clamp-2")
        }
      >
        {text}
      </p>
    </section>
  )
}

export function BotTemplateShare({
  api,
  bot,
  returnFocusTo,
  onViewMarket,
  onClose
}: {
  api: BotTemplateClient
  bot: BotDefinition
  onViewMarket: (item: BotMarketItem) => void
  returnFocusTo?: HTMLElement | null
  onClose: () => void
}) {
  const keyHelpId = useId()
  const titleRef = useRef<HTMLHeadingElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const { busy, error, run } = useAction()
  const [skills, setSkills] = useState<TemplateChoice[]>([]),
    [routines, setRoutines] = useState<TemplateChoice[]>([]),
    [memories, setMemories] = useState<TemplateChoice[]>([]),
    [assets, setAssets] = useState<TemplateChoice[]>([])
  const [review, setReview] = useState<Awaited<
    ReturnType<BotTemplateClient["reviewExport"]>
  > | null>(null)
  const [published, setPublished] = useState<BotMarketItem | null>(null)
  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 })
    titleRef.current?.focus({ preventScroll: true })
  }, [review, published])
  const [connectionChoices, setConnectionChoices] = useState<TemplateConnectionChoice[]>([])
  const connections = connectionChoices
    .filter((item) => item.selected && !item.reason)
    .map((item) => item.name)
  const [ready, setReady] = useState(false),
    [notice, setNotice] = useState(""),
    [marketMode, setMarketMode] = useState("publish")
  const [key, setKey] = useState(bot.templateSource?.key ?? ""),
    [version, setVersion] = useState(bot.templateSource?.version ?? "1.0.0"),
    [description, setDescription] = useState(bot.label?.trim() || bot.name)
  const refresh = () =>
    run(async () => {
      const choices = await api.choices(bot.id)
      setSkills(choices.skills)
      setRoutines(choices.routines)
      setAssets(choices.assets)
      setMemories(choices.memories ?? [])
      setKey((current) => current || choices.suggestedKey || "")
      setDescription(choices.suggestedDescription || bot.label?.trim() || bot.name)
      setConnectionChoices(choices.connectionChoices)
      setReady(true)
    })
  useEffect(() => {
    void refresh()
  }, [bot.id])
  const selected = (choices: TemplateChoice[]) =>
    choices.filter((c) => c.selected && !c.reason).map((c) => c.id)
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !busy) onClose()
      }}
    >
      <DialogContent
        data-bot-settings
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          titleRef.current?.focus({ preventScroll: true })
        }}
        onCloseAutoFocus={(event) => {
          if (returnFocusTo?.isConnected) {
            event.preventDefault()
            returnFocusTo.focus({ preventScroll: true })
          }
        }}
        className="flex max-h-[min(90dvh,54rem)] w-[calc(100%-24px)] max-w-[38rem] flex-col gap-0 rounded-2xl p-0 sm:rounded-2xl"
      >
        <DialogHeader className="shrink-0 px-4 pb-4 pt-5 text-left sm:px-6">
          <div className="flex items-center gap-3 pr-6">
            <div className="grid size-12 shrink-0 place-items-center rounded-2xl bg-[var(--bot-panel)]">
              <BotAvatar color={bot.color} shape={bot.shape} size={34} animated={false} />
            </div>
            <div className="min-w-0">
              <DialogTitle
                ref={titleRef}
                tabIndex={-1}
                className="line-clamp-2 text-xl leading-tight outline-none [overflow-wrap:anywhere]"
                title={bot.name}
              >
                {published
                  ? "已发布到 Bots 市场"
                  : review
                    ? "确认分享内容"
                    : "分享「" + bot.name + "」"}
              </DialogTitle>
              <DialogDescription className="mt-1 text-sm">
                {published
                  ? "同事现在可以用这份模板创建 Bot。"
                  : review
                    ? "核对模板内容，选择发布到市场或保存到本机。"
                    : "勾选要给同事使用的内容。"}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>
        {published ? (
          <div className="px-4 pb-5 sm:px-6">
            <div
              role="status"
              className="flex items-center gap-3 rounded-xl bg-[var(--bot-panel)] p-4"
            >
              <CheckCircle2 size={20} aria-hidden className="shrink-0" />
              <div className="min-w-0">
                <strong className="block [overflow-wrap:anywhere]">{bot.name}</strong>
                <span className="text-xs text-muted-foreground">
                  已发布 · 版本 {published.version}
                </span>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="ghost" onClick={onClose}>
                完成
              </Button>
              <Button
                className="bg-foreground text-background"
                onClick={() => onViewMarket(published)}
              >
                在市场查看
              </Button>
            </div>
          </div>
        ) : (
          <form
            className="flex min-h-0 flex-col text-sm"
            onInvalidCapture={(event) => {
              let details = (event.target as HTMLElement).closest("details")
              while (details) {
                details.open = true
                details = details.parentElement?.closest("details") ?? null
              }
            }}
            onSubmit={(e) => {
              e.preventDefault()
              void run(async () => {
                const input = {
                  botId: bot.id,
                  key,
                  version,
                  description,
                  skillIds: selected(skills),
                  routineIds: selected(routines),
                  memoryIds: selected(memories),
                  connections,
                  assetIds: selected(assets)
                }
                setNotice("")
                if (!review) {
                  setReview(await api.reviewExport(input))
                  return
                }
                const reviewed = { ...input, expectedDigest: review.digest }
                if (marketMode === "local") {
                  if (!(await api.exportZip(reviewed))) return
                  setNotice("模板 ZIP 已保存。")
                } else {
                  const receipt = await api.publish(reviewed, marketMode === "update")
                  setPublished(receipt)
                }
                setReview(null)
              })
            }}
          >
            <div
              ref={bodyRef}
              className="min-h-0 overflow-y-auto overscroll-contain px-4 pb-4 sm:px-6"
            >
              {bot.instructions?.trim() && (
                <div className="mb-4">
                  <SharedInstructions key={review ? "review" : "select"} text={bot.instructions} />
                </div>
              )}
              <fieldset
                hidden={!!review}
                disabled={!ready || busy || !!review}
                className="min-w-0 space-y-4"
              >
                <BotTemplateContents
                  connectionChoices={connectionChoices}
                  onConnectionsChange={setConnectionChoices}
                  memoryDisabled={bot.memoryMode === "disabled"}
                  choices={{ skills, routines, assets, memories }}
                  onChange={{
                    skills: setSkills,
                    routines: setRoutines,
                    assets: setAssets,
                    memories: setMemories
                  }}
                  onAdd={() =>
                    void run(async () => {
                      const add = await api.chooseAssets()
                      if (!add.length) return
                      const merged = new Map(assets.map((item) => [item.id, item]))
                      for (const item of add) merged.set(item.id, item)
                      const next = [...merged.values()]
                      if (selected(next).length > templateSelectionLimits.assets)
                        throw new Error("每份模板最多可选 200 份资料，请减少选择后再添加。")
                      setAssets(next)
                    })
                  }
                />
                <details className="group/settings border-t pt-2">
                  <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg py-2 text-sm font-medium hover:bg-accent [&::-webkit-details-marker]:hidden">
                    <SlidersHorizontal aria-hidden className="size-4" />
                    模板设置
                    <span className="ml-auto min-w-0 truncate text-xs font-normal text-muted-foreground">
                      版本 {version}
                    </span>
                    <ChevronRight
                      aria-hidden
                      className="size-4 transition-transform group-open/settings:rotate-90"
                    />
                  </summary>
                  <div className="space-y-3.5 py-2">
                    <label className="bot-field">
                      模板用途
                      <textarea
                        value={description}
                        rows={2}
                        maxLength={2000}
                        placeholder="同事可以用它做什么？"
                        onChange={(e) => setDescription(e.target.value)}
                      />
                    </label>
                    <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-3">
                      <label className="bot-field">
                        Bot 模板标识
                        <input
                          required
                          value={key}
                          aria-describedby={keyHelpId}
                          onChange={(e) => setKey(e.target.value)}
                          placeholder="如 java-reviewer"
                          pattern={String.raw`[A-Za-z0-9][A-Za-z0-9_\-]{0,79}`}
                        />
                      </label>
                      <label className="bot-field">
                        版本
                        <input
                          required
                          value={version}
                          onChange={(e) => setVersion(e.target.value)}
                        />
                      </label>
                    </div>
                    <p id={keyHelpId} className="text-xs text-muted-foreground">
                      发布新版时沿用模板标识，更新版本号即可。
                    </p>
                  </div>
                </details>
              </fieldset>
              {review && (
                <section className="space-y-4">
                  <div className="rounded-xl border bg-[var(--bot-elevated)] p-4">
                    <div className="font-semibold [overflow-wrap:anywhere]">
                      {bot.name}{" "}
                      <span className="font-normal text-muted-foreground">· {version}</span>
                    </div>
                    <p className="mt-2 text-muted-foreground">
                      技能 {selected(skills).length} 项 · 例行任务 {selected(routines).length} 项 ·
                      资料 {selected(assets).length} 份
                      {selected(memories).length > 0 &&
                        " · 记忆 " + selected(memories).length + " 条"}
                      {connections.length > 0 &&
                        ` · ${templateConnectionsLabel} ${connections.length} 项`}
                    </p>
                    <details className="mt-3 border-t pt-2">
                      <summary className="cursor-pointer text-xs text-muted-foreground">
                        将分享 {review.files.length} 个文件
                      </summary>
                      <ul className="mt-2 max-h-40 overflow-auto text-xs leading-5 [overflow-wrap:anywhere]">
                        {review.files.map((path) => (
                          <li key={path}>{path}</li>
                        ))}
                      </ul>
                    </details>
                  </div>
                  {connections.length > 0 && (
                    <section
                      aria-label={templateConnectionsLabel}
                      className="rounded-xl border px-4 py-3"
                    >
                      <h3 className="font-medium">{templateConnectionsLabel}</h3>
                      <ul className="mt-2 max-h-48 divide-y overflow-auto">
                        {review.connections.map(({ name, remote, setupHint }) => (
                          <li key={name} className="py-2">
                            <strong className="block [overflow-wrap:anywhere]">{name}</strong>
                            {remote && (
                              <span className="block break-all text-xs text-muted-foreground">
                                {remote.url}
                              </span>
                            )}
                            {setupHint && (
                              <span className="text-xs text-muted-foreground">
                                {mcpSetupText[setupHint]}
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                  <SharedMemories
                    items={memories
                      .filter((m) => m.selected)
                      .map((m) => ({ name: m.name, content: m.content ?? "" }))}
                    disabled={bot.memoryMode === "disabled"}
                  />
                  <label className="bot-field">
                    分享方式
                    <select
                      value={marketMode}
                      onChange={(e) => setMarketMode(e.target.value)}
                      className="rounded-lg border bg-background p-2"
                    >
                      <option value="publish">发布到 Bots 市场</option>
                      <option value="local">保存为本地 ZIP</option>
                      <option value="update">为已有模板发布版本</option>
                    </select>
                  </label>
                </section>
              )}
              <Status error={error} busy={busy} />
              {notice && <p role="status">{notice}</p>}
              {!ready && !busy && (
                <Button type="button" variant="ghost" onClick={() => void refresh()}>
                  重新读取技能和例行任务
                </Button>
              )}
            </div>
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t px-4 py-3 sm:px-6">
              <p className="min-w-0 text-xs leading-relaxed text-muted-foreground">
                聊天记录、私聊记忆和群内记忆不会分享。
              </p>
              <div className="ml-auto flex shrink-0 gap-2">
                {review && (
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setReview(null)}
                  >
                    返回调整
                  </Button>
                )}
                <Button
                  type="submit"
                  disabled={busy || !ready}
                  className="bg-foreground text-background"
                >
                  {!review ? "查看分享内容" : marketMode === "local" ? "保存模板" : "发布此版本"}
                </Button>
              </div>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

const marketPageSize = 12

function TemplateActions({
  name,
  disabled,
  onDelist
}: {
  name: string
  disabled: boolean
  onDelist: (trigger: HTMLButtonElement) => void
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const openingDialog = useRef(false)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={trigger}
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={disabled}
          aria-label={`${name}的更多操作`}
          title="更多操作"
          className="absolute right-3 top-3 z-[1] rounded-full bg-background-elevated/75 text-muted-foreground hover:bg-background-elevated hover:text-foreground focus-visible:ring-foreground/50 data-[state=open]:bg-background-elevated data-[state=open]:text-foreground"
        >
          <Ellipsis aria-hidden className="size-[18px]" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          if (openingDialog.current) event.preventDefault()
          openingDialog.current = false
        }}
      >
        <DropdownMenuItem
          onSelect={() => {
            if (!trigger.current) return
            openingDialog.current = true
            onDelist(trigger.current)
          }}
        >
          <PackageMinus aria-hidden /> 从市场下架
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function BotTemplateLibrary({
  api,
  onSaved,
  onOpenBot,
  initialTemplate,
  market = false
}: {
  api: BotTemplateClient
  onSaved?: (b: BotDefinition) => void
  onOpenBot?: (b: BotDefinition) => void
  initialTemplate?: BotMarketItem | null
  market?: boolean
}) {
  const { busy, error, run } = useAction(),
    [rows, setRows] = useState<BotMarketItem[]>([]),
    [drafts, setDrafts] = useState<BotPackagePreview[]>([])
  const [preview, setPreview] = useState<BotPackagePreview | null>(null),
    [query, setQuery] = useState(""),
    [created, setCreated] = useState<BotDefinition | null>(null),
    [confirmRemove, setConfirmRemove] = useState<BotMarketItem | null>(null)
  const [page, setPage] = useState(0)
  const actionsTrigger = useRef<HTMLButtonElement | null>(null)
  const searchBox = useRef<HTMLInputElement>(null)
  const browsingMarket = market && !onSaved
  const catalogAuthors = useMemo(() => new Set(rows.map((row) => row.user_id.trim())), [rows])
  const publisher = preview?.publisher?.trim()
  const extraAuthor = publisher && !catalogAuthors.has(publisher) ? publisher : undefined
  const authorIds = useMemo(
    () => (extraAuthor ? [...catalogAuthors, extraAuthor] : [...catalogAuthors]),
    [catalogAuthors, extraAuthor]
  )
  const authors = useMarketUploaderProfiles(authorIds)
  const live = useRef(true)
  const activeId = useRef<string | null>(null)
  const open = (p: BotPackagePreview) => {
    if (!live.current) {
      void api.releasePreview(p.installationId).catch(() => {})
      return
    }
    activeId.current = p.installationId
    setPreview(p)
    setCreated(null)
  }
  const leave = () => {
    if (activeId.current) void api.releasePreview(activeId.current).catch(() => {})
    activeId.current = null
    setPreview(null)
  }
  const refresh = (target?: BotMarketItem | null) =>
    run(async () => {
      const [catalog, local] = await Promise.allSettled([
        market ? api.list().then(setRows) : Promise.resolve(),
        api.pending().then(setDrafts)
      ])
      if (catalog.status === "rejected") throw catalog.reason
      if (local.status === "rejected")
        throw new Error("未能读取本机待安装的模板。" + botErrorMessage(local.reason))
      if (target && live.current) open(await api.download(target))
    })
  useEffect(() => {
    live.current = true
    void refresh(initialTemplate)
    return () => {
      live.current = false
      if (activeId.current) void api.releasePreview(activeId.current).catch(() => {})
      activeId.current = null
    }
  }, [api, market, initialTemplate])
  if (preview)
    return (
      <section
        key={preview.installationId}
        className="bot-market-page space-y-5 text-sm [overflow-wrap:anywhere]"
        aria-label="模板预览"
      >
        <button
          type="button"
          disabled={busy}
          className="inline-flex items-center gap-1.5 rounded text-sm text-muted-foreground hover:text-foreground"
          onClick={leave}
        >
          <ArrowLeft size={15} />
          {browsingMarket ? "返回 Bots 市场" : "返回模板列表"}
        </button>
        <header className="bot-market-hero border-b pb-5">
          <BotMarketCover
            templateKey={preview.key ?? preview.name}
            color={preview.color}
            shape={preview.shape}
          />
          <div className="min-w-0">
            <h3 className="text-2xl font-semibold tracking-tight">{preview.name}</h3>
            {preview.description && <p className="mt-2 leading-relaxed">{preview.description}</p>}
            <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {publisher && (
                <span
                  className="inline-flex min-w-0 max-w-full items-baseline gap-1"
                  aria-label="创建人"
                >
                  <UserRound size={13} className="shrink-0 self-center" />
                  {renderUploaderProfile(authors.get(publisher) ?? null, publisher, {
                    multiline: true
                  })}
                </span>
              )}
              <span>版本 {preview.version}</span>
            </div>
          </div>
        </header>
        {preview.instructions && <PreviewInstructions text={preview.instructions} />}
        <SharedMemories items={preview.memories} disabled={preview.memoryMode === "disabled"} />
        {!!preview.skills.length && (
          <div>
            <b>可用技能</b>
            <ul className="mt-2 flex flex-wrap gap-1.5">
              {preview.skills.map((skill) => (
                <li key={skill} className="max-w-full rounded-md bg-muted px-2 py-1 text-xs">
                  {skill}
                </li>
              ))}
            </ul>
          </div>
        )}
        {!!preview.files.length && <PreviewFiles files={preview.files} />}
        {!!preview.routines.length && (
          <div>
            <b>例行任务 · 默认暂停</b>
            <ul>
              {preview.routines.map((r) => (
                <li key={r.key} className="mt-2">
                  <strong>{r.name}</strong>
                  <p className="text-muted-foreground">{r.message}</p>
                </li>
              ))}
            </ul>
          </div>
        )}
        {!!preview.connections?.length && (
          <section
            aria-label={templateConnectionsLabel}
            className="space-y-2 rounded-xl border p-4"
          >
            <h3 className="font-medium">{templateConnectionsLabel}</h3>
            {preview.connections.some((c) => c.approval) && (
              <p className="text-xs text-muted-foreground">
                创建时将授权 Bot 使用新增和复用的连接。招乎群需单独授权。
              </p>
            )}
            <ul className="max-h-52 divide-y overflow-y-auto">
              {preview.connections.map((c) => (
                <li key={c.key} className="py-2">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                    <strong>{c.key}</strong>
                    <span className="text-xs text-muted-foreground">
                      {c.action === "reuse"
                        ? c.approval
                          ? `复用「${c.localName}」`
                          : "匹配到多个连接，创建后再选择"
                        : c.action === "disabled"
                          ? "本机已停用，暂不授权"
                          : c.remote
                            ? "新增连接"
                            : "自行配置"}
                    </span>
                  </div>
                  {c.remote && (
                    <span className="block break-all text-xs text-muted-foreground">
                      {c.remote.url}
                    </span>
                  )}
                  {c.setupHint && (
                    <span className="text-xs text-muted-foreground">
                      {mcpSetupText[c.setupHint]}
                    </span>
                  )}
                </li>
              ))}
            </ul>
            {preview.connections.some((c) => !c.approval) && (
              <p className="text-xs text-muted-foreground">
                其余应用可先在「连接应用」中配置，再到 Bot 的「职责与设置」中授权。
              </p>
            )}
          </section>
        )}
        {(!!preview.needs.length || !!preview.appliedPlugins?.length) && (
          <ul className="space-y-1 rounded-lg border p-3">
            {[...(preview.appliedPlugins ?? []), ...preview.needs].map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        )}
        <Status busy={busy} error={error || (!busy ? (preview.lastError ?? "") : "")} />
        <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-2 border-t bg-background py-3">
          {drafts.some((d) => d.installationId === preview.installationId) && (
            <Button
              disabled={busy}
              variant="ghost"
              onClick={() =>
                void run(async () => {
                  await api.discard(preview.installationId)
                  setDrafts((d) => d.filter((v) => v.installationId !== preview.installationId))
                  leave()
                })
              }
            >
              放弃这次安装
            </Button>
          )}
          <Button
            disabled={busy}
            className="ml-auto bg-foreground text-background"
            onClick={() =>
              void run(async () => {
                const draft = preview.savedConnections
                  ? preview
                  : await api.configure(preview.installationId, {})
                setDrafts((old) => [
                  draft,
                  ...old.filter((v) => v.installationId !== draft.installationId)
                ])
                setPreview(draft)
                const approvals = (preview.connections ?? []).flatMap((c) =>
                  c.approval ? [c.approval] : []
                )
                const bot = await api.install(draft.installationId, {}, [
                  ...preview.needs,
                  ...approvals
                ])
                setDrafts((d) => d.filter((v) => v.installationId !== draft.installationId))
                leave()
                setCreated(bot)
                onSaved?.(bot)
              })
            }
          >
            创建我的 Bot
          </Button>
        </div>
      </section>
    )
  const term = query.trim().toLowerCase()
  const matches = term
    ? rows.filter((row) => {
        const author = authors.get(row.user_id.trim())
        return [
          row.name,
          row.chinese_name,
          row.description,
          row.user_id,
          author?.userName,
          author?.sapId
        ].some((value) => value?.toLowerCase().includes(term))
      })
    : rows
  const pageCount = Math.ceil(matches.length / marketPageSize)
  const currentPage = Math.min(page, Math.max(0, pageCount - 1))
  return (
    <section
      className={market ? "bot-market-page space-y-5 py-2 text-sm" : "space-y-4 text-sm"}
      aria-label={market ? "Bots" : "Bot 模板"}
    >
      {browsingMarket && (
        <header>
          <h3 className="text-2xl font-semibold tracking-tight">Bots 市场</h3>
          <p className="mt-1 text-muted-foreground">用同事分享的模板创建自己的 Bot。</p>
        </header>
      )}
      {created && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 rounded-xl border bg-background-elevated p-4"
        >
          <CheckCircle2 size={19} aria-hidden className="shrink-0" />
          <strong className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            已创建「{created.name}」
          </strong>
          {onOpenBot && (
            <Button className="bg-foreground text-background" onClick={() => onOpenBot(created)}>
              打开 Bot
            </Button>
          )}
        </div>
      )}
      <div className="bot-market-toolbar flex flex-wrap items-center gap-2">
        {market && (
          <label className="mr-auto flex h-9 min-w-32 max-w-md flex-1 items-center gap-2 rounded-xl border bg-background-elevated px-3 focus-within:ring-1 focus-within:ring-foreground">
            <Search className="size-4 shrink-0 text-muted-foreground" />
            <input
              type="search"
              ref={searchBox}
              aria-label="搜索 Bot 模板"
              className="min-w-0 flex-1 bg-transparent outline-none"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setPage(0)
              }}
              placeholder="搜索 Bot、用途或作者"
            />
          </label>
        )}
        {!browsingMarket && (
          <Button
            disabled={busy}
            variant="outline"
            onClick={() =>
              void run(async () => {
                const p = await api.chooseZip()
                if (p) open(p)
              })
            }
          >
            <FileArchive size={16} />
            从文件导入
          </Button>
        )}
        <Button
          aria-label="刷新模板"
          variant="ghost"
          disabled={busy}
          onClick={() => void refresh()}
        >
          <RefreshCw size={16} />
        </Button>
      </div>
      {!!drafts.length && (
        <section>
          <h3 className="mb-2 font-medium">继续上次安装</h3>
          {drafts.map((d) => (
            <button
              key={d.installationId}
              className="block w-full border-b p-2 text-left"
              onClick={() => void run(async () => open(await api.refreshPreview(d.installationId)))}
            >
              {d.name} · {d.version}
              {d.lastError && <small className="block text-muted-foreground">{d.lastError}</small>}
            </button>
          ))}
        </section>
      )}
      {market && (
        <>
          {matches.length > 0 && (
            <div className="bot-market-grid" aria-label="可用模板">
              {matches
                .slice(currentPage * marketPageSize, (currentPage + 1) * marketPageSize)
                .map((r) => (
                  <article key={r.id} className="bot-market-card">
                    <BotMarketCover templateKey={r.name} color={r.color} shape={r.shape} />
                    <div className="flex flex-1 flex-col px-4 pt-3.5 pb-3">
                      <h4 className="min-w-0 text-base font-semibold">
                        <button
                          type="button"
                          data-open-template
                          disabled={busy}
                          className="flex w-full items-start justify-between gap-2 text-left"
                          onClick={() => void run(async () => open(await api.download(r)))}
                        >
                          <span
                            title={r.chinese_name || r.name}
                            className="line-clamp-2 [overflow-wrap:anywhere]"
                          >
                            {r.chinese_name || r.name}
                          </span>
                          <ArrowUpRight
                            aria-hidden
                            size={16}
                            className="mt-1 shrink-0 text-muted-foreground"
                          />
                        </button>
                      </h4>
                      {r.description && (
                        <p className="mt-1.5 line-clamp-2 text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                          {r.description}
                        </p>
                      )}
                      <div className="mt-auto flex items-center gap-1.5 pt-4 text-xs text-muted-foreground">
                        <UserRound size={13} className="shrink-0" />
                        {renderUploaderProfile(authors.get(r.user_id.trim()) ?? null, r.user_id)}
                      </div>
                    </div>
                    {browsingMarket && r.canDelete && (
                      <TemplateActions
                        name={r.chinese_name || r.name}
                        disabled={busy}
                        onDelist={(trigger) => {
                          actionsTrigger.current = trigger
                          setConfirmRemove(r)
                        }}
                      />
                    )}
                  </article>
                ))}
            </div>
          )}
          {pageCount > 1 && (
            <nav aria-label="Bot 模板分页" className="flex items-center justify-end gap-3">
              <Button
                size="sm"
                variant="ghost"
                disabled={currentPage === 0}
                onClick={() => setPage(currentPage - 1)}
              >
                上一页
              </Button>
              <span className="text-xs text-muted-foreground">
                {currentPage + 1} / {pageCount}
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={currentPage === pageCount - 1}
                onClick={() => setPage(currentPage + 1)}
              >
                下一页
              </Button>
            </nav>
          )}
          {!busy && !error && !matches.length && (
            <p
              role="status"
              className="rounded-xl border border-dashed py-8 text-center text-muted-foreground"
            >
              {rows.length ? "没有找到匹配的 Bot，可更换关键词。" : "市场还没有可用的 Bot 模板。"}
            </p>
          )}
          {confirmRemove && (
            <Dialog
              open
              onOpenChange={(next) => {
                if (!next && !busy) setConfirmRemove(null)
              }}
            >
              <DialogContent
                className="max-h-[85dvh] w-[calc(100%-32px)] max-w-sm overflow-y-auto rounded-xl"
                onCloseAutoFocus={(event) => {
                  event.preventDefault()
                  const trigger = actionsTrigger.current
                  const target = trigger?.isConnected ? trigger : searchBox.current
                  target?.focus()
                  actionsTrigger.current = null
                }}
              >
                <DialogHeader className="text-left">
                  <DialogTitle className="pr-6 leading-snug [overflow-wrap:anywhere]">
                    下架「{confirmRemove.chinese_name || confirmRemove.name}」？
                  </DialogTitle>
                  <DialogDescription>
                    下架后，同事将无法从市场安装这个模板的任何版本。已创建的 Bot 可以继续使用。
                  </DialogDescription>
                </DialogHeader>
                <Status busy={busy} error={error} />
                <div className="flex justify-end gap-2">
                  <Button
                    autoFocus
                    disabled={busy}
                    variant="ghost"
                    className="focus-visible:ring-foreground/50"
                    onClick={() => setConfirmRemove(null)}
                  >
                    取消
                  </Button>
                  <Button
                    disabled={busy}
                    variant="destructive"
                    onClick={() =>
                      void run(async () => {
                        await api.remove(confirmRemove)
                        setRows((old) => old.filter((r) => r.id !== confirmRemove.id))
                        setConfirmRemove(null)
                      })
                    }
                  >
                    确认下架
                  </Button>
                </div>
              </DialogContent>
            </Dialog>
          )}
        </>
      )}
      <Status busy={busy} error={error} />
    </section>
  )
}
