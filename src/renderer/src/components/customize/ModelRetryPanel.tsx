import { useCallback, useEffect, useId, useState, type FormEvent } from "react"
import { ChevronDown, Loader2, Plus, Trash2 } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  isModelRetryStatusKey,
  isModelRetryTimeoutMinutes,
  MAX_MODEL_RETRY_TIMEOUT_MINUTES,
  MODEL_RETRY_DEFAULT_COUNT,
  MODEL_RETRY_EXPONENTIAL_COUNT,
  MODEL_RETRY_FIXED_DELAY_MS,
  MODEL_RETRY_UNLIMITED,
  type ModelRetrySettings
} from "../../../../shared/model-retry-settings"

const modes = { count: "按次数重试", timed: "限时持续重试", off: "不重试" } as const
type Mode = keyof typeof modes
type Policy = { mode: Mode; count: string }
type Rule = Policy & { id: string; status: string }
type FieldError = { field?: string; message: string }

function policy(count: number | null): Policy {
  return {
    mode: count === MODEL_RETRY_UNLIMITED ? "timed" : count === 0 ? "off" : "count",
    count: String(count && count > 0 ? count : MODEL_RETRY_DEFAULT_COUNT)
  }
}

function toDraft(settings: ModelRetrySettings) {
  return {
    fallback: policy(settings.maxRetries),
    minutes: settings.unlimitedTimeoutMinutes?.toString() ?? "",
    rules: Object.entries(settings.statusOverrides).map(([status, count]) => ({
      ...policy(count), id: status, status
    }))
  }
}

function retryCount({ mode, count }: Policy): number {
  if (mode === "off") return 0
  if (mode === "timed") return MODEL_RETRY_UNLIMITED
  const value = Number(count)
  return /^\d+$/.test(count) && Number.isSafeInteger(value) && value > 0 ? value : NaN
}

export function ModelRetryPanel(): React.JSX.Element {
  const prefix = useId()
  const [saved, setSaved] = useState<ModelRetrySettings | null>(null)
  const [draft, setDraft] = useState<ReturnType<typeof toDraft> | null>(null)
  const [rulesOpen, setRulesOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<FieldError | null>(null)

  const load = useCallback(async () => {
    setError(null)
    try {
      const settings = await window.electron.getModelRetrySettings()
      setSaved(settings)
      setDraft(toDraft(settings))
      setRulesOpen(Object.keys(settings.statusOverrides).length > 0)
    } catch {
      setError({ message: "未能读取重试设置，请重新读取。" })
    }
  }, [])
  useEffect(() => { void load() }, [load])

  function edit(value: NonNullable<typeof draft>) {
    setDraft(value)
    setError(null)
  }

  function updateRule(id: string, change: Partial<Rule>) {
    if (draft) edit({ ...draft, rules: draft.rules.map(row => row.id === id ? { ...row, ...change } : row) })
  }

  function fieldProps(field: string) {
    return {
      id: prefix + field,
      name: field,
      "aria-invalid": error?.field === field || undefined,
      "aria-describedby": error?.field === field ? prefix + "error" : undefined
    }
  }

  function fieldError(field?: string) {
    return error && error.field === field && (
      <p id={prefix + "error"} role="alert" className="text-xs font-medium text-destructive">{error.message}</p>
    )
  }

  const needsTime = draft?.fallback.mode === "timed" || draft?.rules.some(row => row.mode === "timed")
  const timeField = (
    <div className="space-y-1.5">
      <label className="flex flex-wrap items-center gap-2 text-sm">
        最长重试时间
        <Input {...fieldProps("minutes")} inputMode="numeric" className="w-20 bg-background-elevated"
          aria-describedby={prefix + "time-help" + (error?.field === "minutes" ? " " + prefix + "error" : "")}
          aria-required placeholder="必填" value={draft?.minutes ?? ""}
          onChange={e => draft && edit({ ...draft, minutes: e.target.value })} />
        <span aria-hidden="true">分钟</span>
        <span className="sr-only">（分钟）</span>
      </label>
      {fieldError("minutes")}
      <div id={prefix + "time-help"} className="text-xs leading-5 text-foreground/75">
        <p>时限内不限重试次数，成功即停止。从第一次等待重试开始计时，同一请求的所有限时规则共用这段时间。</p>
        <p>从第 {MODEL_RETRY_EXPONENTIAL_COUNT + 1} 次重试起，每次等待 {MODEL_RETRY_FIXED_DELAY_MS / 1000} 秒。</p>
      </div>
    </div>
  )

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!draft || saving) return
    const form = event.currentTarget
    function invalid(field: string, message: string) {
      setError({ field, message })
      if (field.startsWith("rule-")) setRulesOpen(true)
      requestAnimationFrame(() => (form.elements.namedItem(field) as HTMLInputElement | null)?.focus())
    }

    const count = retryCount(draft.fallback)
    if (Number.isNaN(count)) return invalid("count", "请输入大于 0 的整数次数。")
    const statusOverrides: Record<string, number> = {}
    for (const rule of draft.rules) {
      if (!isModelRetryStatusKey(rule.status)) return invalid("rule-status-" + rule.id, "请输入 400 到 599 之间的 HTTP 状态码。")
      if (Object.hasOwn(statusOverrides, rule.status)) return invalid("rule-status-" + rule.id, `HTTP ${rule.status} 已有规则，请换一个状态码。`)
      const limit = retryCount(rule)
      if (Number.isNaN(limit)) return invalid("rule-count-" + rule.id, "请输入大于 0 的整数次数。")
      statusOverrides[rule.status] = limit
    }
    const minutes = needsTime ? Number(draft.minutes) : null
    if (minutes !== null && (!/^\d+$/.test(draft.minutes) || !isModelRetryTimeoutMinutes(minutes))) {
      const message = minutes > MAX_MODEL_RETRY_TIMEOUT_MINUTES
        ? `最长可设置为 ${MAX_MODEL_RETRY_TIMEOUT_MINUTES} 分钟。`
        : draft.minutes ? "请输入大于 0 的整数分钟数。" : "请填写最长重试时间。"
      return invalid("minutes", message)
    }
    setSaving(true)
    setError(null)
    try {
      const result = await window.electron.setModelRetrySettings({
        maxRetries: saved?.maxRetries === null && count === MODEL_RETRY_DEFAULT_COUNT ? null : count,
        statusOverrides, unlimitedTimeoutMinutes: minutes
      })
      setSaved(result)
      setDraft(toDraft(result))
      toast.success("模型重试设置已保存")
    } catch {
      setError({ message: "保存失败，修改已保留，请再试一次。" })
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="@container overflow-hidden rounded-xl border border-border/70 bg-muted/20">
      <header className="space-y-1 border-b border-border/60 bg-muted/35 px-5 py-4">
        <h2 className="text-sm font-semibold">模型重试</h2>
        <p className="text-xs leading-5 text-foreground/75">遇到网络波动或模型限流时，决定是否再次请求当前模型。</p>
      </header>
      <form noValidate onSubmit={event => void save(event)} className="px-5 py-4">
        {draft ? (
          <fieldset disabled={saving} className="min-w-0 space-y-4">
            <fieldset className="space-y-2">
              <legend className="mb-2 text-sm font-medium">默认处理方式</legend>
              <div className="inline-flex max-w-full flex-wrap gap-1 rounded-lg bg-background-interactive p-1">
                {(Object.keys(modes) as Mode[]).map(mode => (
                  <label key={mode} className="relative cursor-pointer">
                    <input type="radio" name={prefix + "default-mode"} checked={draft.fallback.mode === mode}
                      className="peer sr-only" onChange={() => edit({ ...draft, fallback: { ...draft.fallback, mode } })} />
                    <span className="block rounded-md border border-transparent px-3 py-1.5 text-xs font-medium text-foreground/75 peer-checked:border-border-emphasis peer-checked:bg-background-elevated peer-checked:text-foreground peer-checked:shadow-sm peer-focus-visible:outline-2 peer-focus-visible:outline-ring">
                      {modes[mode]}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
            {draft.fallback.mode === "count" && (
              <div className="space-y-1.5">
                <label className="flex items-center gap-2 text-sm">最多重试
                  <Input {...fieldProps("count")} aria-label="最多重试次数" inputMode="numeric" className="w-20 bg-background-elevated"
                    value={draft.fallback.count} onChange={e => edit({ ...draft, fallback: { ...draft.fallback, count: e.target.value } })} />
                  <span aria-hidden="true">次</span>
                </label>
                {fieldError("count")}
                <p className="text-xs leading-5 text-foreground/75">次数从首次失败后算起。前 {MODEL_RETRY_EXPONENTIAL_COUNT} 次逐步延长等待，之后每次间隔 {MODEL_RETRY_FIXED_DELAY_MS / 1000} 秒。</p>
              </div>
            )}
            {draft.fallback.mode === "timed" && timeField}
            {draft.fallback.mode === "off" && (
              <p className="text-xs leading-5 text-foreground/75">首次请求失败后，停止对当前模型的自动重试。</p>
            )}

            <div className="border-y border-border/70 py-1">
              <button type="button" aria-expanded={rulesOpen} aria-controls={prefix + "rules"}
                className="flex w-full items-center justify-between gap-2 rounded-sm py-3 text-left text-sm font-medium focus-visible:outline-ring"
                onClick={() => setRulesOpen(!rulesOpen)}>
                按错误码单独设置
                <span className="flex items-center gap-2 text-xs font-normal text-foreground/75">
                  {draft.rules.length > 0 ? `${draft.rules.length} 条规则` : "可选"}
                  <ChevronDown aria-hidden className={`size-4 ${rulesOpen ? "rotate-180" : ""}`} />
                </span>
              </button>
              <div id={prefix + "rules"} hidden={!rulesOpen} className="space-y-3 pb-3">
                <p className="text-xs leading-5 text-foreground/75">匹配 HTTP 状态码时优先使用对应规则。一次请求的重试次数累计计算。</p>
                {draft.rules.map((row, index) => (
                  <div key={row.id} className="flex flex-wrap items-end gap-2 rounded-md border border-border bg-background px-3 py-2.5">
                    <label className="min-w-20 flex-1 space-y-1 text-xs text-foreground/75">
                      <span>HTTP 状态码</span>
                      <Input {...fieldProps("rule-status-" + row.id)} aria-label={`规则 ${index + 1} 的 HTTP 状态码`}
                        className="bg-background-elevated text-foreground" inputMode="numeric" placeholder="例如 429" value={row.status}
                        onChange={e => updateRule(row.id, { status: e.target.value })} />
                    </label>
                    <label className="min-w-32 flex-[1.5] space-y-1 text-xs text-foreground/75">
                      <span>处理方式</span>
                      <select aria-label={`规则 ${index + 1} 的处理方式`} value={row.mode} onChange={e => updateRule(row.id, { mode: e.target.value as Mode })}
                        className="block h-9 w-full rounded-sm border border-input bg-background-elevated px-2 text-sm text-foreground shadow-sm focus-visible:outline-ring">
                        {(Object.keys(modes) as Mode[]).map(mode => <option key={mode} value={mode}>{modes[mode]}</option>)}
                      </select>
                    </label>
                    {row.mode === "count" && (
                      <label className="w-20 space-y-1 text-xs text-foreground/75">
                        <span>最多次数</span>
                        <Input {...fieldProps("rule-count-" + row.id)} aria-label={`规则 ${index + 1} 的最多次数`}
                          className="bg-background-elevated text-foreground" inputMode="numeric" value={row.count}
                          onChange={e => updateRule(row.id, { count: e.target.value })} />
                      </label>
                    )}
                    <Button type="button" variant="ghost" size="icon" aria-label={`删除规则 ${index + 1}`}
                      onClick={() => edit({ ...draft, rules: draft.rules.filter(rule => rule.id !== row.id) })}>
                      <Trash2 className="size-4 text-foreground/75" />
                    </Button>
                    {error?.field && [`rule-status-${row.id}`, `rule-count-${row.id}`].includes(error.field) && (
                      <div className="w-full">{fieldError(error.field)}</div>
                    )}
                  </div>
                ))}
                <Button type="button" variant="outline" size="sm" onClick={() => edit({
                  ...draft, rules: [...draft.rules, { id: crypto.randomUUID(), status: "", ...policy(null) }]
                })}><Plus aria-hidden className="size-3.5" />添加规则</Button>
                <p className="text-xs leading-5 text-foreground/75">HTTP 485 仅对网关限流生效。码豆额度用尽时切换模型，上下文超限时先压缩。</p>
              </div>
            </div>
            {needsTime && draft.fallback.mode !== "timed" && timeField}
            {fieldError()}
            <div className="flex justify-end">
              <Button type="submit" variant="outline" size="sm" disabled={saving}>
                {saving && <Loader2 aria-hidden className="size-4 animate-spin" />}
                {saving ? "保存中…" : "保存"}
              </Button>
            </div>
          </fieldset>
        ) : error ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            {fieldError()}
            <Button type="button" variant="outline" size="sm" onClick={() => void load()}>重新读取</Button>
          </div>
        ) : (
          <p role="status" className="flex items-center gap-2 text-xs text-foreground/75">
            <Loader2 aria-hidden className="size-4 animate-spin" />正在读取重试设置…
          </p>
        )}
      </form>
    </section>
  )
}
