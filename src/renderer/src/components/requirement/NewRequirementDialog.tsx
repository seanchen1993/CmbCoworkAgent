import type { RequirementDomainSelection } from "@/api/leanstar-requirements"
import { useEffect, useMemo, useRef, useState } from "react"
import {
  AlignLeft,
  ArrowRight,
  Brain,
  Building2,
  Check,
  ChevronsUpDown,
  FileText,
  History,
  Lightbulb,
  Link,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  Upload
} from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { isSkillDisabled } from "@/lib/skill-ids"
import {
  updateRequirementSettings,
  useRequirementProductStore
} from "@/lib/requirement-product-store"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import { createRequirementWithSkills, readRequirementSkillCatalog, type RequirementSkillStatus } from "./requirement-creation"
import { fromPersistedRequirement, type RequirementRecord } from "./requirement-data"
import { MAX_REQUIREMENT_DRAFT_BYTES } from "../../../../shared/file-attachment"
import { displayRequirementSystemName, useRequirementStore } from "./requirement-store"
import {
  getRequirementSessionCapabilities,
  isRequirementSkillOrChild,
  REQUIREMENT_BOUND_SKILLS
} from "./requirement-session-capabilities"
import type { DesignSystemInfo } from "../design/types"
import type { SkillMetadata } from "../../types"
import {
  getSkillDisplayLabel,
  getSourceLabel
} from "../../features/slash-commands/skill-display-label"
import { RequirementWorkDirPicker } from "./RequirementWorkDirPicker"
import {
  RequirementBackgroundMaterialsField,
  type RequirementBackgroundMaterialsFieldHandle
} from "./RequirementBackgroundMaterialsField"
import { RequirementFileDropzone } from "./RequirementFileDropzone"

export type UploadSource = "file" | "text" | "link"

type BrowserControlState = "loading" | "enabled" | "disabled" | "restart-required" | "error"

function BrowserControlTag({
  state,
  restarting,
  onEnableAndRestart,
  onRestart
}: {
  state: BrowserControlState
  restarting: boolean
  onEnableAndRestart: () => void
  onRestart: () => void
}): React.JSX.Element {
  if (state === "restart-required") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-200 dark:border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
        <Check className="size-3" />
        内置浏览器已帮你开启，需重启
        <button
          type="button"
          className="ml-0.5 inline-flex items-center gap-1 rounded-full bg-amber-600 px-2 py-0.5 text-primary-foreground hover:bg-amber-700 disabled:opacity-60"
          disabled={restarting}
          onClick={onRestart}
        >
          {restarting ? (
            <Loader2 className="size-3 animate-spin" />
          ) : (
            <RefreshCw className="size-3" />
          )}
          重启 App
        </button>
      </span>
    )
  }

  if (state === "disabled" || state === "error") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-200 dark:border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
        {state === "error" ? "内置浏览器开启失败" : "内置浏览器未开启"}
        <button
          type="button"
          className="ml-0.5 inline-flex items-center gap-1 rounded-full bg-amber-600 px-2 py-0.5 text-primary-foreground hover:bg-amber-700 disabled:opacity-60"
          disabled={restarting}
          onClick={onEnableAndRestart}
        >
          {restarting ? (
            <Loader2 className="size-3 animate-spin" />
          ) : (
            <RefreshCw className="size-3" />
          )}
          开启并重启 App
        </button>
      </span>
    )
  }

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium",
        state === "enabled"
          ? "border-emerald-200 dark:border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
          : "border-border bg-muted/40 text-muted-foreground"
      )}
    >
      {state === "enabled" ? (
        <Check className="size-3" />
      ) : state === "loading" ? (
        <Loader2 className="size-3 animate-spin" />
      ) : null}
      {state === "enabled" ? "内置浏览器已开启" : "正在检测内置浏览器"}
    </span>
  )
}

function getRequirementTitleFromFileName(fileName: string): string {
  return fileName.replace(/\.[^.]+$/, "").trim() || "新需求草稿"
}

export function NewRequirementDialog({
  open,
  onOpenChange,
  system,
  domainSelection,
  onChangeSystem,
  onClearSystem,
  initialSource = "file",
  onStartConversation
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  system: DesignSystemInfo | null
  domainSelection?: RequirementDomainSelection
  onChangeSystem: () => void
  onClearSystem: () => void
  initialSource?: UploadSource
  onStartConversation: (
    requirement: RequirementRecord,
    options?: { autoGeneratePrd?: boolean; decideWithoutQuestions?: boolean }
  ) => void | Promise<void>
}): React.JSX.Element {
  const [advancedOpen, setAdvancedOpen] = useState<boolean | null>(null)
  const advancedOpened = advancedOpen !== null
  const [source, setSource] = useState<UploadSource>(initialSource)
  const [file, setFile] = useState<File | null>(null)
  const [attachments, setAttachments] = useState<File[]>([])
  const [backgroundUrls, setBackgroundUrls] = useState<string[]>([])
  const [title, setTitle] = useState("")
  const [url, setUrl] = useState("")
  const [initialDescription, setInitialDescription] = useState("")
  const [decideWithoutQuestions, setDecideWithoutQuestions] = useState(false)
  const [workDir, setWorkDir] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [preparingSkill, setPreparingSkill] = useState(false)
  const [skillStatuses, setSkillStatuses] = useState<Record<string, RequirementSkillStatus>>({})
  const [availableSkills, setAvailableSkills] = useState<SkillMetadata[]>([])
  const [selectedSkillPaths, setSelectedSkillPaths] = useState<string[]>([])
  const [skillInstructions, setSkillInstructions] = useState("")
  const lastSelectedSkillNames = useRequirementProductStore(
    (state) => state.settings.lastSelectedSkillNames
  )
  const [skillSelectOpen, setSkillSelectOpen] = useState(false)
  const [skillQuery, setSkillQuery] = useState("")
  const [browserControlState, setBrowserControlState] = useState<BrowserControlState>("loading")
  const [restartingApp, setRestartingApp] = useState(false)
  const backgroundMaterialsRef = useRef<RequirementBackgroundMaterialsFieldHandle>(null)
  const lastAutoFilledTitleRef = useRef("")

  useEffect(() => {
    let cancelled = false
    void window.api.requirements
      .getWorkDir()
      .then((lastWorkDir) => {
        if (!cancelled) setWorkDir(lastWorkDir)
      })
      .catch(() => {
        if (!cancelled) setWorkDir(null)
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!open || !advancedOpened) return
    let cancelled = false
    void readRequirementSkillCatalog()
      .then(({ localSkills, pluginSkills, disabledSkillIds }) => {
        if (cancelled) return
        setAvailableSkills(
          [...localSkills, ...pluginSkills].filter((skill) => !isSkillDisabled(skill, disabledSkillIds))
        )
        setSkillStatuses((current) => ({
          ...Object.fromEntries(
            REQUIREMENT_BOUND_SKILLS.map((boundSkill) => {
              const installed = localSkills.find(
                (skill) => skill.name.trim().toLowerCase() === boundSkill.id.trim().toLowerCase()
              )
              return [
                boundSkill.id,
                installed ? { phase: "installed", version: installed.version } : { phase: "absent" }
              ]
            })
          ),
          ...current
        }))
      })
      .catch((error) => console.warn("[Requirement] 读取本地技能状态失败：", error))
    return () => {
      cancelled = true
    }
  }, [open, advancedOpened])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setBrowserControlState("loading")
    window.api.browser
      .getCdpConfig()
      .then((config) => (config.enabled ? ("enabled" as const) : ("disabled" as const)))
      .then((state) => {
        if (!cancelled) setBrowserControlState(state)
      })
      .catch((error) => {
        console.error("[Requirement] 读取内置浏览器配置失败：", error)
        if (!cancelled) {
          setBrowserControlState("error")
          toast.error("读取内置浏览器配置失败")
        }
      })
    return () => {
      cancelled = true
    }
  }, [open])

  const enableBrowserControlAndRestart = (): void => {
    setRestartingApp(true)
    void window.api.browser
      .saveCdpConfig({ enabled: true })
      .then(() => {
        setBrowserControlState("restart-required")
        return window.api.app.restart()
      })
      .catch((error) => {
        console.error("[Requirement] 开启内置浏览器并重启应用失败：", error)
        setRestartingApp(false)
        setBrowserControlState("error")
        toast.error("开启内置浏览器并重启应用失败，请重试")
      })
  }

  const restartApp = (): void => {
    setRestartingApp(true)
    void window.api.app.restart().catch((error) => {
      console.error("[Requirement] 重启应用失败：", error)
      setRestartingApp(false)
      toast.error("重启应用失败，请稍后手动重启")
    })
  }

  const browserControlTag = (
    <BrowserControlTag
      state={browserControlState}
      restarting={restartingApp}
      onEnableAndRestart={enableBrowserControlAndRestart}
      onRestart={restartApp}
    />
  )

  const updateSkillStatus = (skillId: string, status: RequirementSkillStatus): void => {
    setSkillStatuses((current) => ({ ...current, [skillId]: status }))
  }

  const updateFile = (nextFile: File | null): void => {
    if (nextFile && !nextFile.name.toLocaleLowerCase().endsWith(".docx")) {
      toast.error("仅支持 .docx 格式的需求草稿")
      return
    }
    if (nextFile && nextFile.size > MAX_REQUIREMENT_DRAFT_BYTES) {
      toast.error("需求草稿超过 5MB 限制")
      return
    }
    setFile(nextFile)
    const nextAutoFilledTitle = nextFile ? getRequirementTitleFromFileName(nextFile.name) : ""
    setTitle((currentTitle) => {
      const trimmedTitle = currentTitle.trim()
      if (!trimmedTitle || trimmedTitle === lastAutoFilledTitleRef.current) {
        return nextAutoFilledTitle
      }
      return currentTitle
    })
    lastAutoFilledTitleRef.current = nextAutoFilledTitle
  }

  const handleConfirm = async (): Promise<void> => {
    if (source === "file" && !file) {
      toast.error("请先选择需求草稿文件")
      return
    }
    if (source === "link" && !url.trim()) {
      toast.error("请填写需求链接")
      return
    }
    if (source === "text" && !initialDescription.trim()) {
      toast.error("请简要描述需求")
      return
    }
    if (!workDir) {
      toast.error("请先选择需求工作目录")
      return
    }
    const normalizedTitle = title.trim()
    if (!normalizedTitle) {
      toast.error("请填写需求名称")
      return
    }
    const normalizedUrl = url.trim()
    const sourceName = source === "file" ? file?.name || "新需求草稿.docx" : null
    const pendingBackgroundUrls = backgroundMaterialsRef.current?.getUrlsForSubmit()
    if (pendingBackgroundUrls === null) return
    const submittedBackgroundUrls = pendingBackgroundUrls ?? backgroundUrls

    setSaving(true)
    try {
      setPreparingSkill(true)
      const sourceBytes = source === "file" && file ? await file.arrayBuffer() : undefined
      const attachmentPayload = await Promise.all(
        attachments.map(async (attachment) => ({
          fileName: attachment.name,
          bytes: await attachment.arrayBuffer()
        }))
      )
      const sourcePayload =
        source === "file"
          ? {
              fileName: sourceName || "新需求草稿.docx",
              bytes: sourceBytes,
              attachments: attachmentPayload,
              backgroundUrls: submittedBackgroundUrls
            }
          : source === "link"
            ? {
                fileName: "",
                url: normalizedUrl,
                attachments: attachmentPayload,
                backgroundUrls: submittedBackgroundUrls
              }
            : {
                fileName: "",
                initialDescription: initialDescription.trim(),
                attachments: attachmentPayload,
                backgroundUrls: submittedBackgroundUrls
              }
      const selectedSystem = system ?? useRequirementStore.getState().addCustomSystem("未分类需求")
      const selectedDomain = system ? domainSelection : undefined
      const { requirement: persistedRequirement, installedSkills } =
        await createRequirementWithSkills(
          {
            systemId: selectedSystem.id,
            domainSelection: selectedDomain,
            title: normalizedTitle,
            workDir,
            source: {
              type: source,
              ...sourcePayload,
              skillInstructions: skillInstructions.trim()
            }
          },
          {
            selectedSkillPaths,
            onSkillStatusChange: updateSkillStatus
          }
        )
      setPreparingSkill(false)

      updateRequirementSettings((current) => ({
        ...current,
        lastSelectedSkillNames: installedSkills
          .filter((skill) => selectedSkillPaths.includes(skill.path))
          .map((skill) => skill.name)
      }))

      const requirement = fromPersistedRequirement(
        persistedRequirement,
        selectedDomain?.epicRequirementTitle || selectedDomain?.epicRequirementCode || displayRequirementSystemName(selectedSystem)
      )
      onOpenChange(false)
      // Every new requirement starts with a visible workbench prompt. For a
      // text requirement, use the prompt to begin discovery from the user's
      // initial description; uploaded/link sources additionally point to `source/`.
      await onStartConversation(requirement, { autoGeneratePrd: true, decideWithoutQuestions })
    } catch (error) {
      setPreparingSkill(false)
      setSkillStatuses((current) =>
        Object.fromEntries(
          Object.entries(current).map(([skillId, status]) => [
            skillId,
            status.phase === "installing"
              ? { phase: "failed", action: "install" }
              : status.phase === "updating"
                ? { phase: "failed", action: "update" }
                : status
          ])
        )
      )
      toast.error(error instanceof Error ? error.message : "保存需求草稿失败")
    } finally {
      setSaving(false)
    }
  }

  const isTopic = system && domainSelection && domainSelection.domain.type !== "DIGITAL_PRODUCT"
  const systemLabel = !system ? "暂未绑定系统" : isTopic
    ? domainSelection.epicRequirementTitle || domainSelection.epicRequirementCode
    : `${displayRequirementSystemName(system)} · ${system.id}`

  const selectableSkills = useMemo(() => {
    const defaultSkillNames = getRequirementSessionCapabilities().skills
    const defaultSkillPaths = availableSkills
      .filter((skill) => defaultSkillNames.includes(skill.name))
      .map((skill) => skill.path)
    return availableSkills.filter(
      (skill) => !defaultSkillPaths.some((path) => isRequirementSkillOrChild(skill.path, path))
    )
  }, [availableSkills])
  const lastSelectedSkillSummary = lastSelectedSkillNames.join("、")

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !saving && onOpenChange(nextOpen)}>
      <DialogContent
        onPointerDownOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => event.preventDefault()}
        className={cn(
          "flex max-h-[calc(100vh-2rem)] flex-col gap-0 overflow-visible p-0",
          advancedOpen ? "sm:max-w-[1100px]" : "sm:max-w-[640px]"
        )}
      >
        <DialogHeader>
          <div className="px-6 pt-5">
            <DialogTitle>
              {`新增需求 · ${source === "file" ? "文件" : source === "text" ? "文本" : "链接"}`}
            </DialogTitle>
            <DialogDescription className="mt-1.5">
              完善需求来源与背景信息后，开始需求沟通。
            </DialogDescription>
          </div>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-5 pt-4">
          <div className={cn("grid gap-5", advancedOpen && "lg:grid-cols-[minmax(0,1fr)_3rem_minmax(0,1fr)]")}>
            <div className="min-w-0 space-y-4">
              <RequirementWorkDirPicker
                workDir={workDir}
                onWorkDirChange={setWorkDir}
                disabled={saving}
              />

              <h3 className="text-sm font-semibold text-foreground">添加需求草稿（核心）</h3>
              <div className="flex w-full rounded-lg border border-border bg-background-interactive p-1">
                {[
                  { id: "file" as const, label: "文件", icon: FileText },
                  { id: "text" as const, label: "文本", icon: AlignLeft },
                  { id: "link" as const, label: "链接", icon: Link }
                ].map((item) => {
                  const Icon = item.icon
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setSource(item.id)}
                      className={cn(
                        "flex h-8 min-w-0 flex-1 items-center justify-center gap-2 rounded-md px-3 text-sm font-semibold transition-colors",
                        source === item.id
                          ? "bg-background-elevated text-primary ring-1 ring-border"
                          : "text-muted-foreground hover:bg-background-elevated/60 hover:text-foreground"
                      )}
                    >
                      <Icon className="size-4 shrink-0" aria-hidden="true" />
                      {item.label}
                    </button>
                  )
                })}
              </div>

              {source === "file" ? (
                <div className="space-y-3">
                  <RequirementFileDropzone
                    className="min-h-32 px-4 py-4"
                    accept=".docx"
                    disabled={saving}
                    onFilesSelected={(files) => updateFile(files[0] ?? null)}
                  >
                    <Upload className="mb-2 size-6 text-primary" />
                    <span className="text-sm font-semibold text-foreground">
                      {file ? file.name : "拖拽文件到此处，或点击上传"}
                    </span>
                    <span className="mt-1 text-xs text-muted-foreground">
                      仅支持 .docx 格式 · 请将旧版 .doc 文件另存为 .docx 后上传
                    </span>
                    {file ? (
                      <span className="mt-3 flex w-full items-center gap-2 rounded-lg border border-border bg-background-secondary px-3 py-2 text-left">
                        <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-amber-500/10 text-amber-700 dark:text-amber-300">
                          <FileText className="size-3.5" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[12px] font-semibold text-foreground">
                            {file.name}
                          </span>
                          <span className="mt-0.5 block text-[11px] text-muted-foreground">
                            {Math.ceil(file.size / 1024)} KB · 草稿已就绪
                          </span>
                        </span>
                      </span>
                    ) : null}
                  </RequirementFileDropzone>
                </div>
              ) : source === "link" ? (
                <div className="rounded-xl border-[1.5px] border-border bg-background-elevated p-5">
                  <div className="mb-2 flex flex-wrap items-center gap-2">
                    <label
                      className="text-sm font-semibold text-foreground"
                      htmlFor="requirement-link"
                    >
                      粘贴需求链接
                    </label>
                    {browserControlTag}
                  </div>
                  <div className="relative">
                    <Link className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-primary" />
                    <Input
                      id="requirement-link"
                      value={url}
                      onChange={(event) => setUrl(event.target.value)}
                      placeholder="https://docs.example.com/prd/..."
                      className="h-10 bg-background-elevated pl-9"
                    />
                  </div>
                  {(browserControlState === "disabled" ||
                    browserControlState === "error" ||
                    browserControlState === "restart-required") && (
                    <p className="mt-2 text-xs font-medium leading-5 text-amber-700 dark:text-amber-300">
                      粘贴链接功能需要内置浏览器。请开启并重启 App 后再使用。
                    </p>
                  )}
                  <p className="mt-3 text-sm leading-5 text-muted-foreground">
                    支持 WPS、Wiki 等链接，链接信息会一起归档。
                  </p>
                </div>
              ) : (
                <div className="rounded-xl border-[1.5px] border-primary/25 bg-background-elevated p-5">
                  <label
                    className="mb-2 block text-sm font-semibold text-foreground"
                    htmlFor="requirement-initial-description"
                  >
                    简要描述需求
                  </label>
                  <textarea
                    id="requirement-initial-description"
                    value={initialDescription}
                    onChange={(event) => setInitialDescription(event.target.value)}
                    placeholder="例如：为柜员增加批量导入客户资料的能力，并在失败时展示原因。"
                    className="min-h-32 w-full resize-y rounded-md border border-input bg-background-elevated px-3 py-2 text-sm shadow-sm outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    disabled={saving}
                  />
                  <p className="mt-3 text-sm leading-5 text-muted-foreground">
                    这段说明会作为首条消息主动发送到需求会话，用于开始澄清和整理。
                  </p>
                </div>
              )}
              <div className="rounded-xl border-[1.5px] border-border bg-background-elevated p-5">
                <label
                  className="mb-2 block text-sm font-semibold text-foreground"
                  htmlFor="requirement-title"
                >
                  需求名称
                </label>
                <Input
                  id="requirement-title"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder={
                    source === "file"
                      ? "上传文件后会自动回填，也可手动输入"
                      : "例如：支付流程优化需求"
                  }
                  className="h-10 bg-background-elevated"
                  disabled={saving}
                />
              </div>
              <Button
                type="button"
                variant="outline"
                className="h-10 w-full justify-between border-primary/40 bg-primary/10 font-semibold text-primary hover:bg-primary/15 hover:text-primary"
                aria-expanded={Boolean(advancedOpen)}
                aria-controls="requirement-advanced-config"
                disabled={saving}
                onClick={() => setAdvancedOpen((value) => !value)}
              >
                <span className="min-w-0 truncate">
                  {advancedOpen ? "收起高级配置" : "高级配置"}
                  <span className="ml-1 text-xs font-normal">（系统、背景资料、技能及提示词等）</span>
                </span>
                <ArrowRight className={cn("size-4 shrink-0", advancedOpen && "rotate-180")} aria-hidden />
              </Button>
            </div>

            {advancedOpen && (
              <>
                <div
                  className="relative hidden min-h-full items-center justify-center lg:flex"
                  aria-hidden="true"
                >
                  <span className="h-full w-[2px] rounded-full bg-gradient-to-b from-transparent via-primary/70 to-transparent shadow-[0_0_10px_rgba(196,134,84,0.3)]" />
                  <span className="absolute size-2.5 rotate-45 rounded-[2px] border border-primary/80 bg-primary ring-4 ring-background shadow-[0_0_10px_rgba(196,134,84,0.5)]" />
                </div>

                <div
                  className="h-[2px] rounded-full bg-gradient-to-r from-transparent via-primary/70 to-transparent shadow-[0_0_8px_rgba(196,134,84,0.25)] lg:hidden"
                  aria-hidden="true"
                />
              </>
            )}

            <div id="requirement-advanced-config" hidden={!advancedOpen} className="min-w-0 space-y-4">
              <div className="rounded-xl border-[1.5px] border-primary/30 bg-background-elevated p-4">
                <div className="flex items-center gap-3">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                    <Building2 className="size-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-medium text-muted-foreground">{isTopic ? "专题（选填）" : "系统（选填）"}</div>
                    <div className="max-w-[320px] truncate text-sm font-semibold text-foreground" title={systemLabel}>
                      {systemLabel}
                    </div>
                  </div>
                  {system && (
                    <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onClearSystem}>清除</Button>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={saving}
                    onClick={onChangeSystem}
                  >
                    {system ? "切换系统" : "选择系统"}
                  </Button>
                </div>
              </div>

              <RequirementBackgroundMaterialsField
                ref={backgroundMaterialsRef}
                files={attachments}
                urls={backgroundUrls}
                disabled={saving}
                browserControlTag={browserControlTag}
                onFilesChange={setAttachments}
                onUrlsChange={setBackgroundUrls}
              />
              <div className="space-y-4">
                <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-border bg-background-elevated p-4 text-sm">
                  <input
                    type="checkbox"
                    checked={decideWithoutQuestions}
                    onChange={(event) => setDecideWithoutQuestions(event.target.checked)}
                    disabled={saving}
                    className="mt-0.5 size-4 accent-primary"
                  />
                  <span>
                    <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                      由 AI 帮我做决定
                      <Brain className="size-3.5 text-primary" aria-hidden="true" />
                      <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium leading-none text-amber-700 dark:text-amber-300">
                        不建议
                      </span>
                    </span>
                    <span className="mt-1 block text-xs text-muted-foreground">
                      AI 会跳过提问，自己决定需求细节并生成文档。它可能理解错你的需求，写出错误的内容，请谨慎选择。
                    </span>
                  </span>
                </label>
                <section className="rounded-xl border-[1.5px] border-border bg-background-elevated p-4">
                  <div className="mb-3 flex items-center gap-2">
                    <Sparkles className="size-4 text-primary" />
                    <h3 className="text-sm font-semibold text-foreground">已绑定技能</h3>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {REQUIREMENT_BOUND_SKILLS.map((skill) => {
                      const Icon = skill.icon
                      const status = skillStatuses[skill.id]
                      return (
                        <div
                          key={skill.id}
                          className="inline-flex items-center gap-2 rounded-lg border border-border bg-background-elevated px-2.5 py-2 text-sm font-semibold text-foreground"
                        >
                          <span className="flex size-6 items-center justify-center rounded-md bg-primary/10 text-primary">
                            <Icon className="size-3.5" />
                          </span>
                          {skill.label}
                          {status?.phase === "installing" || status?.phase === "updating" ? (
                            <span className="ml-1 inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
                              <Loader2 className="size-3.5 animate-spin" />
                              {status.phase === "installing" ? "安装中" : "更新中"}
                            </span>
                          ) : status?.phase === "installed" ? (
                            <span className="ml-1 inline-flex items-center gap-1 text-xs font-medium text-emerald-600">
                              <Check className="size-4" aria-hidden="true" />
                              {status.version}
                            </span>
                          ) : status?.phase === "failed" ? (
                            <span className="ml-1 text-xs font-medium text-destructive">
                              {status.action === "install" ? "安装失败" : "更新失败"}
                            </span>
                          ) : null}
                        </div>
                      )
                    })}
                    <span className="text-[12px] text-muted-foreground">
                      自动安装最新版本，无需你手动操作
                    </span>
                  </div>
                  <div className="mt-3 border-t border-border pt-3">
                    <div className="mb-2 text-sm font-medium">选择要在当前需求中额外开启的技能（选填）</div>
                    <Popover
                      open={skillSelectOpen}
                      onOpenChange={(nextOpen) => {
                        setSkillSelectOpen(nextOpen)
                        if (!nextOpen) setSkillQuery("")
                      }}
                    >
                      <PopoverTrigger asChild>
                        <button
                          type="button"
                          role="combobox"
                          aria-expanded={skillSelectOpen}
                          aria-label="选择需求技能"
                          className="flex h-10 w-full items-center gap-2 rounded-md border border-input bg-background-elevated px-3 text-left text-sm shadow-sm outline-none transition-colors hover:bg-muted/30 focus-visible:ring-1 focus-visible:ring-ring"
                        >
                          <span
                            className={cn(
                              "min-w-0 flex-1 truncate",
                              selectedSkillPaths.length === 0 && "text-muted-foreground"
                            )}
                          >
                            {selectedSkillPaths.length > 0
                              ? selectableSkills
                                  .filter((skill) => selectedSkillPaths.includes(skill.path))
                                  .map((skill) => skill.name)
                                  .join("、")
                              : "请选择技能"}
                          </span>
                          <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" />
                        </button>
                      </PopoverTrigger>
                      <PopoverContent
                        align="start"
                        sideOffset={6}
                        collisionPadding={12}
                        className="z-[60] flex max-h-[var(--radix-popover-content-available-height)] w-[var(--radix-popover-trigger-width)] flex-col overflow-hidden p-0"
                      >
                        <div className="relative border-b border-border p-2">
                          <Search className="pointer-events-none absolute left-4 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                          <Input
                            value={skillQuery}
                            onChange={(event) => setSkillQuery(event.target.value)}
                            placeholder="搜索技能"
                            aria-label="搜索技能"
                            className="h-9 bg-background-elevated pl-8"
                            autoFocus
                          />
                        </div>
                        {lastSelectedSkillNames.length ? (
                          <div className="border-b border-border p-2">
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => {
                                setSelectedSkillPaths(
                                  selectableSkills
                                    .filter((skill) => lastSelectedSkillNames.includes(skill.name))
                                    .map((skill) => skill.path)
                                )
                                setSkillSelectOpen(false)
                              }}
                              className="flex w-full cursor-pointer items-center gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-left text-sm text-primary transition-colors hover:border-primary/60 hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              <History className="size-4 shrink-0" />
                              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                                <span className="font-semibold">使用上次选择</span>
                                <span
                                  className="truncate text-xs text-muted-foreground"
                                  title={lastSelectedSkillSummary}
                                >
                                  {lastSelectedSkillSummary}
                                </span>
                              </span>
                              <ArrowRight className="size-4 shrink-0" />
                            </button>
                          </div>
                        ) : null}
                        <div
                          role="listbox"
                          aria-multiselectable="true"
                          className="min-h-0 max-h-64 flex-1 overscroll-contain overflow-y-auto p-1.5"
                        >
                          {selectableSkills
                            .filter((skill) =>
                              [skill.name, skill.description].some((value) =>
                                value
                                  .toLocaleLowerCase()
                                  .includes(skillQuery.trim().toLocaleLowerCase())
                              )
                            )
                            .map((skill) => {
                              const selected = selectedSkillPaths.includes(skill.path)
                              const sourceLabel = getSourceLabel(skill)
                              return (
                                <button
                                  key={skill.path}
                                  type="button"
                                  role="option"
                                  aria-selected={selected}
                                  onClick={() =>
                                    setSelectedSkillPaths((current) =>
                                      selected
                                        ? current.filter((path) => path !== skill.path)
                                        : [...current, skill.path]
                                    )
                                  }
                                  className={cn(
                                    "flex w-full items-start gap-3 px-4 py-2 text-left transition-colors focus-visible:outline-none border-b",
                                    selected ? "bg-muted" : "hover:bg-muted/60"
                                  )}
                                >
                                  <span className="flex min-w-0 flex-1 flex-col">
                                    <span className="flex min-w-0 items-center gap-3">
                                      <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                                        {getSkillDisplayLabel(skill.name)}
                                      </span>
                                      {(skill.pluginName || skill.pluginId) && (
                                        <span className="shrink-0 rounded-sm border border-sky-200 bg-sky-50 px-1 py-px text-[9px] font-medium leading-3 text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300">
                                          Plugin
                                        </span>
                                      )}
                                      <span
                                        className="max-w-[10rem] shrink-0 truncate text-xs text-muted-foreground/60"
                                        title={sourceLabel}
                                      >
                                        {sourceLabel}
                                      </span>
                                    </span>
                                    <span
                                      className="truncate text-xs text-muted-foreground"
                                      title={skill.description}
                                    >
                                      {skill.description}
                                    </span>
                                  </span>
                                  <Check
                                    className={cn(
                                      "mt-0.5 size-4 shrink-0 text-primary",
                                      !selected && "invisible"
                                    )}
                                  />
                                </button>
                              )
                            })}
                        </div>
                      </PopoverContent>
                    </Popover>
                    <div className="mt-3 space-y-2">
                      <label
                        htmlFor="requirement-skill-instructions"
                        className="block text-sm font-medium"
                      >
                        补充提示词（选填）
                      </label>
                      <textarea
                        id="requirement-skill-instructions"
                        value={skillInstructions}
                        onChange={(event) => setSkillInstructions(event.target.value)}
                        placeholder="说明希望 AI 如何使用所选技能"
                        rows={3}
                        className="flex w-full resize-y rounded-md border border-input bg-background-elevated px-3 py-2 text-sm shadow-sm outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
                      />
                      <p className="flex items-start gap-1.5 text-xs leading-5 text-muted-foreground">
                        <Lightbulb className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden="true" />
                        <span>示例：先用「业务知识库」技能查阅产品规则和术语，再结合这些资料分析需求。</span>
                      </p>
                    </div>
                  </div>
                </section>
              </div>
            </div>
          </div>
        </div>
        <DialogFooter className="border-t border-border bg-background-secondary px-6 py-3">
          <span className="mr-auto text-[12px] text-muted-foreground">
            {source === "file"
              ? "草稿与后续 PRD 会归档到已选需求工作目录"
              : source === "link"
                ? "链接快照与后续 PRD 会归档到已选需求工作目录"
                : "会话内容与后续 PRD 会归档到已选需求工作目录"}
          </span>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            取消
          </Button>
          <Button type="button" onClick={() => void handleConfirm()} disabled={saving}>
            {saving ? <Loader2 className="size-4 animate-spin" /> : null}
            {preparingSkill
              ? "正在准备技能..."
              : source === "file"
                ? "上传并开始沟通"
                : source === "link"
                  ? "保存并开始沟通"
                  : "创建并开始沟通"}
            {!saving ? <ArrowRight className="size-4" /> : null}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
