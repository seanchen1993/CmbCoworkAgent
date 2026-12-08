import { useEffect, useId, useRef, useState } from "react"
import { Bot, ChevronRight, FileArchive, RefreshCw, Search, SlidersHorizontal } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog"
import type { BotDefinition } from "../../../../shared/bots/contracts"
import type {
  BotMarketItem,
  BotPackagePreview,
  BotTemplateClient,
  TemplateMemory,
  TemplateChoice,
  TemplateConnectionChoice
} from "../../../../shared/bots/templates"
import { botErrorMessage } from "@/lib/bot-error-message"

import { BotTemplateContents, TemplateChoiceList } from "./BotTemplateContents"
import { BotAvatar } from "./BotAvatar"
import { AddMcpConnectorDialog } from "../customize/AddMcpConnectorDialog"
import { templateSelectionLimits } from "../../../../shared/bots/templates"

function useAction() {
  const lock = useRef(false)
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("")
  const run = async (fn: () => Promise<void>) => {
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

function SharedMemories({ items, disabled }: { items?: TemplateMemory[]; disabled: boolean }) {
  if (!items?.length) return null
  return (
    <details className="rounded-lg border p-3">
      <summary className="cursor-pointer font-medium">随附记忆 · {items.length} 条</summary>
      <ul className="mt-2 max-h-56 divide-y overflow-auto [overflow-wrap:anywhere]">
        {items.map((item, index) => (
          <li key={index} className="py-2">
            <strong>{item.name}</strong>
            <p className="whitespace-pre-wrap text-muted-foreground">{item.content}</p>
          </li>
        ))}
      </ul>
      {disabled && (
        <p className="mt-2 text-xs text-muted-foreground">
          长期记忆已关闭，安装后开启才会使用这些记忆。
        </p>
      )}
    </details>
  )
}

export function BotTemplateShare({
  api,
  bot,
  returnFocusTo,
  onClose
}: {
  api: BotTemplateClient
  bot: BotDefinition
  returnFocusTo?: HTMLElement | null
  onClose: () => void
}) {
  const keyHelpId = useId()
  const { busy, error, run } = useAction()
  const [skills, setSkills] = useState<TemplateChoice[]>([]),
    [routines, setRoutines] = useState<TemplateChoice[]>([]),
    [memories, setMemories] = useState<TemplateChoice[]>([]),
    [assets, setAssets] = useState<TemplateChoice[]>([])
  const [review, setReview] = useState<{ digest: string; files: string[] } | null>(null)
  const [connectionChoices, setConnectionChoices] = useState<TemplateConnectionChoice[]>([])
  const connections = connectionChoices
    .filter((item) => item.selected && !item.reason)
    .map((item) => ({
      kind: item.name,
      required: item.required,
      ...(item.remote ? { shareEndpoint: !!item.shareEndpoint } : {})
    }))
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
      setConnectionChoices(
        choices.connectionChoices ??
          (choices.connections ?? []).map(({ kind, required }) => ({
            id: kind,
            name: kind,
            selected: true,
            required,
            inheritedOnly: true
          }))
      )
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
        onCloseAutoFocus={(event) => {
          if (returnFocusTo?.isConnected) {
            event.preventDefault()
            returnFocusTo.focus({ preventScroll: true })
          }
        }}
        className="bot-editor flex max-h-[90dvh] w-[calc(100%-24px)] flex-col gap-0 rounded-2xl p-0 sm:max-w-xl"
      >
        <DialogHeader className="shrink-0 px-5 pb-4 pt-5 text-left sm:px-6">
          <div className="flex items-center gap-3 pr-6">
            <BotAvatar color={bot.color} shape={bot.shape} size={38} animated={false} />
            <DialogTitle className="min-w-0 break-words text-xl [overflow-wrap:anywhere]">
              {review ? "确认分享内容" : "分享「" + bot.name + "」"}
            </DialogTitle>
          </div>
          <DialogDescription className="pt-1">
            {review
              ? "同事用这份模板创建 Bot 后，可以使用以下内容。"
              : "选择同事可以使用的技能、例行任务、资料和记忆。"}
          </DialogDescription>
        </DialogHeader>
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
                setNotice("已发布 " + receipt.name + " · " + receipt.version)
              }
              setReview(null)
            })
          }}
        >
          <div className="min-h-0 overflow-y-auto overscroll-contain px-5 pb-4 sm:px-6">
            <fieldset
              hidden={!!review}
              disabled={!ready || busy || !!review}
              className="min-w-0 space-y-4"
            >
              <BotTemplateContents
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
              {bot.memoryMode === "disabled" && selected(memories).length > 0 && (
                <p className="text-xs text-muted-foreground">
                  长期记忆已关闭，安装后开启才会使用这些记忆。
                </p>
              )}
              <details className="group/settings rounded-lg border-t pt-3">
                <summary className="flex cursor-pointer list-none items-center gap-2 rounded py-1 text-sm text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
                  <SlidersHorizontal aria-hidden className="size-4" />
                  模板设置
                  <span className="ml-auto text-xs">版本 {version}</span>
                  <ChevronRight
                    aria-hidden
                    className="size-4 transition-transform group-open/settings:rotate-90"
                  />
                </summary>
                <div className="mt-3 space-y-3">
                  <div className="grid grid-cols-[2fr_1fr] gap-3">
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
                    标识已自动填写。给同一份模板发布新版时，沿用原标识，只改版本号。
                  </p>
                  <label className="bot-field">
                    用途
                    <input
                      value={description}
                      maxLength={2000}
                      placeholder="同事可以用它做什么？"
                      onChange={(e) => setDescription(e.target.value)}
                    />
                  </label>
                  <details>
                    <summary className="cursor-pointer">查看随模板分享的职责</summary>
                    <p className="mt-2 whitespace-pre-wrap">{bot.instructions || "未填写职责"}</p>
                  </details>
                  <details>
                    <summary className="cursor-pointer">
                      外部工具（MCP）
                      {connections.length ? " · " + connections.length + " 项" : " · 选填"}
                    </summary>
                    <p className="my-2 text-muted-foreground">
                      勾选 Bot 要用的工具。共享服务可以随 Bot
                      添加，需要个人账号的工具由同事自己连接。
                    </p>
                    <TemplateChoiceList
                      section="connections"
                      items={connectionChoices}
                      count={connections.length}
                      onChange={setConnectionChoices}
                      renderDetail={(item) =>
                        item.selected &&
                        (item.remote ? (
                          <div className="pb-2 pl-7">
                            <label className="flex items-center gap-2 text-xs">
                              <input
                                type="checkbox"
                                className="accent-foreground"
                                checked={!!item.shareEndpoint}
                                onChange={(e) => {
                                  const checked = e.target.checked
                                  setConnectionChoices((old) =>
                                    old.map((c) =>
                                      c.id === item.id ? { ...c, shareEndpoint: checked } : c
                                    )
                                  )
                                }}
                              />
                              随模板分享服务地址
                            </label>
                            <p className="mt-1 break-all text-xs text-muted-foreground">
                              {item.shareEndpoint ? item.remote.url : "同事安装时选择自己的连接。"}
                            </p>
                          </div>
                        ) : (
                          <p className="pb-2 pl-7 text-xs text-muted-foreground">
                            同事安装时选择自己的连接。
                          </p>
                        ))
                      }
                      renderAction={(item) =>
                        item.selected && (
                          <select
                            aria-label={item.name + " 的安装要求"}
                            className="max-w-[7em] shrink-0 rounded border bg-background px-1 py-1 text-xs"
                            value={item.required ? "required" : "optional"}
                            onChange={(event) => {
                              const required = event.target.value === "required"
                              setConnectionChoices((old) =>
                                old.map((choice) =>
                                  choice.id === item.id ? { ...choice, required } : choice
                                )
                              )
                            }}
                          >
                            <option value="required">创建时必选</option>
                            <option value="optional">可以跳过</option>
                          </select>
                        )
                      }
                    />
                    {connectionChoices.some((item) => item.inheritedOnly) && (
                      <p className="mt-2 text-xs text-muted-foreground">
                        列表也保留了原模板声明的工具，可以继续分享或取消勾选。
                      </p>
                    )}
                  </details>
                </div>
              </details>
            </fieldset>
            {review && (
              <section className="space-y-4">
                <div className="rounded-xl border bg-[var(--bot-elevated)] p-4">
                  <div className="break-words font-semibold">
                    {bot.name}{" "}
                    <span className="font-normal text-muted-foreground">· {version}</span>
                  </div>
                  <p className="mt-2 text-muted-foreground">
                    技能 {selected(skills).length} 项 · 例行任务 {selected(routines).length} 项 ·
                    资料 {selected(assets).length} 份
                    {connections.length > 0 && " · MCP " + connections.length + " 项"}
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
          <div className="flex shrink-0 items-center justify-between gap-3 border-t px-5 py-3 sm:px-6">
            <p className="min-w-0 text-xs text-muted-foreground">
              聊天记录、仅私聊和群内的记忆都留在你这里。
            </p>
            <div className="flex shrink-0 gap-2">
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
      </DialogContent>
    </Dialog>
  )
}

export function BotTemplateLibrary({
  api,
  onSaved,
  market = false
}: {
  api: BotTemplateClient
  onSaved?: (b: BotDefinition) => void
  market?: boolean
}) {
  const { busy, error, run } = useAction(),
    [rows, setRows] = useState<BotMarketItem[]>([]),
    [drafts, setDrafts] = useState<BotPackagePreview[]>([])
  const [preview, setPreview] = useState<BotPackagePreview | null>(null),
    [query, setQuery] = useState(""),
    [notice, setNotice] = useState(""),
    [confirmRemove, setConfirmRemove] = useState<BotMarketItem | null>(null)
  const refresh = () =>
    run(async () => {
      const [catalog, local] = await Promise.allSettled([
        market ? api.list().then(setRows) : Promise.resolve(),
        api.pending().then(setDrafts)
      ])
      if (catalog.status === "rejected") throw catalog.reason
      if (local.status === "rejected")
        throw new Error("未能读取本机待安装的模板。" + botErrorMessage(local.reason))
    })
  useEffect(() => {
    void refresh()
  }, [api, market])
  const [connections, setConnections] = useState<Record<string, string>>({})
  const [addingFor, setAddingFor] = useState<string | null>(null)
  const refreshConnections = (purpose?: string, localName?: string) =>
    run(async () => {
      const current = (await api.pending()).find(
        (p) => p.installationId === preview?.installationId
      )
      if (!current) throw new Error("请重新打开模板")
      setPreview(current)
      setDrafts((old) =>
        old.map((p) => (p.installationId === current.installationId ? current : p))
      )
      if (purpose && localName) {
        const matches = current.availableConnections?.filter((c) => c.name === localName)
        if (matches?.length === 1) setConnections((old) => ({ ...old, [purpose]: matches[0].id }))
      }
    })
  const missingConnection = preview?.connections?.some(
    (c) =>
      c.required &&
      (c.remote
        ? c.action === "disabled"
        : !preview.availableConnections?.some((v) => v.id === connections[c.key]))
  )
  const open = (p: BotPackagePreview) => {
    setAddingFor(null)
    setConnections(
      Object.fromEntries(
        (p.connections ?? [])
          .filter((c) => !c.required && c.action === "disabled")
          .map((c) => [c.key, ""])
      )
    )
    setPreview(p)
    setNotice("")
    setDrafts((old) => [p, ...old.filter((v) => v.installationId !== p.installationId)])
  }
  if (preview)
    return (
      <section className="space-y-4 text-sm [overflow-wrap:anywhere]" aria-label="模板预览">
        <div>
          <h3 className="text-lg font-semibold">{preview.name}</h3>
          <p className="text-muted-foreground">
            {preview.description} · {preview.version}
            {preview.publisher && " · 发布者 " + preview.publisher}
          </p>
        </div>
        <p className="whitespace-pre-wrap">{preview.instructions}</p>
        <SharedMemories items={preview.memories} disabled={preview.memoryMode === "disabled"} />
        {!!preview.skills.length && (
          <div>
            <b>可用技能</b>
            <p>{preview.skills.join("、")}</p>
          </div>
        )}
        {!!preview.files.length && (
          <div>
            <b>随附资料</b>
            <ul>
              {preview.files.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
          </div>
        )}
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
          <section className="space-y-3 rounded-xl border p-4">
            <div className="flex items-center justify-between">
              <b>外部工具</b>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => void refreshConnections()}
              >
                刷新连接
              </Button>
            </div>
            {preview.connections.map((c) => (
              <div key={c.key} className="space-y-1 border-t pt-3">
                <div className="flex items-center justify-between gap-2">
                  <strong>{c.key}</strong>
                  {c.remote && !c.required && (
                    <label className="flex items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        className="accent-foreground"
                        checked={connections[c.key] !== ""}
                        onChange={(e) => {
                          const checked = e.target.checked
                          setConnections((old) => {
                            const next = { ...old }
                            if (checked) delete next[c.key]
                            else next[c.key] = ""
                            return next
                          })
                        }}
                      />
                      安装此工具
                    </label>
                  )}
                </div>
                {c.remote ? (
                  <>
                    <p className="text-muted-foreground">
                      {connections[c.key] === ""
                        ? "已跳过"
                        : c.action === "reuse"
                          ? "使用本机已有连接「" + c.localName + "」"
                          : c.action === "disabled"
                            ? "本机连接「" + c.localName + "」已停用。请在 MCP 设置中启用后刷新。"
                            : "创建 Bot 时添加到本机 MCP。调用这个服务时会使用你的 App 登录身份。"}
                    </p>
                    <p className="break-all text-xs text-muted-foreground">{c.remote.url}</p>
                  </>
                ) : (
                  <>
                    <label className="bot-field">
                      使用你自己的连接
                      <select
                        className="rounded-lg border bg-background p-2"
                        aria-label={c.key + " 的连接"}
                        value={Object.hasOwn(connections, c.key) ? connections[c.key] : ""}
                        onChange={(e) =>
                          setConnections((old) => ({ ...old, [c.key]: e.target.value }))
                        }
                      >
                        <option value="">{c.required ? "请选择本机连接" : "跳过此项"}</option>
                        {preview.availableConnections?.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <Button variant="ghost" size="sm" onClick={() => setAddingFor(c.key)}>
                      添加我的连接
                    </Button>
                  </>
                )}
              </div>
            ))}
          </section>
        )}
        {addingFor && (
          <AddMcpConnectorDialog
            open
            onOpenChange={(v) => {
              if (!v) setAddingFor(null)
            }}
            onSuccess={(name) => void refreshConnections(addingFor, name)}
          />
        )}
        {(!!preview.needs.length || !!preview.appliedPlugins?.length) && (
          <ul className="space-y-1 rounded-lg border p-3">
            {[...(preview.appliedPlugins ?? []), ...preview.needs].map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        )}
        <Status busy={busy} error={error || (!busy ? (preview.lastError ?? "") : "")} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            disabled={busy}
            variant="ghost"
            onClick={() =>
              void run(async () => {
                await api.discard(preview.installationId)
                setDrafts((d) => d.filter((v) => v.installationId !== preview.installationId))
                setPreview(null)
              })
            }
          >
            放弃这次安装
          </Button>
          <Button disabled={busy} variant="ghost" onClick={() => setPreview(null)}>
            返回
          </Button>
          <Button
            disabled={busy || missingConnection}
            className="bg-foreground text-background"
            onClick={() =>
              void run(async () => {
                const approvals = (preview.connections ?? []).flatMap((c) =>
                  c.approval && connections[c.key] !== "" ? [c.approval] : []
                )
                const bot = await api.install(preview.installationId, connections, [
                  ...preview.needs,
                  ...approvals
                ])
                setDrafts((d) => d.filter((v) => v.installationId !== preview.installationId))
                setPreview(null)
                setNotice("已创建「" + bot.name + "」，可在 Bot 页面打开。")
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
  const matches = rows.filter((row) =>
    [row.name, row.chinese_name, row.description].some((value) =>
      value.toLowerCase().includes(term)
    )
  )
  return (
    <section className="space-y-4 text-sm" aria-label={market ? "Bots" : "Bot 模板"}>
      {market && (
        <header>
          <h3 className="text-lg font-semibold">选择一个 Bot</h3>
          <p className="mt-1 text-muted-foreground">用同事分享的模板创建自己的 Bot。</p>
        </header>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {market && (
          <label className="flex h-9 min-w-36 flex-1 items-center gap-2 rounded-lg border px-3 focus-within:ring-1 focus-within:ring-ring">
            <Search className="size-4 shrink-0 text-muted-foreground" />
            <input
              type="search"
              aria-label="搜索 Bot 模板"
              className="min-w-0 flex-1 bg-transparent outline-none"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索 Bot 名称或用途"
            />
          </label>
        )}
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
              onClick={() => open(d)}
            >
              {d.name} · {d.version}
              {d.lastError && <small className="block text-muted-foreground">{d.lastError}</small>}
            </button>
          ))}
        </section>
      )}
      {market && (
        <>
          {matches.map((r) => (
            <div
              key={r.id}
              className="flex flex-wrap items-center gap-3 rounded-xl border bg-background-elevated p-4"
            >
              <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-foreground/5">
                <Bot aria-hidden className="size-5 text-foreground" />
              </div>
              <div className="min-w-32 flex-1 [overflow-wrap:anywhere]">
                <h4 className="font-semibold">{r.chinese_name || r.name}</h4>
                <p className="mt-1 text-muted-foreground">{r.description}</p>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  {r.user_id} · 版本 {r.version}
                </p>
              </div>
              {r.canDelete && (
                <Button variant="ghost" disabled={busy} onClick={() => setConfirmRemove(r)}>
                  下架
                </Button>
              )}
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void run(async () => open(await api.download(r)))}
              >
                查看模板
              </Button>
            </div>
          ))}
          {!busy && !error && !matches.length && (
            <p
              role="status"
              className="rounded-xl border border-dashed py-8 text-center text-muted-foreground"
            >
              {rows.length ? "没有找到匹配的 Bot，可更换关键词。" : "市场还没有可用的 Bot 模板。"}
            </p>
          )}
          {confirmRemove && (
            <div className="rounded-lg border p-3">
              下架「{confirmRemove.chinese_name || confirmRemove.name}」的所有版本？已创建的 Bot
              仍可使用。
              <Button variant="ghost" onClick={() => setConfirmRemove(null)}>
                取消
              </Button>
              <Button
                disabled={busy}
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
          )}
        </>
      )}
      <Status busy={busy} error={error} />
      {notice && <p role="status">{notice}</p>}
    </section>
  )
}
