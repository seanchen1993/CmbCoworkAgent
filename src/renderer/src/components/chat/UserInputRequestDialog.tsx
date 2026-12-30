import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import {
  CheckCircle2,
  CheckSquare2,
  ChevronDown,
  ChevronUp,
  Circle,
  MessageSquareText,
  PencilLine,
  Square
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { getChatEscapeOverlay } from "@/lib/chat-pane-escape"
import { cn } from "@/lib/utils"
import { useAppStore } from "@/lib/store"
import {
  emptyUserInputDraft,
  userInputAnswers,
  type UserInputDraft,
  type UserInputDraftAnswer as DraftAnswer
} from "@/lib/user-input-answer"
import { BotQuestionInput } from "../bots/BotQuestionInput"
import type { UserInputRequest, UserInputResponse } from "@/types"

interface UserInputRequestDialogProps {
  request: UserInputRequest | null
  onSubmit: (response: UserInputResponse) => void
  onLayoutChange?: (layout: UserInputRequestDialogLayout | null) => void
  ownsEscape?: (event: KeyboardEvent) => boolean
  presentation?: "workbench" | "bot"
  useComposerForSingleAnswer?: boolean
  draft?: UserInputDraft | null
  onDraftChange?: (update: (draft: UserInputDraft) => UserInputDraft) => void
  submitting?: boolean
  submitError?: string | null
  layout?: "overlay" | "docked"
}

export interface UserInputRequestDialogLayout {
  height: number
  top: number
  bottom: number
}

function formatRemainingTime(totalSeconds: number): string {
  if (totalSeconds < 60) return `${totalSeconds} 秒`
  return `${Math.floor(totalSeconds / 60)} 分 ${totalSeconds % 60} 秒`
}

export function UserInputRequestDialog({
  request,
  onSubmit,
  onLayoutChange,
  ownsEscape,
  presentation = "workbench",
  useComposerForSingleAnswer = false,
  draft,
  onDraftChange,
  submitting = false,
  submitError = null,
  layout = "overlay"
}: UserInputRequestDialogProps): React.JSX.Element | null {
  const dialogRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const [localDraft, setLocalDraft] = useState(() => emptyUserInputDraft(request?.requestId ?? ""))
  const currentDraft = onDraftChange ? draft : localDraft
  const { answers: draftAnswers, activeIndex } =
    currentDraft?.requestId === request?.requestId && currentDraft
      ? currentDraft
      : emptyUserInputDraft(request?.requestId ?? "")
  const changeDraft = (update: (draft: UserInputDraft) => UserInputDraft): void => {
    if (!request) return
    const apply = (previous: UserInputDraft): UserInputDraft =>
      update(
        previous.requestId === request.requestId ? previous : emptyUserInputDraft(request.requestId)
      )
    if (onDraftChange) onDraftChange(apply)
    else setLocalDraft(apply)
  }
  const setDraftAnswers = (
    update:
      | Record<string, DraftAnswer>
      | ((previous: Record<string, DraftAnswer>) => Record<string, DraftAnswer>)
  ): void =>
    changeDraft((previous) => ({
      ...previous,
      answers: typeof update === "function" ? update(previous.answers) : update
    }))
  const setActiveIndex = (update: number | ((previous: number) => number)): void =>
    changeDraft((previous) => ({
      ...previous,
      activeIndex: typeof update === "function" ? update(previous.activeIndex) : update
    }))
  const [collapsed, setCollapsed] = useState(false)
  const [remainingSeconds, setRemainingSeconds] = useState<number | null>(null)
  const submittingRef = useRef(false)

  useEffect(() => {
    submittingRef.current = false
  }, [request?.requestId])

  useEffect(() => {
    if (!submitting) submittingRef.current = false
  }, [submitting])

  useEffect(() => {
    setLocalDraft(emptyUserInputDraft(request?.requestId ?? ""))
    setCollapsed(false)
  }, [request?.requestId])

  useEffect(() => {
    if (!request || presentation === "bot") return
    const node = dialogRef.current?.querySelector<HTMLElement>(
      "button:not([aria-label*='折叠']):not([aria-label*='切换']), textarea, input"
    )
    node?.focus()
  }, [request?.requestId, presentation])

  useEffect(() => {
    if (!request?.autoResolutionMs) {
      setRemainingSeconds(null)
      return
    }

    const deadline = new Date(request.createdAt).getTime() + request.autoResolutionMs
    const updateRemainingSeconds = (): void => {
      setRemainingSeconds(Math.max(0, Math.ceil((deadline - Date.now()) / 1_000)))
    }

    updateRemainingSeconds()
    const interval = window.setInterval(updateRemainingSeconds, 1_000)
    return () => window.clearInterval(interval)
  }, [request?.autoResolutionMs, request?.createdAt, request?.requestId])

  const handleIgnore = useCallback((): void => {
    if (!request || submitting || submittingRef.current) return
    submittingRef.current = true
    onSubmit({
      requestId: request.requestId,
      answers: {},
      submittedAt: new Date().toISOString(),
      ignored: true
    })
  }, [onSubmit, request, submitting])

  useEffect(() => {
    if (!request || presentation === "bot") return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        submitting ||
        submittingRef.current ||
        useAppStore.getState().showCustomizeView
      )
        return
      if (ownsEscape && !ownsEscape(event)) return
      const overlay = getChatEscapeOverlay(event)
      if (overlay && !dialogRef.current?.contains(overlay)) return
      event.preventDefault()
      handleIgnore()
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [handleIgnore, request, presentation, ownsEscape, submitting])

  useEffect(() => {
    if (!onLayoutChange || presentation === "bot") return
    if (!request) {
      onLayoutChange(null)
      return
    }

    const node = dialogRef.current
    if (!node) {
      onLayoutChange(null)
      return
    }

    let frame: number | null = null
    const updateLayout = (): void => {
      if (frame !== null) cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = null
        const rect = node.getBoundingClientRect()
        onLayoutChange({
          height: rect.height,
          top: rect.top,
          bottom: rect.bottom
        })
      })
    }

    updateLayout()
    const resizeObserver =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateLayout)
    resizeObserver?.observe(node)
    window.addEventListener("resize", updateLayout)

    return () => {
      if (frame !== null) cancelAnimationFrame(frame)
      resizeObserver?.disconnect()
      window.removeEventListener("resize", updateLayout)
    }
  }, [activeIndex, collapsed, onLayoutChange, request, presentation])

  const canSubmit = useMemo(() => {
    if (!request) return false
    return userInputAnswers(request.questions, draftAnswers, true) !== null
  }, [draftAnswers, request, presentation])

  if (!request) return null
  if (request.originalGroupSenderOnly) return (
    <p role="status" className="p-3 text-sm text-muted-foreground">
      {request.questions[0]?.question || "请发起人在原招乎群确认是否发送。"}
    </p>
  )
  const activeQuestion = request.questions[Math.min(activeIndex, request.questions.length - 1)]
  if (!activeQuestion) return null

  const activeDraft = draftAnswers[activeQuestion.id]
  const answered = request.questions.map(
    (question) => userInputAnswers([question], draftAnswers, presentation === "bot") !== null
  )
  const answeredCount = answered.filter(Boolean).length
  const firstUnansweredIndex = answered.findIndex((value) => !value)
  const isMultiple = activeQuestion.allowMultiple === true

  const updateDraft = (questionId: string, answer: DraftAnswer): void => {
    setDraftAnswers((prev) => ({ ...prev, [questionId]: answer }))
  }

  const selectOption = (questionId: string, optionIndex: number): void => {
    const current = draftAnswers[questionId]
    const question = request.questions.find((q) => q.id === questionId)
    if (question?.allowMultiple) {
      const selected = current?.type === "options" ? current.optionIndices : []
      updateDraft(questionId, {
        type: "options",
        optionIndices: selected.includes(optionIndex)
          ? selected.filter((index) => index !== optionIndex)
          : [...selected, optionIndex]
      })
      return
    }
    const answer: Extract<DraftAnswer, { type: "option" }> =
      current?.type === "option" && current.optionIndex === optionIndex
        ? current
        : { type: "option" as const, optionIndex }
    const next = { ...draftAnswers, [questionId]: answer }
    setDraftAnswers(next)
    if (presentation === "bot") {
      setActiveIndex((prev) => Math.min(request.questions.length - 1, prev + 1))
      if (!answer.additionalTextOpen) submitDraftAnswers(next)
      return
    }
    const currentIndex = request.questions.findIndex((item) => item.id === questionId)
    const nextUnanswered = request.questions.findIndex(
      (item, index) => index > currentIndex && userInputAnswers([item], next, false) === null
    )
    const wrappedUnanswered =
      nextUnanswered >= 0
        ? nextUnanswered
        : request.questions.findIndex(
            (item, index) => index <= currentIndex && userInputAnswers([item], next, false) === null
          )
    if (wrappedUnanswered >= 0) setActiveIndex(wrappedUnanswered)
  }

  const openAdditionalText = (questionId: string, optionIndex: number): void => {
    setDraftAnswers((prev) => {
      const current = prev[questionId]
      const additionalText =
        current?.type === "option" && current.optionIndex === optionIndex
          ? current.additionalText
          : undefined
      return {
        ...prev,
        [questionId]: {
          type: "option",
          optionIndex,
          additionalText,
          additionalTextOpen: true
        }
      }
    })
  }

  const updateAdditionalText = (
    questionId: string,
    optionIndex: number,
    additionalText: string
  ): void => {
    setDraftAnswers((prev) => ({
      ...prev,
      [questionId]: {
        type: "option",
        optionIndex,
        additionalText,
        additionalTextOpen: true
      }
    }))
  }

  function submitDraftAnswers(drafts: Readonly<Record<string, DraftAnswer>>): void {
    if (!request || submitting || submittingRef.current) return
    const answers = userInputAnswers(request.questions, drafts, true)
    if (!answers) return
    submittingRef.current = true
    onSubmit({
      requestId: request.requestId,
      answers,
      submittedAt: new Date().toISOString(),
      ...(request.designBinding ? { designBinding: request.designBinding } : {})
    })
  }
  const handleSubmit = (): void => submitDraftAnswers(draftAnswers)

  if (presentation === "bot")
    return (
      <BotQuestionInput
        request={request}
        activeIndex={Math.min(activeIndex, request.questions.length - 1)}
        draft={activeDraft}
        complete={canSubmit}
        useComposerForSingleAnswer={useComposerForSingleAnswer}
        remainingLabel={
          remainingSeconds === null
            ? null
            : `将在 ${formatRemainingTime(remainingSeconds)}后自动继续`
        }
        onChoose={(index) => selectOption(activeQuestion.id, index)}
        onAdditional={(index) => openAdditionalText(activeQuestion.id, index)}
        onEditAdditional={(index, value) => updateAdditionalText(activeQuestion.id, index, value)}
        onEditCustom={(text) => updateDraft(activeQuestion.id, { type: "other", text })}
        onNavigate={setActiveIndex}
        onContinue={() => {
          if (canSubmit) handleSubmit()
          else {
            const next = request.questions.findIndex(
              (question) =>
                userInputAnswers([question], draftAnswers, presentation === "bot") === null
            )
            if (next >= 0) setActiveIndex(next)
          }
        }}
        onIgnore={handleIgnore}
      />
    )

  return (
    <div
      ref={dialogRef}
      className={cn(
        layout === "docked"
          ? "relative z-20 mx-3 mb-2 flex shrink-0 flex-col overflow-hidden rounded-2xl border border-primary/25 bg-background shadow-[0_-8px_24px_rgba(15,23,42,0.08)]"
          : "absolute z-30 flex max-h-[min(70vh,520px)] min-h-0 items-stretch overflow-hidden rounded-[calc(1.5rem+1px)] border border-primary/25 bg-background shadow-[0_-12px_30px_rgba(15,23,42,0.08)] transition-[inset,min-height,max-height] duration-200",
        layout === "docked"
          ? !collapsed && "max-h-[min(55vh,460px)]"
          : collapsed
            ? "-inset-x-px -top-px bottom-12"
            : "-inset-x-px bottom-12"
      )}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-user-input-dialog="true"
        className={cn(
          "flex min-h-0 w-full flex-col overflow-hidden rounded-[inherit]",
          collapsed && layout === "overlay" && "h-full"
        )}
      >
        <div
          className={cn(
            "flex items-center gap-3 px-4",
            collapsed
              ? layout === "docked"
                ? "py-2.5"
                : "h-full py-0"
              : "border-b border-border py-3"
          )}
        >
          <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
            <MessageSquareText className="size-3.5" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-sm font-semibold">
              需要用户输入
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {answeredCount}/{request.questions.length} 已选择
              {remainingSeconds !== null && (
                <> · 将在 {formatRemainingTime(remainingSeconds)}后自动继续</>
              )}
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="size-7 shrink-0"
            aria-label={collapsed ? "展开用户输入面板" : "折叠用户输入面板"}
            aria-expanded={!collapsed}
            title={collapsed ? "展开" : "折叠"}
            onClick={() => setCollapsed((value) => !value)}
          >
            {collapsed ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
          </Button>
        </div>

        {!collapsed && (
          <>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
              <section className="space-y-3">
                <div className="flex items-start gap-3">
                  <span className="mt-0.5 shrink-0 rounded-sm bg-muted px-2 py-1 text-[11px] font-medium text-muted-foreground">
                    {activeQuestion.header || `Q${activeIndex + 1}`}
                  </span>
                  <div className="min-w-0">
                    <div className="break-words text-sm font-medium leading-5">
                      {activeQuestion.question}
                    </div>
                    <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                      {activeQuestion.id}
                    </div>
                  </div>
                </div>

                <div className="space-y-2">
                  <div
                    className="space-y-2"
                    role={isMultiple ? "group" : "radiogroup"}
                    aria-label={activeQuestion.question}
                  >
                    {isMultiple && <div className="text-[11px] text-muted-foreground">可多选</div>}
                    {activeQuestion.options.map((option, optionIndex) => {
                      const selected = isMultiple
                        ? activeDraft?.type === "options" &&
                          activeDraft.optionIndices.includes(optionIndex)
                        : activeDraft?.type === "option" && activeDraft.optionIndex === optionIndex
                      return (
                        <div
                          key={`${activeQuestion.id}-${optionIndex}`}
                          className={cn(
                            "overflow-hidden rounded-md border transition-colors",
                            selected
                              ? "border-primary bg-primary/10"
                              : "border-border bg-background hover:bg-background-interactive"
                          )}
                        >
                          <button
                            type="button"
                            role={isMultiple ? "checkbox" : "radio"}
                            aria-checked={selected}
                            className="flex w-full items-start gap-3 px-3 py-2 text-left"
                            onClick={() => selectOption(activeQuestion.id, optionIndex)}
                          >
                            {selected ? (
                              isMultiple ? (
                                <CheckSquare2 className="mt-0.5 size-4 shrink-0 text-primary" />
                              ) : (
                                <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-primary" />
                              )
                            ) : isMultiple ? (
                              <Square className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                            ) : (
                              <Circle className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                            )}
                            <span className="min-w-0">
                              <span className="block break-words text-sm font-medium">
                                {option.label}
                              </span>
                              <span className="mt-0.5 block break-words text-xs leading-5 text-muted-foreground">
                                {option.description}
                              </span>
                            </span>
                          </button>
                          {!isMultiple &&
                          selected &&
                          activeDraft?.type === "option" &&
                          activeDraft.additionalTextOpen ? (
                            <div className="flex items-start gap-2 border-t border-primary/20 px-3 py-2">
                              <PencilLine className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                              <textarea
                                autoFocus
                                rows={2}
                                className="min-w-0 flex-1 resize-none bg-transparent text-sm outline-none placeholder:text-muted-foreground"
                                value={
                                  activeDraft?.type === "option"
                                    ? (activeDraft.additionalText ?? "")
                                    : ""
                                }
                                aria-label={`${option.label}的补充说明`}
                                onChange={(event) =>
                                  updateAdditionalText(
                                    activeQuestion.id,
                                    optionIndex,
                                    event.target.value
                                  )
                                }
                              />
                            </div>
                          ) : !isMultiple ? (
                            <div className="px-3 pb-2 pl-10">
                              <button
                                type="button"
                                className="inline-flex items-center gap-1.5 rounded-md border border-border/80 bg-muted/40 px-2 py-1 text-[11px] font-medium text-muted-foreground/80 transition-colors hover:border-border hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                aria-label={`为${option.label}添加补充说明`}
                                onClick={() => openAdditionalText(activeQuestion.id, optionIndex)}
                              >
                                <PencilLine className="size-3 shrink-0" />
                                <span>补充说明</span>
                              </button>
                            </div>
                          ) : null}
                        </div>
                      )
                    })}
                  </div>

                  <div className="flex items-start gap-3 rounded-md border border-border bg-background px-3 py-2 transition-colors hover:bg-background-interactive focus-within:border-primary focus-within:bg-primary/10">
                    <PencilLine className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <textarea
                      rows={2}
                      className="min-w-0 flex-1 resize-none bg-transparent text-sm outline-none placeholder:text-muted-foreground"
                      value={activeDraft?.type === "other" ? activeDraft.text : ""}
                      aria-label="自定义回答"
                      placeholder="以上都不是我想要的，我希望："
                      onFocus={() => {
                        if (activeDraft?.type !== "other") {
                          updateDraft(activeQuestion.id, { type: "other", text: "" })
                        }
                      }}
                      onChange={(event) =>
                        updateDraft(activeQuestion.id, {
                          type: "other",
                          text: event.target.value
                        })
                      }
                    />
                  </div>
                </div>
              </section>
            </div>

            <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-3">
              <nav className="flex min-w-0 max-w-full flex-wrap items-center gap-1" aria-label="问题导航">
                {request.questions.map((question, questionIndex) => (
                  <Button
                    key={question.id}
                    type="button"
                    variant={questionIndex === activeIndex ? "default" : "outline"}
                    size="icon-sm"
                    className="size-8"
                    aria-label={`切换到第 ${questionIndex + 1} 题：${question.header}，${answered[questionIndex] ? "已选择" : "未选择"}`}
                    aria-current={questionIndex === activeIndex ? "step" : undefined}
                    onClick={() => setActiveIndex(questionIndex)}
                  >
                    <span className="inline-flex items-center gap-1">
                      {questionIndex + 1}
                      <span
                        aria-hidden="true"
                        className={cn(
                          "size-1.5 rounded-full",
                          answered[questionIndex]
                            ? "bg-current"
                            : "border border-current opacity-50"
                        )}
                      />
                    </span>
                  </Button>
                ))}
              </nav>
              <div className="min-w-0 flex-1">
                {!canSubmit && firstUnansweredIndex >= 0 && (
                  <button
                    type="button"
                    className="truncate text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                    onClick={() => setActiveIndex(firstUnansweredIndex)}
                  >
                    请先回答第 {firstUnansweredIndex + 1} 题
                  </button>
                )}
              </div>
              <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleIgnore}
                  disabled={submitting}
                >
                  跳过全部问题
                </Button>
                <Button
                  type="button"
                  size="sm"
                  onClick={handleSubmit}
                  disabled={!canSubmit || submitting}
                >
                  提交
                </Button>
              </div>
            </div>
          </>
        )}
        {submitError && (
          <div
            role="alert"
            className="border-t border-destructive/30 px-4 py-2 text-xs text-destructive"
          >
            {submitError}
          </div>
        )}
      </div>
    </div>
  )
}
