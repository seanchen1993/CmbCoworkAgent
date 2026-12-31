import { useCallback, useEffect, useRef, useState } from "react"
import {
  AlertCircle,
  ArrowUpRight,
  Bot,
  Cpu,
  Gauge,
  ListCollapse,
  MessageSquarePlus,
  Loader2,
  PanelTopClose,
  PanelTopOpen,
  PlayCircle,
  ScanSearch,
  Settings2,
  TimerReset,
  Trash2,
  Webhook,
  type LucideIcon
} from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select"
import { isWindowCloseBehavior, type WindowCloseBehavior } from "../../../../shared/close-to-tray"
import type { NewThreadModelPriority } from "../../../../shared/new-thread-model-priority"
import { isStartupView, type StartupView } from "../../../../shared/startup-view"
import {
  AGENT_GRAPH_RECURSION_LIMIT_DEFAULT,
  AGENT_GRAPH_RECURSION_LIMIT_MAX,
  AGENT_GRAPH_RECURSION_LIMIT_MIN,
  AGENT_TOOL_STRATEGY_DEFAULT,
  DECISION_FEATURES_DEFAULT,
  isAgentToolStrategy,
  type AgentToolStrategy,
  type DecisionFeatures,
  isAgentGraphRecursionLimit,
  isWorkflowWorktreeRemoveTimeoutMinutes,
  isWorkflowWorktreeTimeoutMinutes,
  WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_DEFAULT,
  WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_MAX,
  WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_MIN,
  WORKFLOW_WORKTREE_TIMEOUT_MINUTES_DEFAULT,
  WORKFLOW_WORKTREE_TIMEOUT_MINUTES_MAX,
  WORKFLOW_WORKTREE_TIMEOUT_MINUTES_MIN
} from "../../../../shared/agent-runtime-limits"
import type { DecisionCatalog } from "../../../../shared/decision-model"
import { setCompactToolDisplay, useCompactToolDisplay } from "@/lib/compact-tool-preference"
import { useAppStore } from "@/lib/store"
import { CustomModelDialog } from "../chat/CustomModelDialog"
import { ModelRetryPanel } from "./ModelRetryPanel"
import { SettingRowIcon } from "./SettingRowIcon"

function ChatSettingChoices<T extends string | boolean>({
  name, labelId, value, options, disabled, onChange
}: {
  name: string
  labelId: string
  value: T
  options: { value: T; title: string }[]
  disabled?: boolean
  onChange: (value: T) => void
}): React.JSX.Element {
  return (
    <div role="radiogroup" aria-labelledby={labelId + "-title"} aria-describedby={labelId + "-hint"}
      className="inline-flex shrink-0 items-center rounded-full border border-border/70 bg-muted/50 p-0.5">
      {options.map((option) => (
        <label key={option.title}
          className="relative cursor-pointer rounded-full px-3 py-1 text-sm text-muted-foreground hover:text-foreground has-aria-disabled:cursor-wait has-checked:bg-background-elevated has-checked:font-medium has-checked:text-foreground has-checked:shadow-sm has-checked:ring-1 has-checked:ring-border has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring">
          <input type="radio" name={name} className="sr-only forced-colors:not-sr-only forced-colors:me-1.5 forced-colors:align-middle"
            checked={value === option.value} aria-disabled={disabled}
            onChange={() => { if (!disabled) onChange(option.value) }} />
          {option.title}
        </label>
      ))}
    </div>
  )
}

function NewThreadModelSetting(): React.JSX.Element {
  const [priority, setPriority] = useState<NewThreadModelPriority | null>(null)
  const [busy, setBusy] = useState(true)

  const load = useCallback(async () => {
    setBusy(true)
    try {
      setPriority(await window.electron.getNewThreadModelPriority())
    } catch {
      toast.error("无法读取新会话模型设置，请重试。")
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const save = async (next: NewThreadModelPriority) => {
    if (busy || next === priority) return
    setBusy(true)
    try {
      setPriority(await window.electron.setNewThreadModelPriority(next))
      toast.success("已保存，从下一个新会话开始生效")
    } catch {
      toast.error("新会话模型设置保存失败，请重试。")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-3 border-t border-border/60 px-5 py-5">
      <div className="flex min-w-0 flex-[1_1_13rem] items-start gap-3">
        <SettingRowIcon icon={MessageSquarePlus} />
        <div>
          <div id="new-thread-model-title" className="text-sm font-medium text-foreground">新会话模型优先级</div>
          <p id="new-thread-model-hint" className="mt-1 text-xs leading-5 text-balance text-muted-foreground">
            {priority === "maodou"
              ? "优先使用码豆 PRO，额度用尽时尝试切换到默认模型。"
              : priority === "default"
                ? "优先使用你设置的默认模型。开启智能路由时，由系统按任务选择模型。"
                : "仅影响新建会话。"}
          </p>
        </div>
      </div>
      {priority ? (
        <ChatSettingChoices<NewThreadModelPriority>
          name="new-thread-model-priority"
          labelId="new-thread-model"
          value={priority}
          disabled={busy}
          options={[{ value: "maodou", title: "码豆优先" }, { value: "default", title: "默认模型优先" }]}
          onChange={save}
        />
      ) : busy ? (
        <Loader2 className="size-4 animate-spin text-muted-foreground" aria-label="正在加载" />
      ) : (
        <Button variant="outline" size="sm" onClick={load}>重试</Button>
      )}
    </div>
  )
}

function RuntimeSwitch({
  icon,
  label,
  description,
  checked,
  disabled,
  onCheckedChange
}: {
  icon: LucideIcon
  label: string
  description?: string
  checked: boolean
  disabled: boolean
  onCheckedChange: (checked: boolean) => void
}): React.JSX.Element {
  return (
    <label className="flex items-center justify-between gap-4 border-b border-border/60 px-5 py-5 last:border-b-0">
      <div className="flex min-w-0 items-center gap-3">
        <SettingRowIcon icon={icon} />
        <div>
          <div className="text-sm font-medium text-foreground">{label}</div>
          {description && (
            <p className="mt-1 text-xs leading-5 text-muted-foreground">{description}</p>
          )}
        </div>
      </div>
      <Switch
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
      />
    </label>
  )
}

export function GeneralPanel({
  targetSection
}: {
  targetSection?: string | null
}): React.JSX.Element {
  const compactToolDisplay = useCompactToolDisplay()
  const [closeBehavior, setCloseBehavior] = useState<WindowCloseBehavior | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [startupView, setStartupView] = useState<StartupView | null>(null)
  const [startupViewBusy, setStartupViewBusy] = useState(true)
  const [startupViewError, setStartupViewError] = useState<string | null>(null)
  const [recursionLimit, setRecursionLimit] = useState<number | null>(null)
  const [toolStrategy, setToolStrategy] = useState<AgentToolStrategy>(AGENT_TOOL_STRATEGY_DEFAULT)
  const [decisionDialogOpen, setDecisionDialogOpen] = useState(false)
  const [decisionModel, setDecisionModel] = useState<DecisionCatalog["models"][number] | null>()
  const [decisionFeatures, setDecisionFeatures] =
    useState<DecisionFeatures>(DECISION_FEATURES_DEFAULT)
  const [toolStrategySaving, setToolStrategySaving] = useState(false)
  const [decisionFeaturesSaving, setDecisionFeaturesSaving] = useState(false)
  const [recursionLimitDraft, setRecursionLimitDraft] = useState("")
  const [worktreeTimeoutMinutes, setWorktreeTimeoutMinutes] = useState<number | null>(null)
  const [worktreeTimeoutDraft, setWorktreeTimeoutDraft] = useState("")
  const [worktreeRemoveTimeoutMinutes, setWorktreeRemoveTimeoutMinutes] = useState<number | null>(
    null
  )
  const [worktreeRemoveTimeoutDraft, setWorktreeRemoveTimeoutDraft] = useState("")
  const [guardEnabled, setGuardEnabled] = useState(true)
  const [garbledEnabled, setGarbledEnabled] = useState(false)
  const [guardSaving, setGuardSaving] = useState(false)
  const [runtimeSettingsLoading, setRuntimeSettingsLoading] = useState(true)
  const [runtimeSettingsSaving, setRuntimeSettingsSaving] = useState(false)
  const [worktreeTimeoutSaving, setWorktreeTimeoutSaving] = useState(false)
  const [worktreeRemoveTimeoutSaving, setWorktreeRemoveTimeoutSaving] = useState(false)
  const [runtimeSettingsError, setRuntimeSettingsError] = useState<string | null>(null)
  const [worktreeSettingsError, setWorktreeSettingsError] = useState<string | null>(null)
  const closeBehaviorRevisionRef = useRef(0)
  const trayAreaName = window.electron.process.platform === "darwin" ? "菜单栏" : "系统托盘"
  const gitChangeNoticeEnabled = useAppStore((state) => state.gitChangeNoticeEnabled)
  const setGitChangeNoticeEnabled = useAppStore((state) => state.setGitChangeNoticeEnabled)

  useEffect(() => {
    if (targetSection !== "git-change-notice") return
    const target = document.getElementById("git-change-notice-settings")
    target?.scrollIntoView({ behavior: "smooth", block: "center" })
  }, [targetSection])

  const loadCloseBehavior = useCallback(async (): Promise<void> => {
    const revision = ++closeBehaviorRevisionRef.current
    setLoading(true)
    setError(null)
    setCloseBehavior(null)
    try {
      const behavior = await window.electron.getWindowCloseBehavior()
      if (closeBehaviorRevisionRef.current === revision) {
        setCloseBehavior(behavior)
      }
    } catch (loadError) {
      console.error("[GeneralPanel] Failed to load window close behavior:", loadError)
      if (closeBehaviorRevisionRef.current === revision) {
        setError("无法读取关闭窗口设置，请稍后重试。")
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadCloseBehavior()
  }, [loadCloseBehavior])

  const loadStartupView = useCallback(async (): Promise<void> => {
    setStartupViewBusy(true)
    setStartupViewError(null)
    try {
      setStartupView(await window.electron.getStartupView())
    } catch {
      setStartupViewError("无法读取启动设置，请重试。")
    } finally {
      setStartupViewBusy(false)
    }
  }, [])

  useEffect(() => {
    void loadStartupView()
  }, [loadStartupView])

  const handleStartupViewChange = async (value: string): Promise<void> => {
    if (!isStartupView(value) || startupViewBusy || value === startupView) return
    setStartupViewBusy(true)
    setStartupViewError(null)
    try {
      setStartupView(await window.electron.setStartupView(value))
      toast.success("已保存，下次启动时生效")
    } catch {
      setStartupViewError("启动设置保存失败，请重试。")
    } finally {
      setStartupViewBusy(false)
    }
  }

  const loadRuntimeSettings = useCallback(async (): Promise<void> => {
    setRuntimeSettingsLoading(true)
    setRuntimeSettingsError(null)
    setWorktreeSettingsError(null)
    try {
      const settings = await window.electron.getAgentRuntimeSettings()
      setGuardEnabled(settings.repetitionGuardEnabled !== false)
      setGarbledEnabled(settings.garbledGuardEnabled === true)
      setToolStrategy(settings.toolStrategy ?? AGENT_TOOL_STRATEGY_DEFAULT)
      setDecisionFeatures(settings.decisionFeatures ?? DECISION_FEATURES_DEFAULT)
      setRecursionLimit(settings.recursionLimit)
      setRecursionLimitDraft(String(settings.recursionLimit))
      setWorktreeTimeoutMinutes(settings.workflowWorktreeTimeoutMinutes)
      setWorktreeTimeoutDraft(String(settings.workflowWorktreeTimeoutMinutes))
      setWorktreeRemoveTimeoutMinutes(settings.workflowWorktreeRemoveTimeoutMinutes)
      setWorktreeRemoveTimeoutDraft(String(settings.workflowWorktreeRemoveTimeoutMinutes))
    } catch (loadError) {
      console.error("[GeneralPanel] Failed to load agent runtime settings:", loadError)
      setRuntimeSettingsError("无法读取任务运行设置，请稍后重试。")
      setWorktreeSettingsError("无法读取 Worktree 设置，请稍后重试。")
    } finally {
      setRuntimeSettingsLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadRuntimeSettings()
  }, [loadRuntimeSettings])

  useEffect(() => {
    if (decisionDialogOpen) return
    let cancelled = false
    void window.api.models.decisions
      .list()
      .then(({ activeId, models }) => {
        if (!cancelled) setDecisionModel(models.find((m) => m.id === activeId) ?? null)
      })
      .catch(() => {
        if (cancelled) return
        setDecisionModel(null)
        toast.error("无法读取决策模型配置")
      })
    return () => {
      cancelled = true
    }
  }, [decisionDialogOpen])

  const hasDecisionModel = !!decisionModel?.hasApiKey
  const localDetection = guardEnabled || garbledEnabled
  const runtimeDisabled = runtimeSettingsLoading || recursionLimit === null
  const decisionsDisabled = !hasDecisionModel || runtimeDisabled || decisionFeaturesSaving

  async function handleDecisionFeaturesChange(key: keyof DecisionFeatures, checked: boolean) {
    if (decisionsDisabled || decisionFeatures[key] === checked) return
    setDecisionFeaturesSaving(true)
    try {
      const value = { ...decisionFeatures, [key]: checked }
      const settings = await window.electron.setDecisionFeatures(value)
      setDecisionFeatures(settings.decisionFeatures)
    } catch (saveError) {
      console.error("[GeneralPanel] Failed to save decision features:", saveError)
      toast.error("决策模型设置保存失败，原设置未改变")
    } finally {
      setDecisionFeaturesSaving(false)
    }
  }

  const handleToolStrategyChange = useCallback(
    async (value: string): Promise<void> => {
      if (
        !isAgentToolStrategy(value) ||
        value === toolStrategy ||
        runtimeSettingsLoading ||
        toolStrategySaving
      )
        return
      setToolStrategySaving(true)
      setRuntimeSettingsError(null)
      try {
        const settings = await window.electron.setAgentToolStrategy(value)
        // Keep the last saved selection until persistence succeeds.
        setToolStrategy(settings.toolStrategy)
        toast.success("工具使用策略已保存，对新启动或重新创建的 Agent 运行生效")
      } catch (saveError) {
        console.error("[GeneralPanel] Failed to save tool strategy:", saveError)
        setRuntimeSettingsError("工具使用策略保存失败，原设置未改变，请重试。")
      } finally {
        setToolStrategySaving(false)
      }
    },
    [toolStrategy, runtimeSettingsLoading, toolStrategySaving]
  )

  useEffect(() => {
    return window.electron.onWindowCloseBehaviorChanged((behavior) => {
      closeBehaviorRevisionRef.current += 1
      setCloseBehavior(behavior)
      setLoading(false)
      setError(null)
    })
  }, [])

  const handleCloseBehaviorChange = useCallback(
    async (value: string): Promise<void> => {
      if (!isWindowCloseBehavior(value) || closeBehavior === null || value === closeBehavior) return
      const previousBehavior = closeBehavior
      const revision = ++closeBehaviorRevisionRef.current
      setCloseBehavior(value)
      setSaving(true)
      setError(null)
      try {
        const savedBehavior = await window.electron.setWindowCloseBehavior(value)
        if (closeBehaviorRevisionRef.current === revision) {
          setCloseBehavior(savedBehavior)
        }
        toast.success("关闭窗口设置已保存")
      } catch (saveError) {
        console.error("[GeneralPanel] Failed to save window close behavior:", saveError)
        if (closeBehaviorRevisionRef.current === revision) {
          setCloseBehavior(previousBehavior)
          setError("保存失败，设置未更改。")
        }
      } finally {
        setSaving(false)
      }
    },
    [closeBehavior]
  )

  const handleRecursionLimitSave = useCallback(async (): Promise<void> => {
    const value = Number(recursionLimitDraft)
    if (!isAgentGraphRecursionLimit(value)) {
      setRuntimeSettingsError(
        `请输入 ${AGENT_GRAPH_RECURSION_LIMIT_MIN}～${AGENT_GRAPH_RECURSION_LIMIT_MAX} 之间的整数。`
      )
      return
    }
    if (value === recursionLimit) return

    setRuntimeSettingsSaving(true)
    setRuntimeSettingsError(null)
    try {
      const settings = await window.electron.setAgentRuntimeRecursionLimit(value)
      setRecursionLimit(settings.recursionLimit)
      setRecursionLimitDraft(String(settings.recursionLimit))
      toast.success("任务运行上限已保存，将从下一次任务开始生效")
    } catch (saveError) {
      console.error("[GeneralPanel] Failed to save agent runtime settings:", saveError)
      setRuntimeSettingsError("保存失败，设置未更改。")
    } finally {
      setRuntimeSettingsSaving(false)
    }
  }, [recursionLimit, recursionLimitDraft])

  const handleWorktreeTimeoutSave = useCallback(async (): Promise<void> => {
    const value = Number(worktreeTimeoutDraft)
    if (!isWorkflowWorktreeTimeoutMinutes(value)) {
      setWorktreeSettingsError(
        `请输入 ${WORKFLOW_WORKTREE_TIMEOUT_MINUTES_MIN}～${WORKFLOW_WORKTREE_TIMEOUT_MINUTES_MAX} 之间的整数。`
      )
      return
    }
    if (value === worktreeTimeoutMinutes) return

    setWorktreeTimeoutSaving(true)
    setWorktreeSettingsError(null)
    try {
      const settings = await window.electron.setWorkflowWorktreeTimeoutMinutes(value)
      setWorktreeTimeoutMinutes(settings.workflowWorktreeTimeoutMinutes)
      setWorktreeTimeoutDraft(String(settings.workflowWorktreeTimeoutMinutes))
      toast.success("动态工作区等待时间已保存，对后续操作生效")
    } catch (saveError) {
      console.error("[GeneralPanel] Failed to save workflow worktree timeout:", saveError)
      setWorktreeSettingsError("保存失败，设置未更改。")
    } finally {
      setWorktreeTimeoutSaving(false)
    }
  }, [worktreeTimeoutDraft, worktreeTimeoutMinutes])

  const handleWorktreeRemoveTimeoutSave = useCallback(async (): Promise<void> => {
    const value = Number(worktreeRemoveTimeoutDraft)
    if (!isWorkflowWorktreeRemoveTimeoutMinutes(value)) {
      setWorktreeSettingsError(
        `请输入 ${WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_MIN}～${WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_MAX} 之间的整数。`
      )
      return
    }
    if (value === worktreeRemoveTimeoutMinutes) return

    setWorktreeRemoveTimeoutSaving(true)
    setWorktreeSettingsError(null)
    try {
      const settings = await window.electron.setWorkflowWorktreeRemoveTimeoutMinutes(value)
      setWorktreeRemoveTimeoutMinutes(settings.workflowWorktreeRemoveTimeoutMinutes)
      setWorktreeRemoveTimeoutDraft(String(settings.workflowWorktreeRemoveTimeoutMinutes))
      toast.success("Worktree 删除等待时间已保存，对后续删除操作生效")
    } catch (saveError) {
      console.error("[GeneralPanel] Failed to save workflow worktree removal timeout:", saveError)
      setWorktreeSettingsError("保存失败，设置未更改。")
    } finally {
      setWorktreeRemoveTimeoutSaving(false)
    }
  }, [worktreeRemoveTimeoutDraft, worktreeRemoveTimeoutMinutes])

  const handleGitChangeNoticeChange = useCallback(
    async (enabled: boolean): Promise<void> => {
      try {
        await setGitChangeNoticeEnabled(enabled)
        toast.success(enabled ? "Git 变更提示已开启" : "Git 变更提示已关闭")
      } catch (saveError) {
        console.error("[GeneralPanel] Failed to save git change notice setting:", saveError)
        toast.error("Git 变更提示设置保存失败")
      }
    },
    [setGitChangeNoticeEnabled]
  )

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-6 sm:p-8">
      <div className="mx-auto w-full max-w-3xl space-y-6">
        <div>
          <div className="flex items-center gap-3">
            <div className="flex size-10 items-center justify-center rounded-lg border border-border bg-muted/40">
              <Settings2 className="size-5 text-foreground" />
            </div>
            <div>
              <h1 className="text-xl font-semibold text-foreground">通用</h1>
              <p className="mt-1 text-sm text-muted-foreground">管理应用窗口和基础行为。</p>
            </div>
          </div>
        </div>

        <section className="overflow-hidden rounded-xl border border-border/70 bg-muted/20">
          <div className="border-b border-border/60 bg-muted/35 px-5 py-4">
            <h2 className="text-sm font-semibold text-foreground">窗口</h2>
          </div>
          <div className="flex flex-col gap-4 border-b border-border/60 px-5 py-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3 sm:pr-8">
              <SettingRowIcon icon={PanelTopOpen} />
              <div>
                <div className="text-sm font-medium text-foreground">启动时打开</div>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">下次启动应用时生效。</p>
              </div>
            </div>
            <div className="w-full shrink-0 space-y-2 sm:w-[250px]">
              <Select value={startupView ?? ""} onValueChange={(value) => void handleStartupViewChange(value)}
                disabled={startupViewBusy || startupView === null}>
                <SelectTrigger aria-label="启动时打开" className="w-full">
                  <SelectValue placeholder={startupViewBusy ? "正在加载…" : "无法读取设置"} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="thread">工作台（默认）</SelectItem>
                  <SelectItem value="bots">Bots</SelectItem>
                </SelectContent>
              </Select>
              {startupViewError && (
                <div role="alert" className="flex items-center justify-between gap-2 text-xs text-status-critical">
                  <span>{startupViewError}</span>
                  {startupView === null && (
                    <Button variant="outline" size="sm" className="h-7" onClick={loadStartupView}>重试</Button>
                  )}
                </div>
              )}
            </div>
          </div>
          <div className="flex flex-col gap-4 px-5 py-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3 sm:pr-8">
              <SettingRowIcon icon={PanelTopClose} />
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">关闭主窗口时</div>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  设置点击窗口右上角 × 时的行为；从{trayAreaName}
                  菜单选择“退出”始终会退出应用。
                </p>
              </div>
            </div>
            <div className="flex w-full shrink-0 items-center gap-2 sm:w-[250px]">
              <Select
                value={closeBehavior ?? undefined}
                onValueChange={(value) => void handleCloseBehaviorChange(value)}
                disabled={loading || saving || closeBehavior === null}
              >
                <SelectTrigger aria-label="关闭主窗口时" className="w-full">
                  <SelectValue placeholder={loading ? "正在加载…" : "无法读取设置"} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ask">每次询问</SelectItem>
                  <SelectItem value="minimize-to-tray">最小化到{trayAreaName}</SelectItem>
                  <SelectItem value="quit">退出应用</SelectItem>
                </SelectContent>
              </Select>
              {(loading || saving) && (
                <Loader2
                  className="size-4 shrink-0 animate-spin text-muted-foreground"
                  aria-label={loading ? "正在加载" : "正在保存"}
                />
              )}
            </div>
          </div>
          {error && (
            <div className="flex items-center justify-between gap-3 border-t border-status-critical/25 bg-status-critical/5 px-5 py-3 text-xs text-status-critical">
              <span>{error}</span>
              {!loading && (
                <Button variant="outline" size="sm" className="h-7" onClick={loadCloseBehavior}>
                  重试
                </Button>
              )}
            </div>
          )}
        </section>

        <section className="overflow-hidden rounded-xl border border-border/70 bg-muted/20">
          <div className="border-b border-border/60 bg-muted/35 px-5 py-4">
            <h2 className="text-sm font-semibold text-foreground">聊天</h2>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-3 px-5 py-5">
            <div className="flex min-w-0 flex-[1_1_13rem] items-start gap-3">
              <SettingRowIcon icon={ListCollapse} />
              <div>
                <div id="conversation-steps-title" className="text-sm font-medium text-foreground">会话步骤</div>
                <p id="conversation-steps-hint" className="mt-1 text-xs leading-5 text-balance text-muted-foreground">
                  「简洁」适合知识工程，汇总工具调用。「详细」适合软件工程，逐条展示结果。
                </p>
              </div>
            </div>
            <ChatSettingChoices
              name="tool-display-mode"
              labelId="conversation-steps"
              value={compactToolDisplay}
              options={[{ value: true, title: "简洁" }, { value: false, title: "详细" }]}
              onChange={(compact) => {
                try {
                  setCompactToolDisplay(compact)
                } catch {
                  toast.error("工具展示设置保存失败")
                }
              }}
            />
          </div>
          <NewThreadModelSetting />
        </section>

        <section className="overflow-hidden rounded-xl border border-border/70 bg-muted/20">
          <div className="border-b border-border/60 bg-muted/35 px-5 py-4">
            <h2 className="text-sm font-semibold text-foreground">任务运行</h2>
          </div>
          <div className="flex flex-col gap-4 border-b border-border/60 px-5 py-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3 sm:pr-8">
              <SettingRowIcon icon={Settings2} />
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">工具使用策略</div>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  选择 Agent 读取、搜索和修改文件的方式。
                </p>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  下次运行生效，当前任务不受影响。
                </p>
              </div>
            </div>
            <div className="flex w-full shrink-0 items-center gap-2 sm:w-[250px]">
              <Select
                value={toolStrategy}
                disabled={runtimeSettingsLoading || toolStrategySaving || recursionLimit === null}
                onValueChange={(value) => void handleToolStrategyChange(value)}
              >
                <SelectTrigger aria-label="工具使用策略" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="w-[320px] max-w-[calc(100vw-2rem)]" align="end">
                  <SelectItem
                    value="standard"
                    itemText="标准（默认）"
                    className="flex-col items-start gap-1 py-2.5"
                  >
                    <span className="text-xs leading-5 text-muted-foreground">
                      保持原有习惯，优先使用文件工具。
                    </span>
                  </SelectItem>
                  <SelectItem
                    value="shell-first"
                    itemText="命令行优先"
                    className="flex-col items-start gap-1 py-2.5"
                  >
                    <span className="text-xs leading-5 text-muted-foreground">
                      普通文本尽量用命令行，必要时用文件工具。
                    </span>
                  </SelectItem>
                  <SelectItem
                    value="shell-first-relaxed"
                    itemText="命令行优先（宽松）"
                    className="flex-col items-start gap-1 py-2.5"
                  >
                    <span className="text-xs leading-5 text-muted-foreground">
                      文件工具更简单或可靠时，可直接使用。
                    </span>
                  </SelectItem>
                </SelectContent>
              </Select>
              {toolStrategySaving && <Loader2 className="size-4 shrink-0 animate-spin" />}
            </div>
          </div>
          <div className="flex flex-col gap-4 px-5 py-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3 sm:pr-8">
              <SettingRowIcon icon={Gauge} />
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">单次任务运行上限</div>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  限制一次任务最多可以连续处理多少步。默认
                  {AGENT_GRAPH_RECURSION_LIMIT_DEFAULT}
                  ，数值越高越适合复杂任务，但任务异常时也可能运行更久。修改后从下一次任务开始生效。
                </p>
              </div>
            </div>
            <div className="flex w-full shrink-0 items-center gap-2 sm:w-[250px]">
              <Input
                type="number"
                min={AGENT_GRAPH_RECURSION_LIMIT_MIN}
                max={AGENT_GRAPH_RECURSION_LIMIT_MAX}
                step={1}
                value={recursionLimitDraft}
                disabled={runtimeSettingsLoading || runtimeSettingsSaving}
                aria-label="单次任务运行上限"
                onChange={(event) => {
                  setRecursionLimitDraft(event.target.value)
                  setRuntimeSettingsError(null)
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void handleRecursionLimitSave()
                }}
              />
              <Button
                type="button"
                variant="outline"
                disabled={
                  runtimeSettingsLoading ||
                  runtimeSettingsSaving ||
                  recursionLimitDraft === String(recursionLimit ?? "")
                }
                onClick={() => void handleRecursionLimitSave()}
              >
                {runtimeSettingsSaving ? <Loader2 className="size-4 animate-spin" /> : "保存"}
              </Button>
            </div>
          </div>
          {runtimeSettingsError && (
            <div className="flex items-center justify-between gap-3 border-t border-status-critical/25 bg-status-critical/5 px-5 py-3 text-xs text-status-critical">
              <span>{runtimeSettingsError}</span>
              {!runtimeSettingsLoading && recursionLimit === null && (
                <Button variant="outline" size="sm" className="h-7" onClick={loadRuntimeSettings}>
                  重试
                </Button>
              )}
            </div>
          )}
        </section>

        <section className="overflow-hidden rounded-xl border border-border/70 bg-muted/20">
          <div className="border-b border-border/60 bg-muted/35 px-5 py-4">
            <h2 className="text-sm font-semibold text-foreground">异常检测与自动恢复</h2>
          </div>
          <RuntimeSwitch
            icon={TimerReset}
            label="死循环检测"
            description="检测持续重复的输出和工具调用，尝试重新生成。"
            checked={guardEnabled}
            disabled={guardSaving || runtimeDisabled}
            onCheckedChange={async (enabled) => {
              setGuardSaving(true)
              try {
                setGuardEnabled(await window.electron.setRepetitionGuardEnabled(enabled))
              } catch {
                toast.error("死循环检测设置保存失败，请重试")
              } finally {
                setGuardSaving(false)
              }
            }}
          />
          <RuntimeSwitch
            icon={AlertCircle}
            label="乱码检测"
            checked={garbledEnabled}
            disabled={guardSaving || runtimeDisabled}
            onCheckedChange={async (enabled) => {
              setGuardSaving(true)
              try {
                setGarbledEnabled(await window.electron.setGarbledGuardEnabled(enabled))
              } catch {
                toast.error("乱码检测设置保存失败，请重试")
              } finally {
                setGuardSaving(false)
              }
            }}
          />
          <RuntimeSwitch
            icon={ScanSearch}
            label="使用决策模型复核"
            description={
              localDetection
                ? "复核本地检测发现的可疑输出，减少误判。"
                : "请先开启死循环检测或乱码检测。"
            }
            checked={hasDecisionModel && localDetection && decisionFeatures.streamReview}
            disabled={decisionsDisabled || guardSaving || !localDetection}
            onCheckedChange={(checked) => handleDecisionFeaturesChange("streamReview", checked)}
          />
          <RuntimeSwitch
            icon={PlayCircle}
            label="任务提前停止检测"
            description="由决策模型识别已承诺但未执行的操作，尝试继续任务。"
            checked={hasDecisionModel && decisionFeatures.turnCompletion}
            disabled={decisionsDisabled}
            onCheckedChange={(checked) => handleDecisionFeaturesChange("turnCompletion", checked)}
          />
        </section>

        <section className="overflow-hidden rounded-xl border border-border/70 bg-muted/20">
          <div className="flex items-center justify-between gap-3 border-b border-border/60 bg-muted/35 px-5 py-3">
            <h2 className="text-sm font-semibold text-foreground">决策模型调用</h2>
            <Button
              variant="link"
              size="sm"
              className="h-7 gap-1 px-0"
              onClick={() => setDecisionDialogOpen(true)}
            >
              {decisionModel ? "管理模型" : "配置模型"}
              <ArrowUpRight className="size-3.5" />
            </Button>
          </div>
          <div className="flex items-center justify-between gap-4 border-b border-border/60 px-5 py-5 text-sm">
            <div className="flex shrink-0 items-center gap-3 font-medium">
              <SettingRowIcon icon={Cpu} />
              当前模型
            </div>
            <span className="truncate text-muted-foreground" title={decisionModel?.model}>
              {decisionModel === undefined
                ? "正在加载…"
                : !decisionModel
                  ? "尚未启用决策模型"
                  : decisionModel.hasApiKey
                    ? decisionModel.name
                    : "缺少 API 密钥"}
            </span>
          </div>
          <RuntimeSwitch
            icon={Bot}
            label="允许智能体调用决策模型"
            checked={hasDecisionModel && decisionFeatures.tool}
            disabled={decisionsDisabled}
            onCheckedChange={(checked) => handleDecisionFeaturesChange("tool", checked)}
          />
          <RuntimeSwitch
            icon={Webhook}
            label="允许钩子调用决策模型"
            checked={hasDecisionModel && decisionFeatures.hooks}
            disabled={decisionsDisabled}
            onCheckedChange={(checked) => handleDecisionFeaturesChange("hooks", checked)}
          />
        </section>

        {decisionDialogOpen && (
          <CustomModelDialog open initialDecisionTab onOpenChange={setDecisionDialogOpen} />
        )}

        <ModelRetryPanel />

        <section
          id="git-change-notice-settings"
          className="overflow-hidden rounded-xl border border-border/70 bg-muted/20"
        >
          <div className="border-b border-border/60 bg-muted/35 px-5 py-4">
            <h2 className="text-sm font-semibold text-foreground">Git</h2>
          </div>
          <div className="flex flex-col gap-4 px-5 py-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3 sm:pr-8">
              <SettingRowIcon icon={AlertCircle} />
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">Git 变更提示</div>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  检测到会话中有 Git 文件变更时，在会话顶部显示提示条。默认开启，关闭后将不再提示。
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2.5">
              <span className="text-xs text-muted-foreground">
                {gitChangeNoticeEnabled ? "已开启" : "已关闭"}
              </span>
              <Switch
                checked={gitChangeNoticeEnabled}
                onCheckedChange={handleGitChangeNoticeChange}
                aria-label="Git 变更提示"
              />
            </div>
          </div>
        </section>

        <section className="overflow-hidden rounded-xl border border-border/70 bg-muted/20">
          <div className="border-b border-border/60 bg-muted/35 px-5 py-4">
            <h2 className="text-sm font-semibold text-foreground">Worktree</h2>
          </div>
          <div className="flex flex-col gap-4 px-5 py-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3 sm:pr-8">
              <SettingRowIcon icon={TimerReset} />
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">Git 操作等待时间</div>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  控制创建、合并和保存 Worktree 时，单次最多等待多久，不限制 Agent 的运行时长。默认
                  {WORKFLOW_WORKTREE_TIMEOUT_MINUTES_DEFAULT}
                  分钟；大型项目可适当调高。修改后对后续操作生效。
                </p>
              </div>
            </div>
            <div className="flex w-full shrink-0 items-center gap-2 sm:w-[250px]">
              <div className="relative min-w-0 flex-1">
                <Input
                  type="number"
                  min={WORKFLOW_WORKTREE_TIMEOUT_MINUTES_MIN}
                  max={WORKFLOW_WORKTREE_TIMEOUT_MINUTES_MAX}
                  step={1}
                  value={worktreeTimeoutDraft}
                  disabled={runtimeSettingsLoading || worktreeTimeoutSaving}
                  aria-label="Worktree Git 操作等待时间（分钟）"
                  className="pr-12"
                  onChange={(event) => {
                    setWorktreeTimeoutDraft(event.target.value)
                    setWorktreeSettingsError(null)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void handleWorktreeTimeoutSave()
                  }}
                />
                <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-muted-foreground">
                  分钟
                </span>
              </div>
              <Button
                type="button"
                variant="outline"
                disabled={
                  runtimeSettingsLoading ||
                  worktreeTimeoutSaving ||
                  worktreeTimeoutDraft === String(worktreeTimeoutMinutes ?? "")
                }
                onClick={() => void handleWorktreeTimeoutSave()}
              >
                {worktreeTimeoutSaving ? <Loader2 className="size-4 animate-spin" /> : "保存"}
              </Button>
            </div>
          </div>
          <div className="flex flex-col gap-4 border-t border-border/60 px-5 py-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3 sm:pr-8">
              <SettingRowIcon icon={Trash2} />
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">删除等待时间</div>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  删除独立工作区时，单次最多等待多久。默认
                  {WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_DEFAULT}
                  分钟；大型项目或 Windows 环境可适当调高。
                </p>
              </div>
            </div>
            <div className="flex w-full shrink-0 items-center gap-2 sm:w-[250px]">
              <div className="relative min-w-0 flex-1">
                <Input
                  type="number"
                  min={WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_MIN}
                  max={WORKFLOW_WORKTREE_REMOVE_TIMEOUT_MINUTES_MAX}
                  step={1}
                  value={worktreeRemoveTimeoutDraft}
                  disabled={runtimeSettingsLoading || worktreeRemoveTimeoutSaving}
                  aria-label="Worktree 删除等待时间（分钟）"
                  className="pr-12"
                  onChange={(event) => {
                    setWorktreeRemoveTimeoutDraft(event.target.value)
                    setWorktreeSettingsError(null)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void handleWorktreeRemoveTimeoutSave()
                  }}
                />
                <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-muted-foreground">
                  分钟
                </span>
              </div>
              <Button
                type="button"
                variant="outline"
                disabled={
                  runtimeSettingsLoading ||
                  worktreeRemoveTimeoutSaving ||
                  worktreeRemoveTimeoutDraft === String(worktreeRemoveTimeoutMinutes ?? "")
                }
                onClick={() => void handleWorktreeRemoveTimeoutSave()}
              >
                {worktreeRemoveTimeoutSaving ? <Loader2 className="size-4 animate-spin" /> : "保存"}
              </Button>
            </div>
          </div>
          {worktreeSettingsError && (
            <div className="flex items-center justify-between gap-3 border-t border-status-critical/25 bg-status-critical/5 px-5 py-3 text-xs text-status-critical">
              <span>{worktreeSettingsError}</span>
              {!runtimeSettingsLoading &&
                (worktreeTimeoutMinutes === null || worktreeRemoveTimeoutMinutes === null) && (
                  <Button variant="outline" size="sm" className="h-7" onClick={loadRuntimeSettings}>
                    重试
                  </Button>
                )}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
