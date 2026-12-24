import { useEffect, useState } from "react"
import { Eye, EyeOff, Loader2, Plus, Zap } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import {
  BUILTIN_DECISION_ID,
  DECISION_REVIEW_TIMEOUT_MAX,
  DECISION_TIMEOUT_DEFAULT,
  DECISION_TIMEOUT_MAX,
  DECISION_TIMEOUT_MIN,
  type DecisionCatalog,
  type DecisionModelDraft
} from "../../../../shared/decision-model"

const empty: DecisionModelDraft = {
  name: "",
  baseUrl: "",
  model: "",
  apiKey: "",
  timeoutMs: DECISION_TIMEOUT_DEFAULT,
  active: false
}

export function DecisionModelForm({ close }: { close: () => void }): React.JSX.Element {
  const [catalog, setCatalog] = useState<DecisionCatalog>({ models: [], activeId: null })
  const [draft, setDraft] = useState(empty)
  const [showKey, setShowKey] = useState(false)
  const [busy, setBusy] = useState(true)
  const [result, setResult] = useState<{ success: boolean; message: string }>()
  const api = window.api.models.decisions

  function select(data: DecisionCatalog, id?: string): void {
    const item = data.models.find((m) => m.id === id)
    setDraft(item ? { ...item, active: item.id === data.activeId, apiKey: "" } : empty)
    setShowKey(false)
    setResult(undefined)
  }

  useEffect(() => {
    let cancelled = false
    void api
      .list()
      .then((data) => {
        if (cancelled) return
        setCatalog(data)
        select(data, data.activeId ?? data.models[0]?.id)
      })
      .catch(() => {
        if (!cancelled) setResult({ success: false, message: "无法读取决策模型配置" })
      })
      .finally(() => {
        if (!cancelled) setBusy(false)
      })
    return () => {
      cancelled = true
    }
  }, [api])

  const saved = catalog.models.find((m) => m.id === draft.id)
  const builtin = draft.id === BUILTIN_DECISION_ID
  const hasKey = saved?.hasApiKey && saved.baseUrl === draft.baseUrl.trim().replace(/\/+$/, "")
  const ready =
    !busy &&
    draft.baseUrl.trim() &&
    draft.model.trim() &&
    (hasKey || draft.apiKey?.trim()) &&
    Number.isInteger(draft.timeoutMs) &&
    draft.timeoutMs >= DECISION_TIMEOUT_MIN &&
    draft.timeoutMs <= DECISION_TIMEOUT_MAX

  function update(change: Partial<DecisionModelDraft>): void {
    setDraft({ ...draft, ...change })
    setResult(undefined)
  }

  async function handle(action: "test" | "remove" | "save"): Promise<void> {
    setBusy(true)
    setResult(undefined)
    try {
      if (action === "test") {
        const { success, latencyMs, error } = await api.test(draft)
        setResult({
          success,
          message: success
            ? "连接成功（" + latencyMs + " ms）"
            : "连接失败（" + (error || "响应无效") + "）"
        })
      } else if (action === "remove" && draft.id) {
        const data = await api.remove(draft.id)
        setCatalog(data)
        select(data, data.activeId ?? data.models[0]?.id)
      } else if (action === "save") {
        await api.save(draft)
        close()
      }
    } catch (error) {
      setResult({ success: false, message: error instanceof Error ? error.message : "操作失败" })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="min-h-0 flex-1 grid grid-cols-[220px_1fr] gap-4">
      <div className="min-h-0 rounded-md border border-border p-2 overflow-y-auto">
        <div className="mb-2 flex items-center justify-between text-xs font-medium text-muted-foreground">
          模型列表
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2"
            disabled={busy}
            onClick={() => select(catalog)}
          >
            <Plus className="size-4" />
            新增
          </Button>
        </div>
        {catalog.models.map((item) => (
          <button
            key={item.id}
            disabled={busy}
            onClick={() => select(catalog, item.id)}
            className={
              "flex items-center gap-1 w-full rounded-sm border px-2 py-1.5 text-left text-xs " +
              (item.id === draft.id
                ? "border-primary bg-primary/10"
                : "border-transparent hover:bg-muted")
            }
          >
            {item.id === BUILTIN_DECISION_ID && (
              <span className="shrink-0 rounded bg-muted px-1 text-muted-foreground">内置</span>
            )}
            <span className="flex-1 truncate" title={item.name}>
              {item.name}
            </span>
            {item.id === catalog.activeId && <span className="text-primary">已启用</span>}
          </button>
        ))}
        {!busy && !catalog.models.length && (
          <p className="py-6 text-center text-xs text-muted-foreground">暂无决策模型</p>
        )}
      </div>
      <div className="min-h-0 flex flex-col">
        <fieldset
          disabled={busy}
          className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1 text-xs font-medium text-muted-foreground"
        >
          {(
            [
              ["name", "显示名称", "决策模型"],
              ["baseUrl", "接口地址（Base URL）", "https://example.com/v1"],
              ["model", "模型名称（Model）", "decision-model-flash"]
            ] as const
          ).map(([key, label, placeholder]) => (
            <label key={key} className="block space-y-1">
              <span>{label}</span>
              <Input
                className="h-8 text-foreground"
                disabled={builtin}
                value={draft[key]}
                placeholder={placeholder}
                onChange={(e) => update({ [key]: e.target.value })}
              />
            </label>
          ))}
          <label className="block space-y-1">
            <span>请求超时（毫秒）</span>
            <Input
              className="h-8 text-foreground"
              type="number"
              min={DECISION_TIMEOUT_MIN}
              max={DECISION_TIMEOUT_MAX}
              value={draft.timeoutMs || ""}
              onChange={(e) => update({ timeoutMs: e.target.valueAsNumber })}
            />
            <span className="block text-xs text-muted-foreground">
              自动复核使用此设置，最长 {DECISION_REVIEW_TIMEOUT_MAX} 毫秒。
            </span>
          </label>
          {!(
            draft.timeoutMs >= DECISION_TIMEOUT_MIN &&
            draft.timeoutMs <= DECISION_TIMEOUT_MAX &&
            Number.isInteger(draft.timeoutMs)
          ) && <p className="text-destructive">请输入 200 到 10000 之间的整数</p>}
          <div className="space-y-1">
            <label htmlFor="decision-key">API 密钥</label>
            <div className="relative">
              <Input
                id="decision-key"
                disabled={builtin}
                type={showKey ? "text" : "password"}
                className="h-8 pr-9 text-foreground"
                autoComplete="off"
                value={draft.apiKey}
                placeholder={hasKey ? "••••••••••••" : "请输入 API 密钥"}
                onChange={(e) => update({ apiKey: e.target.value })}
              />
              <button
                className="absolute right-2 top-2"
                aria-label={showKey ? "隐藏密钥" : "显示密钥"}
                disabled={!draft.apiKey}
                onClick={() => setShowKey(!showKey)}
              >
                {showKey ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </button>
            </div>
          </div>
          <div className="flex items-center justify-between">
            <label className="flex items-center gap-2 text-foreground">
              <Switch checked={draft.active} onCheckedChange={(active) => update({ active })} />
              启用此模型
            </label>
            <Button
              variant="outline"
              size="sm"
              disabled={!ready}
              onClick={() => void handle("test")}
            >
              {busy ? <Loader2 className="size-3 animate-spin" /> : <Zap className="size-3" />}
              测试连接
            </Button>
          </div>
          {result && (
            <p role="status" className={result.success ? "text-green-600" : "text-destructive"}>
              {result.message}
            </p>
          )}
        </fieldset>
        <div className="flex gap-2 pt-3">
          {builtin ? (
            <Button
              variant="outline"
              size="sm"
              disabled={busy || draft.timeoutMs === DECISION_TIMEOUT_DEFAULT}
              onClick={() => update({ timeoutMs: DECISION_TIMEOUT_DEFAULT })}
            >
              恢复默认
            </Button>
          ) : draft.id ? (
            <Button
              variant="destructive"
              size="sm"
              disabled={busy}
              onClick={() => void handle("remove")}
            >
              删除
            </Button>
          ) : null}
          <Button className="ml-auto" variant="outline" size="sm" onClick={close}>
            取消
          </Button>
          <Button
            size="sm"
            disabled={!ready || !draft.name.trim()}
            onClick={() => void handle("save")}
          >
            保存
          </Button>
        </div>
      </div>
    </div>
  )
}
