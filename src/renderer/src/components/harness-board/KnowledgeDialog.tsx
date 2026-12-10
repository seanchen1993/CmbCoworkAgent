import type { KnowledgeBaseListItem } from "../../../../shared/knowledge-base-types"
import { KnowledgeDepositionTarget } from "./KnowledgeDepositionTarget"
import React, { useState, useCallback, useEffect, useRef } from "react"
import { Check, Eye, EyeOff, Loader2, Plus, RotateCcw, Trash2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter
} from "@/components/ui/dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select"
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { toast } from "sonner"
import { cn } from "@/lib/utils"
import { cleanIpcError } from "@/lib/harness-ipc-error"
import { isImeComposing } from "./harness-ime-input"
import type { HarnessDeployUnitSearchItem, HarnessPipelineLabelItem } from "@/types"
import {
  DEPLOY_UNIT_SEARCH_MIN_CHARS,
  MAX_KNOWLEDGE_DIALOG_ROWS,
  applyDeployUnitInputChange,
  applyDeployUnitSelection,
  createEmptyDeployUnitRow,
  generateKnowledgeDialogContent,
  hasRowContent,
  isKnowledgeDialogDirty,
  maskLeanToken,
  validateKnowledgeDialogForm,
  type DeployUnitRowState,
  type KnowledgeDialogFieldName,
  type KnowledgeDialogValidationIssue
} from "./knowledge-dialog-utils"

interface KnowledgeDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSubmit: (content: string, targetId?: string) => void
  projectNumber: string
  leanToken: string
  knowledgeBases: KnowledgeBaseListItem[]
  knowledgeBaseIds: string[]
}

type StepStatus = "done" | "active" | "locked"

interface RowRequestTokens {
  deployUnit: number
  pipeline: number
  label: number
}

function StepBadge({ step, status }: { step: number; status: StepStatus }): React.JSX.Element {
  return (
    <span
      className={cn(
        "inline-flex h-5 min-w-5 items-center justify-center gap-0.5 rounded px-1.5 text-[11px] font-semibold transition-colors",
        status === "done" && "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
        status === "active" && "bg-primary/15 text-primary",
        status === "locked" && "bg-muted text-muted-foreground"
      )}
    >
      {status === "done" && <Check className="size-3" />}
      Step{step}
    </span>
  )
}

function renderLabelOption(label: HarnessPipelineLabelItem): React.JSX.Element {
  const isSuccess = label.status === "SUCCESS"
  const statusText = isSuccess ? "成功" : label.status
  const tagColor = isSuccess
    ? "bg-emerald-500/15 text-emerald-600 border-emerald-500/30"
    : "bg-muted text-muted-foreground border-border"
  return (
    <SelectItem
      key={label.label}
      value={label.label}
      className="mb-1.5 focus:bg-accent/10 focus:text-foreground [&>span]:min-w-0 [&>span]:flex-1"
    >
      <div className="min-w-0">
        <div className="truncate font-mono text-xs">{label.label}</div>
        <div className="mt-0.5 flex items-center justify-between gap-3">
          <span className="truncate text-xs text-muted-foreground">
            {label.triggerUser}（{label.startDate}）
          </span>
          <span
            className={`inline-flex shrink-0 items-center rounded-sm border px-1.5 py-0.5 text-[10px] font-semibold ${tagColor}`}
          >
            {statusText}
          </span>
        </div>
      </div>
    </SelectItem>
  )
}

export function KnowledgeDialog({
  open,
  onOpenChange,
  onSubmit,
  projectNumber,
  leanToken,
  knowledgeBases,
  knowledgeBaseIds
}: KnowledgeDialogProps): React.JSX.Element {
  const rowIdSeqRef = useRef(1)
  const createRowId = useCallback((): string => {
    const next = rowIdSeqRef.current
    rowIdSeqRef.current += 1
    return `deploy-row-${next}`
  }, [])

  const [rows, setRows] = useState<DeployUnitRowState[]>(() => [
    createEmptyDeployUnitRow("deploy-row-0")
  ])
  const [targetId, setTargetId] = useState("")
  const [showToken, setShowToken] = useState(false)
  const [validationIssue, setValidationIssue] = useState<KnowledgeDialogValidationIssue | null>(
    null
  )
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const scrollAreaRef = useRef<HTMLDivElement>(null)
  const targetTriggerRef = useRef<HTMLButtonElement>(null)
  const fieldRefs = useRef<Map<string, HTMLElement>>(new Map())
  const deployUnitWrapperRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const deployUnitListRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const composingRowIdRef = useRef<string | null>(null)
  const requestTokensRef = useRef<Map<string, RowRequestTokens>>(new Map())

  const isDirty = isKnowledgeDialogDirty(rows, targetId)

  const getFieldKey = (rowId: string, field: KnowledgeDialogFieldName): string =>
    `${rowId}:${field}`

  const setFieldRef =
    (rowId: string, field: KnowledgeDialogFieldName) =>
    (el: HTMLElement | null): void => {
      const key = getFieldKey(rowId, field)
      if (el) {
        fieldRefs.current.set(key, el)
      } else {
        fieldRefs.current.delete(key)
      }
    }

  const bumpRowToken = useCallback((rowId: string, channel: keyof RowRequestTokens): number => {
    const current = requestTokensRef.current.get(rowId) ?? {
      deployUnit: 0,
      pipeline: 0,
      label: 0
    }
    const nextValue = current[channel] + 1
    requestTokensRef.current.set(rowId, {
      ...current,
      [channel]: nextValue
    })
    return nextValue
  }, [])

  const isLatestRowToken = useCallback(
    (rowId: string, channel: keyof RowRequestTokens, token: number): boolean => {
      const current = requestTokensRef.current.get(rowId)
      return current?.[channel] === token
    },
    []
  )

  const invalidateRowRequests = useCallback(
    (rowId: string, channels: Array<keyof RowRequestTokens>): void => {
      channels.forEach((channel) => {
        bumpRowToken(rowId, channel)
      })
    },
    [bumpRowToken]
  )

  const updateRowById = useCallback(
    (rowId: string, updater: (row: DeployUnitRowState) => DeployUnitRowState): void => {
      setRows((prev) => prev.map((row) => (row.id === rowId ? updater(row) : row)))
    },
    []
  )

  const clearErrorForField = useCallback(
    (rowId?: string, field?: KnowledgeDialogFieldName, isTarget?: boolean): void => {
      setSubmitError(null)
      setValidationIssue((prev) => {
        if (!prev) return null
        if (isTarget && prev.kind === "target") return null
        if (
          prev.kind === "row" &&
          (!rowId || (prev.rowId === rowId && (!field || prev.field === field)))
        ) {
          return null
        }
        return prev
      })
    },
    []
  )

  useEffect(() => {
    if (!open) {
      requestTokensRef.current.clear()
      composingRowIdRef.current = null
      setRows([createEmptyDeployUnitRow(createRowId())])
      setTargetId("")
      setShowToken(false)
      setValidationIssue(null)
      setSubmitError(null)
      setSubmitting(false)
    }
  }, [open, createRowId])

  const fetchDeployUnits = useCallback(
    async (rowId: string, keyword: string): Promise<void> => {
      const trimmed = keyword.trim()
      const token = bumpRowToken(rowId, "deployUnit")

      if (!trimmed) {
        updateRowById(rowId, (row) => ({
          ...row,
          deployUnits: [],
          deployUnitHasMore: false,
          deployUnitSearched: false,
          loadingDeployUnits: false,
          deployUnitError: null,
          deployUnitActiveIndex: -1
        }))
        return
      }

      updateRowById(rowId, (row) => ({
        ...row,
        loadingDeployUnits: true,
        deployUnitError: null,
        deployUnitPopoverOpen: true,
        deployUnitActiveIndex: -1
      }))

      try {
        console.log(`[KnowledgeDialog] [searchDeployUnits] input: ${JSON.stringify({ keyword })}`)
        const result = await window.api.harnessBoard.searchDeployUnits({ keyword })
        console.log(`[KnowledgeDialog] [searchDeployUnits] response: ${JSON.stringify(result)}`)
        if (!isLatestRowToken(rowId, "deployUnit", token)) return
        const units = result.deployUnits || []
        updateRowById(rowId, (row) => ({
          ...row,
          deployUnits: units,
          deployUnitHasMore: Boolean(result.hasMore),
          deployUnitSearched: true,
          deployUnitError: null,
          deployUnitActiveIndex: -1
        }))
      } catch (e) {
        console.error("[KnowledgeDialog] Failed to fetch deploy units:", e)
        if (!isLatestRowToken(rowId, "deployUnit", token)) return
        updateRowById(rowId, (row) => ({
          ...row,
          deployUnits: [],
          deployUnitHasMore: false,
          deployUnitSearched: true,
          deployUnitError: cleanIpcError(e) || "查询失败",
          deployUnitActiveIndex: -1
        }))
      } finally {
        if (isLatestRowToken(rowId, "deployUnit", token)) {
          updateRowById(rowId, (row) => ({
            ...row,
            loadingDeployUnits: false
          }))
        }
      }
    },
    [bumpRowToken, isLatestRowToken, updateRowById]
  )

  const fetchPipelines = useCallback(
    async (rowId: string, deployUnit: string): Promise<void> => {
      const token = bumpRowToken(rowId, "pipeline")
      if (!deployUnit) {
        updateRowById(rowId, (row) => ({
          ...row,
          pipelines: [],
          loadingPipelines: false,
          pipelineError: null
        }))
        return
      }

      updateRowById(rowId, (row) => ({
        ...row,
        loadingPipelines: true,
        pipelineError: null
      }))

      try {
        const queryInput = {
          deployUnit,
          env: "UAT",
          orgId: "",
          pageNumber: 1,
          pageSize: 20,
          pipelineTerm: "",
          productTerm: ""
        }
        console.log(`[KnowledgeDialog] [queryPipelines] input: ${JSON.stringify(queryInput)}`)
        const result = await window.api.harnessBoard.queryPipelines(queryInput)
        console.log(`[KnowledgeDialog] [queryPipelines] response: ${JSON.stringify(result)}`)
        if (!isLatestRowToken(rowId, "pipeline", token)) return
        updateRowById(rowId, (row) => ({
          ...row,
          pipelines: result.pipelines || [],
          pipelineError: null
        }))
      } catch (e) {
        const message = cleanIpcError(e) || "查询流水线失败"
        console.error("[KnowledgeDialog] Failed to fetch pipelines:", e)
        if (!isLatestRowToken(rowId, "pipeline", token)) return
        toast.error(message)
        updateRowById(rowId, (row) => ({
          ...row,
          pipelines: [],
          pipelineError: message
        }))
      } finally {
        if (isLatestRowToken(rowId, "pipeline", token)) {
          updateRowById(rowId, (row) => ({
            ...row,
            loadingPipelines: false
          }))
        }
      }
    },
    [bumpRowToken, isLatestRowToken, updateRowById]
  )

  const fetchLabels = useCallback(
    async (rowId: string, pipelineName: string): Promise<void> => {
      const token = bumpRowToken(rowId, "label")
      if (!pipelineName) {
        updateRowById(rowId, (row) => ({
          ...row,
          labels: [],
          loadingLabels: false,
          labelError: null
        }))
        return
      }

      updateRowById(rowId, (row) => ({
        ...row,
        loadingLabels: true,
        labelError: null
      }))

      try {
        const queryInput = { pipelineName }
        console.log(`[KnowledgeDialog] [queryPipelineLabels] input: ${JSON.stringify(queryInput)}`)
        const result = await window.api.harnessBoard.queryPipelineLabels(queryInput)
        console.log(`[KnowledgeDialog] [queryPipelineLabels] response: ${JSON.stringify(result)}`)
        if (!isLatestRowToken(rowId, "label", token)) return
        updateRowById(rowId, (row) => ({
          ...row,
          labels: result.labels || [],
          labelError: null
        }))
      } catch (e) {
        const message = cleanIpcError(e) || "查询Label失败"
        console.error("[KnowledgeDialog] Failed to fetch labels:", e)
        if (!isLatestRowToken(rowId, "label", token)) return
        toast.error(message)
        updateRowById(rowId, (row) => ({
          ...row,
          labels: [],
          labelError: message
        }))
      } finally {
        if (isLatestRowToken(rowId, "label", token)) {
          updateRowById(rowId, (row) => ({
            ...row,
            loadingLabels: false
          }))
        }
      }
    },
    [bumpRowToken, isLatestRowToken, updateRowById]
  )

  const triggerDeployUnitSearch = useCallback(
    (row: DeployUnitRowState): void => {
      const keyword = row.deployUnitSearch
      if (keyword.trim().length < DEPLOY_UNIT_SEARCH_MIN_CHARS) {
        updateRowById(row.id, (curr) => ({
          ...curr,
          deployUnitPopoverOpen: true,
          deployUnitError: null
        }))
        return
      }
      void fetchDeployUnits(row.id, keyword)
    },
    [fetchDeployUnits, updateRowById]
  )

  const handleDeployUnitSearchChange = (row: DeployUnitRowState, value: string): void => {
    clearErrorForField(row.id, "deployUnit")
    const didClearSelection = Boolean(row.deployUnit && value !== row.deployUnit)
    updateRowById(row.id, (curr) => applyDeployUnitInputChange(curr, value).nextRow)
    if (didClearSelection) {
      invalidateRowRequests(row.id, ["deployUnit", "pipeline", "label"])
    } else {
      invalidateRowRequests(row.id, ["deployUnit"])
    }
  }

  const handleDeployUnitSelect = (
    row: DeployUnitRowState,
    unit: HarnessDeployUnitSearchItem
  ): void => {
    clearErrorForField(row.id, "deployUnit")
    const selectionChanged = row.deployUnit !== unit.deployUnit
    updateRowById(row.id, (curr) => applyDeployUnitSelection(curr, unit).nextRow)

    if (selectionChanged) {
      invalidateRowRequests(row.id, ["pipeline", "label"])
      void fetchPipelines(row.id, unit.deployUnit)
    }
  }

  const handleDeployUnitClear = (rowId: string): void => {
    clearErrorForField(rowId, "deployUnit")
    invalidateRowRequests(rowId, ["deployUnit", "pipeline", "label"])
    updateRowById(rowId, (row) => createEmptyDeployUnitRow(row.id))
    requestAnimationFrame(() => {
      const inputEl = fieldRefs.current.get(getFieldKey(rowId, "deployUnit"))
      inputEl?.focus()
    })
  }

  const openCachedDeployUnitsIfAvailable = (row: DeployUnitRowState): void => {
    if (row.deployUnitPopoverOpen) return
    if (row.deployUnits.length > 0 || row.deployUnitError) {
      updateRowById(row.id, (curr) => ({
        ...curr,
        deployUnitPopoverOpen: true,
        deployUnitActiveIndex: -1
      }))
    }
  }

  const scrollActiveDeployUnitIntoView = (rowId: string, nextIndex: number): void => {
    requestAnimationFrame(() => {
      const container = deployUnitListRefs.current.get(rowId)
      const option = container?.querySelector<HTMLElement>(`[data-option-index="${nextIndex}"]`)
      option?.scrollIntoView({ block: "nearest" })
    })
  }

  const handleDeployUnitSearchKeyDown = (
    row: DeployUnitRowState,
    event: React.KeyboardEvent<HTMLInputElement>
  ): void => {
    if (isImeComposing(composingRowIdRef.current === row.id, event.nativeEvent)) return

    if (event.key === "Escape") {
      if (row.deployUnitPopoverOpen) {
        event.preventDefault()
        event.stopPropagation()
        updateRowById(row.id, (curr) => ({
          ...curr,
          deployUnitPopoverOpen: false,
          deployUnitActiveIndex: -1
        }))
      }
      return
    }

    if (event.key === "ArrowDown") {
      if (row.deployUnits.length > 0) {
        event.preventDefault()
        const nextIndex = !row.deployUnitPopoverOpen
          ? Math.max(
              0,
              row.deployUnits.findIndex((item) => item.deployUnit === row.deployUnit)
            )
          : (row.deployUnitActiveIndex + 1) % row.deployUnits.length
        updateRowById(row.id, (curr) => ({
          ...curr,
          deployUnitPopoverOpen: true,
          deployUnitActiveIndex: nextIndex
        }))
        scrollActiveDeployUnitIntoView(row.id, nextIndex)
      }
      return
    }

    if (event.key === "ArrowUp") {
      if (row.deployUnitPopoverOpen && row.deployUnits.length > 0) {
        event.preventDefault()
        const nextIndex =
          row.deployUnitActiveIndex <= 0
            ? row.deployUnits.length - 1
            : row.deployUnitActiveIndex - 1
        updateRowById(row.id, (curr) => ({
          ...curr,
          deployUnitActiveIndex: nextIndex
        }))
        scrollActiveDeployUnitIntoView(row.id, nextIndex)
      }
      return
    }

    if (event.key === "Enter") {
      event.preventDefault()
      if (
        row.deployUnitPopoverOpen &&
        row.deployUnitActiveIndex >= 0 &&
        row.deployUnits[row.deployUnitActiveIndex]
      ) {
        handleDeployUnitSelect(row, row.deployUnits[row.deployUnitActiveIndex])
        return
      }
      triggerDeployUnitSearch(row)
    }
  }

  const handlePipelineSelect = (rowId: string, value: string): void => {
    clearErrorForField(rowId, "pipeline")
    invalidateRowRequests(rowId, ["label"])
    updateRowById(rowId, (row) => {
      const pipeline = row.pipelines.find((p) => p.pipeline === value)
      return {
        ...row,
        pipeline: value,
        pipelineAlias: pipeline?.pipelineAlias || "",
        baseLabel: "",
        targetLabel: "",
        labels: [],
        loadingLabels: false,
        labelError: null
      }
    })
    void fetchLabels(rowId, value)
  }

  const handleBaseLabelSelect = (rowId: string, value: string): void => {
    clearErrorForField(rowId, "baseLabel")
    updateRowById(rowId, (row) => ({
      ...row,
      baseLabel: value
    }))
  }

  const handleTargetLabelSelect = (rowId: string, value: string): void => {
    clearErrorForField(rowId, "targetLabel")
    updateRowById(rowId, (row) => ({
      ...row,
      targetLabel: value
    }))
  }

  const addRow = (): void => {
    if (rows.length >= MAX_KNOWLEDGE_DIALOG_ROWS) return
    const nextId = createRowId()
    setRows((prev) => [...prev, createEmptyDeployUnitRow(nextId)])
    clearErrorForField()

    requestAnimationFrame(() => {
      const viewport = scrollAreaRef.current?.querySelector<HTMLDivElement>(
        "[data-radix-scroll-area-viewport]"
      )
      if (viewport) {
        viewport.scrollTop = viewport.scrollHeight
      }
      fieldRefs.current.get(getFieldKey(nextId, "deployUnit"))?.focus()
    })
  }

  const resetRow = (rowId: string): void => {
    invalidateRowRequests(rowId, ["deployUnit", "pipeline", "label"])
    updateRowById(rowId, (row) => createEmptyDeployUnitRow(row.id))
    clearErrorForField(rowId)
  }

  const removeRow = (rowId: string): void => {
    if (rows.length <= 1) return
    invalidateRowRequests(rowId, ["deployUnit", "pipeline", "label"])
    requestTokensRef.current.delete(rowId)
    setRows((prev) => prev.filter((row) => row.id !== rowId))
    clearErrorForField(rowId)
  }

  const focusValidationIssue = (issue: KnowledgeDialogValidationIssue): void => {
    requestAnimationFrame(() => {
      const el =
        issue.kind === "target"
          ? targetTriggerRef.current
          : fieldRefs.current.get(getFieldKey(issue.rowId, issue.field))
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" })
        el.focus()
      }
    })
  }

  const handleSubmit = async (): Promise<void> => {
    const issue = validateKnowledgeDialogForm(rows, knowledgeBaseIds, targetId)
    if (issue) {
      setValidationIssue(issue)
      setSubmitError(null)
      focusValidationIssue(issue)
      return
    }

    setValidationIssue(null)
    setSubmitError(null)
    setSubmitting(true)

    try {
      const content = generateKnowledgeDialogContent(projectNumber, leanToken, rows)
      onSubmit(content, knowledgeBaseIds.length === 1 ? knowledgeBaseIds[0] : targetId)
      onOpenChange(false)
    } catch (e) {
      setSubmitError(cleanIpcError(e) || "提交失败")
    } finally {
      setSubmitting(false)
    }
  }

  const handleDialogClose = (openState: boolean): void => {
    if (!submitting) {
      onOpenChange(openState)
    }
  }

  const activeErrorMessage = validationIssue?.message ?? submitError

  return (
    <Dialog open={open} onOpenChange={handleDialogClose}>
      <DialogContent
        className="z-[60] max-h-[90vh] overflow-hidden sm:max-w-4xl"
        onPointerDownOutside={(event) => {
          if (isDirty) event.preventDefault()
        }}
        onInteractOutside={(event) => {
          if (isDirty) event.preventDefault()
        }}
      >
        <DialogHeader>
          <DialogTitle>系统约束沉淀</DialogTitle>
        </DialogHeader>

        {/* 紧凑只读上下文信息条（节省垂直空间并对 Token 默认脱敏） */}
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1.5 rounded-md border border-border/70 bg-muted/40 px-3 py-2 text-xs">
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 text-muted-foreground">项目编号</span>
            <span className="truncate font-mono font-medium text-foreground">
              {projectNumber || "-"}
            </span>
          </div>
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 text-muted-foreground">精益平台token</span>
            <span className="max-w-[260px] truncate font-mono text-foreground">
              {showToken ? leanToken || "-" : maskLeanToken(leanToken)}
            </span>
            {leanToken.trim() && (
              <button
                type="button"
                aria-label={showToken ? "隐藏精益平台token" : "显示精益平台token"}
                title={showToken ? "隐藏token" : "显示完整token"}
                onClick={() => setShowToken((prev) => !prev)}
                className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                {showToken ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
              </button>
            )}
          </div>
        </div>

        {knowledgeBaseIds.length > 1 && (
          <KnowledgeDepositionTarget
            items={knowledgeBaseIds.flatMap((id) =>
              knowledgeBases.filter((item) => item.idKey === id && item.knowledgeType === 0)
            )}
            value={targetId}
            disabled={submitting}
            ariaInvalid={validationIssue?.kind === "target"}
            triggerRef={targetTriggerRef}
            onChange={(value) => {
              setTargetId(value)
              clearErrorForField(undefined, undefined, true)
            }}
          />
        )}

        <ScrollArea ref={scrollAreaRef} className="max-h-[56vh] pr-3">
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-foreground">发布单元列表</h3>
              <span className="text-xs text-muted-foreground">
                已添加 {rows.length} / {MAX_KNOWLEDGE_DIALOG_ROWS} 行
              </span>
            </div>

            <div className="space-y-3">
              {rows.map((row, index) => {
                const rowHasContent = hasRowContent(row)
                const isFieldInvalid = (field: KnowledgeDialogFieldName): boolean =>
                  validationIssue?.kind === "row" &&
                  validationIssue.rowId === row.id &&
                  validationIssue.field === field
                const hasUnconfirmedSearch =
                  !row.deployUnit &&
                  row.deployUnitSearch.trim().length > 0 &&
                  !row.deployUnitPopoverOpen &&
                  !row.loadingDeployUnits

                const step1Status: StepStatus = row.deployUnit ? "done" : "active"
                const step2Status: StepStatus = row.pipeline
                  ? "done"
                  : row.deployUnit
                    ? "active"
                    : "locked"
                const step3Status: StepStatus = row.baseLabel
                  ? "done"
                  : row.pipeline
                    ? "active"
                    : "locked"
                const step4Status: StepStatus = row.targetLabel
                  ? "done"
                  : row.pipeline
                    ? "active"
                    : "locked"

                return (
                  <div
                    key={row.id}
                    className="space-y-3 rounded-md border border-border p-4 transition-colors"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="shrink-0 text-xs font-medium text-muted-foreground">
                          第 {index + 1} 行
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {rows.length === 1 ? (
                          rowHasContent && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              title="清空本行"
                              aria-label="清空本行"
                              onClick={() => resetRow(row.id)}
                              disabled={submitting}
                              className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                            >
                              <RotateCcw className="mr-1 size-3.5" />
                              清空
                            </Button>
                          )
                        ) : (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            title="删除此行"
                            aria-label={`删除第${index + 1}行`}
                            onClick={() => removeRow(row.id)}
                            disabled={submitting}
                            className="h-7 w-7 p-0 text-muted-foreground hover:text-destructive"
                          >
                            <Trash2 className="size-4" />
                          </Button>
                        )}
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-3">
                      {/* Row 1: Step1 + Step2 */}
                      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                        <div className="space-y-1.5">
                          <label className="flex items-center gap-2 text-sm font-medium text-foreground">
                            <span className="inline-flex items-center gap-1.5">
                              <StepBadge step={1} status={step1Status} />
                              <span>发布单元</span>
                            </span>
                            <span className="text-destructive">*</span>
                            <span className="text-xs font-normal text-muted-foreground">
                              Enter查询，区分大小写
                            </span>
                          </label>
                          <Popover
                            modal={false}
                            open={row.deployUnitPopoverOpen}
                            onOpenChange={(nextOpen) => {
                              updateRowById(row.id, (curr) => ({
                                ...curr,
                                deployUnitPopoverOpen: nextOpen,
                                deployUnitActiveIndex: nextOpen ? curr.deployUnitActiveIndex : -1
                              }))
                            }}
                          >
                            <PopoverAnchor asChild>
                              <div
                                ref={(el) => {
                                  if (el) {
                                    deployUnitWrapperRefs.current.set(row.id, el)
                                  } else {
                                    deployUnitWrapperRefs.current.delete(row.id)
                                  }
                                }}
                                className="relative"
                              >
                                <Input
                                  ref={setFieldRef(row.id, "deployUnit")}
                                  value={row.deployUnitSearch}
                                  onCompositionStart={() => {
                                    composingRowIdRef.current = row.id
                                  }}
                                  onCompositionEnd={() => {
                                    if (composingRowIdRef.current === row.id) {
                                      composingRowIdRef.current = null
                                    }
                                  }}
                                  onChange={(e) =>
                                    handleDeployUnitSearchChange(row, e.target.value)
                                  }
                                  onFocus={() => openCachedDeployUnitsIfAvailable(row)}
                                  onClick={() => openCachedDeployUnitsIfAvailable(row)}
                                  onKeyDown={(e) => handleDeployUnitSearchKeyDown(row, e)}
                                  placeholder="请输入关键字后按 Enter 查询"
                                  disabled={submitting}
                                  aria-invalid={isFieldInvalid("deployUnit") ? true : undefined}
                                  aria-autocomplete="list"
                                  className={cn(
                                    "h-9",
                                    (row.deployUnitSearch || row.loadingDeployUnits) && "pr-8",
                                    row.deployUnit && "font-mono",
                                    isFieldInvalid("deployUnit") &&
                                      "border-destructive focus-visible:ring-destructive"
                                  )}
                                />
                                {row.loadingDeployUnits ? (
                                  <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground">
                                    <Loader2 className="size-3.5 animate-spin" />
                                  </span>
                                ) : (
                                  row.deployUnitSearch &&
                                  !submitting && (
                                    <button
                                      type="button"
                                      aria-label="清除发布单元"
                                      title="清除"
                                      className="absolute right-1.5 top-1/2 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                                      onMouseDown={(e) => {
                                        e.preventDefault()
                                        handleDeployUnitClear(row.id)
                                      }}
                                    >
                                      <X className="size-3.5" />
                                    </button>
                                  )
                                )}
                              </div>
                            </PopoverAnchor>
                            <PopoverContent
                              align="start"
                              sideOffset={4}
                              onOpenAutoFocus={(event) => event.preventDefault()}
                              onEscapeKeyDown={(event) => event.stopPropagation()}
                              onInteractOutside={(event) => {
                                const target = event.target as Node | null
                                const wrapper = deployUnitWrapperRefs.current.get(row.id)
                                if (target && wrapper?.contains(target)) {
                                  event.preventDefault()
                                }
                              }}
                              className="z-[70] w-[var(--radix-popover-trigger-width)] p-1"
                            >
                              <div className="text-sm">
                                {row.deployUnitSearch.trim().length <
                                DEPLOY_UNIT_SEARCH_MIN_CHARS ? (
                                  <div className="px-3 py-2 text-xs text-muted-foreground">
                                    输入至少 {DEPLOY_UNIT_SEARCH_MIN_CHARS} 个字符后按 Enter 查询
                                  </div>
                                ) : row.loadingDeployUnits ? (
                                  <div className="flex items-center gap-2 px-3 py-2 text-muted-foreground">
                                    <Loader2 className="size-3.5 animate-spin" />
                                    <span className="text-xs">查询中...</span>
                                  </div>
                                ) : row.deployUnitError ? (
                                  <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-destructive">
                                    <span className="min-w-0 truncate">{row.deployUnitError}</span>
                                    <button
                                      type="button"
                                      className="shrink-0 font-medium underline underline-offset-2"
                                      onMouseDown={(e) => e.preventDefault()}
                                      onClick={() => triggerDeployUnitSearch(row)}
                                    >
                                      重试
                                    </button>
                                  </div>
                                ) : row.deployUnits.length === 0 ? (
                                  <div className="px-3 py-2 text-xs text-muted-foreground">
                                    {row.deployUnitSearched
                                      ? "未找到匹配的发布单元（注意区分大小写）"
                                      : "按 Enter 开始查询"}
                                  </div>
                                ) : (
                                  <>
                                    <div
                                      ref={(el) => {
                                        if (el) {
                                          deployUnitListRefs.current.set(row.id, el)
                                        } else {
                                          deployUnitListRefs.current.delete(row.id)
                                        }
                                      }}
                                      onWheel={(e) => e.stopPropagation()}
                                      onMouseLeave={() => {
                                        updateRowById(row.id, (curr) =>
                                          curr.deployUnitActiveIndex === -1
                                            ? curr
                                            : { ...curr, deployUnitActiveIndex: -1 }
                                        )
                                      }}
                                      className="max-h-60 overflow-y-auto overscroll-y-contain"
                                    >
                                      {row.deployUnits.map((unit, unitIndex) => {
                                        const isSelected = unit.deployUnit === row.deployUnit
                                        const isActive = unitIndex === row.deployUnitActiveIndex
                                        return (
                                          <button
                                            key={unit.deployUnit}
                                            data-option-index={unitIndex}
                                            type="button"
                                            className={cn(
                                              "flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm px-2.5 py-1.5 text-left text-sm transition-colors",
                                              isActive
                                                ? "bg-accent text-accent-foreground"
                                                : isSelected
                                                  ? "bg-primary/5 text-foreground hover:bg-accent hover:text-accent-foreground"
                                                  : "hover:bg-accent hover:text-accent-foreground"
                                            )}
                                            onMouseEnter={() => {
                                              updateRowById(row.id, (curr) => ({
                                                ...curr,
                                                deployUnitActiveIndex: unitIndex
                                              }))
                                            }}
                                            onMouseDown={(e) => e.preventDefault()}
                                            onClick={() => handleDeployUnitSelect(row, unit)}
                                          >
                                            <div className="min-w-0 flex-1">
                                              <div className="truncate font-mono text-xs font-medium">
                                                {unit.deployUnit}
                                              </div>
                                              {unit.deployUnitName && (
                                                <div className="truncate text-xs text-muted-foreground">
                                                  {unit.deployUnitName}
                                                </div>
                                              )}
                                            </div>
                                            {isSelected && (
                                              <Check className="size-3.5 shrink-0 text-primary" />
                                            )}
                                          </button>
                                        )
                                      })}
                                    </div>
                                    {row.deployUnitHasMore && (
                                      <div className="mt-1 border-t border-border px-2.5 py-1.5 text-[11px] text-muted-foreground">
                                        仅显示部分结果，请输入更精确的关键字
                                      </div>
                                    )}
                                  </>
                                )}
                              </div>
                            </PopoverContent>
                          </Popover>
                          {hasUnconfirmedSearch && (
                            <p className="text-[11px] text-amber-600 dark:text-amber-400">
                              尚未选择发布单元，请按 Enter 查询并选择
                            </p>
                          )}
                        </div>

                        <div className="space-y-1.5">
                          <label className="flex items-center justify-between gap-2 text-sm font-medium text-foreground">
                            <span className="inline-flex items-center gap-1.5">
                              <StepBadge step={2} status={step2Status} />
                              <span>流水线</span>
                              <span className="text-destructive">*</span>
                            </span>
                            {row.pipelineError && row.deployUnit && !row.loadingPipelines && (
                              <button
                                type="button"
                                className="text-xs font-normal text-destructive underline underline-offset-2"
                                onClick={() => void fetchPipelines(row.id, row.deployUnit)}
                              >
                                查询失败，重试
                              </button>
                            )}
                          </label>
                          <Select
                            value={row.pipeline}
                            onValueChange={(value) => handlePipelineSelect(row.id, value)}
                            disabled={submitting || !row.deployUnit || row.loadingPipelines}
                          >
                            <SelectTrigger
                              ref={setFieldRef(row.id, "pipeline")}
                              aria-invalid={isFieldInvalid("pipeline") ? true : undefined}
                              className={cn(
                                "h-9",
                                isFieldInvalid("pipeline") &&
                                  "border-destructive focus:ring-destructive"
                              )}
                            >
                              {row.loadingPipelines ? (
                                <span className="flex items-center gap-2 text-muted-foreground">
                                  <Loader2 className="size-3.5 animate-spin" />
                                  <span>加载流水线中...</span>
                                </span>
                              ) : (
                                <SelectValue
                                  placeholder={
                                    !row.deployUnit ? "请先选择发布单元" : "请选择流水线"
                                  }
                                />
                              )}
                            </SelectTrigger>
                            <SelectContent className="z-[70]">
                              {row.loadingPipelines ? (
                                <div className="flex items-center gap-2 px-2 py-3 text-muted-foreground">
                                  <Loader2 className="size-4 animate-spin" />
                                  <span className="text-sm">加载中...</span>
                                </div>
                              ) : row.pipelineError ? (
                                <div className="flex items-center justify-between gap-2 px-2 py-3 text-sm text-destructive">
                                  <span className="truncate">{row.pipelineError}</span>
                                  <button
                                    type="button"
                                    className="shrink-0 text-xs font-medium underline"
                                    onClick={() => void fetchPipelines(row.id, row.deployUnit)}
                                  >
                                    重试
                                  </button>
                                </div>
                              ) : row.pipelines.length === 0 ? (
                                <div className="px-2 py-3 text-sm text-muted-foreground">
                                  当前发布单元下暂无可用流水线
                                </div>
                              ) : (
                                row.pipelines.map((p) => (
                                  <SelectItem key={p.pipeline} value={p.pipeline}>
                                    {p.pipelineAlias
                                      ? `${p.pipelineAlias} (${p.pipeline})`
                                      : p.pipeline}
                                  </SelectItem>
                                ))
                              )}
                            </SelectContent>
                          </Select>
                        </div>
                      </div>

                      {/* Row 2: Step3 + Step4 */}
                      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                        <div className="space-y-1.5">
                          <label className="flex items-center justify-between gap-2 text-sm font-medium text-foreground">
                            <span className="inline-flex items-center gap-1.5">
                              <StepBadge step={3} status={step3Status} />
                              <span>基础Label</span>
                              <span className="text-destructive">*</span>
                            </span>
                            {row.labelError && row.pipeline && !row.loadingLabels && (
                              <button
                                type="button"
                                className="text-xs font-normal text-destructive underline underline-offset-2"
                                onClick={() => void fetchLabels(row.id, row.pipeline)}
                              >
                                查询失败，重试
                              </button>
                            )}
                          </label>
                          <Select
                            value={row.baseLabel}
                            onValueChange={(value) => handleBaseLabelSelect(row.id, value)}
                            disabled={submitting || !row.pipeline || row.loadingLabels}
                          >
                            <SelectTrigger
                              ref={setFieldRef(row.id, "baseLabel")}
                              aria-invalid={isFieldInvalid("baseLabel") ? true : undefined}
                              className={cn(
                                "h-9 text-left",
                                isFieldInvalid("baseLabel") &&
                                  "border-destructive focus:ring-destructive"
                              )}
                            >
                              {row.loadingLabels ? (
                                <span className="flex items-center gap-2 text-muted-foreground">
                                  <Loader2 className="size-3.5 animate-spin" />
                                  <span>加载 Label 中...</span>
                                </span>
                              ) : (
                                <SelectValue
                                  placeholder={!row.pipeline ? "请先选择流水线" : "请选择基础Label"}
                                >
                                  {row.baseLabel ? (
                                    <span className="truncate font-mono text-xs">
                                      {row.baseLabel}
                                    </span>
                                  ) : undefined}
                                </SelectValue>
                              )}
                            </SelectTrigger>
                            <SelectContent className="z-[70]">
                              {row.loadingLabels ? (
                                <div className="flex items-center gap-2 px-2 py-3 text-muted-foreground">
                                  <Loader2 className="size-4 animate-spin" />
                                  <span className="text-sm">加载中...</span>
                                </div>
                              ) : row.labelError ? (
                                <div className="flex items-center justify-between gap-2 px-2 py-3 text-sm text-destructive">
                                  <span className="truncate">{row.labelError}</span>
                                  <button
                                    type="button"
                                    className="shrink-0 text-xs font-medium underline"
                                    onClick={() => void fetchLabels(row.id, row.pipeline)}
                                  >
                                    重试
                                  </button>
                                </div>
                              ) : row.labels.length === 0 ? (
                                <div className="px-2 py-3 text-sm text-muted-foreground">
                                  当前流水线暂无可用 Label
                                </div>
                              ) : (
                                row.labels.map(renderLabelOption)
                              )}
                            </SelectContent>
                          </Select>
                        </div>

                        <div className="space-y-1.5">
                          <label className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                            <StepBadge step={4} status={step4Status} />
                            <span>目标Label</span>
                            <span className="text-destructive">*</span>
                          </label>
                          <Select
                            value={row.targetLabel}
                            onValueChange={(value) => handleTargetLabelSelect(row.id, value)}
                            disabled={submitting || !row.pipeline || row.loadingLabels}
                          >
                            <SelectTrigger
                              ref={setFieldRef(row.id, "targetLabel")}
                              aria-invalid={isFieldInvalid("targetLabel") ? true : undefined}
                              className={cn(
                                "h-9 text-left",
                                isFieldInvalid("targetLabel") &&
                                  "border-destructive focus:ring-destructive"
                              )}
                            >
                              {row.loadingLabels ? (
                                <span className="flex items-center gap-2 text-muted-foreground">
                                  <Loader2 className="size-3.5 animate-spin" />
                                  <span>加载 Label 中...</span>
                                </span>
                              ) : (
                                <SelectValue
                                  placeholder={!row.pipeline ? "请先选择流水线" : "请选择目标Label"}
                                >
                                  {row.targetLabel ? (
                                    <span className="truncate font-mono text-xs">
                                      {row.targetLabel}
                                    </span>
                                  ) : undefined}
                                </SelectValue>
                              )}
                            </SelectTrigger>
                            <SelectContent className="z-[70]">
                              {row.loadingLabels ? (
                                <div className="flex items-center gap-2 px-2 py-3 text-muted-foreground">
                                  <Loader2 className="size-4 animate-spin" />
                                  <span className="text-sm">加载中...</span>
                                </div>
                              ) : row.labelError ? (
                                <div className="flex items-center justify-between gap-2 px-2 py-3 text-sm text-destructive">
                                  <span className="truncate">{row.labelError}</span>
                                  <button
                                    type="button"
                                    className="shrink-0 text-xs font-medium underline"
                                    onClick={() => void fetchLabels(row.id, row.pipeline)}
                                  >
                                    重试
                                  </button>
                                </div>
                              ) : row.labels.length === 0 ? (
                                <div className="px-2 py-3 text-sm text-muted-foreground">
                                  当前流水线暂无可用 Label
                                </div>
                              ) : (
                                row.labels.map(renderLabelOption)
                              )}
                            </SelectContent>
                          </Select>
                        </div>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={addRow}
              disabled={submitting || rows.length >= MAX_KNOWLEDGE_DIALOG_ROWS}
              title={
                rows.length >= MAX_KNOWLEDGE_DIALOG_ROWS
                  ? `最多支持 ${MAX_KNOWLEDGE_DIALOG_ROWS} 行`
                  : undefined
              }
            >
              <Plus className="mr-1.5 size-3.5" />
              添加一行（{rows.length}/{MAX_KNOWLEDGE_DIALOG_ROWS}）
            </Button>
          </div>
        </ScrollArea>

        {activeErrorMessage && (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            {activeErrorMessage}
          </div>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={submitting}
          >
            取消
          </Button>
          <Button type="button" onClick={handleSubmit} disabled={submitting}>
            {submitting ? (
              <>
                <Loader2 className="mr-2 size-4 animate-spin" />
                生成并提交中...
              </>
            ) : (
              "生成并提交"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
