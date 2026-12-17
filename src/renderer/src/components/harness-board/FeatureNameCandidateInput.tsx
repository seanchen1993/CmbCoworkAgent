import { useEffect, useMemo, useRef, useState } from "react"
import * as PopoverPrimitive from "@radix-ui/react-popover"
import { ChevronDown, FileText, Layers, Loader2, User } from "lucide-react"
import { Popover, PopoverAnchor } from "@/components/ui/popover"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"
import type { HarnessProjectRequirementCandidateItem } from "../../../../shared/harness-board-types"
import { harnessProjectPopoverContentClassName } from "./EnterpriseProjectSearchInput"
import { filterRequirementCandidates, resolveCandidateFeatureName } from "./feature-create-utils"
import {
  isImeComposing,
  resolveNormalizedInputValue,
  sanitizeHarnessNameInput
} from "./harness-ime-input"

const CANDIDATE_LOADING_INDICATOR_DELAY_MS = 150

interface CandidateFetchState {
  key: string
  loaded: boolean
  showLoading: boolean
  tokenConfigured: boolean
  items: HarnessProjectRequirementCandidateItem[]
}

const INITIAL_CANDIDATE_STATE: CandidateFetchState = {
  key: "",
  loaded: false,
  showLoading: false,
  tokenConfigured: false,
  items: []
}
const EMPTY_CANDIDATES: HarnessProjectRequirementCandidateItem[] = []

export function FeatureNameCandidateInput({
  value,
  projectCode,
  enabled,
  disabled,
  autoFocus,
  ariaInvalid,
  portalContainer,
  onChange,
  onComposingChange
}: {
  value: string
  projectCode: string
  enabled: boolean
  disabled: boolean
  autoFocus?: boolean
  ariaInvalid?: boolean
  portalContainer?: HTMLElement | null
  onChange: (value: string) => void
  onComposingChange?: (composing: boolean) => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [filtering, setFiltering] = useState(false)
  const [candidateState, setCandidateState] = useState<CandidateFetchState>(INITIAL_CANDIDATE_STATE)
  const isComposingRef = useRef(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const requestKey = enabled ? projectCode.trim() : ""

  useEffect(() => {
    if (!requestKey) return

    let cancelled = false
    const loadingTimer = window.setTimeout(() => {
      if (cancelled) return
      setCandidateState((current) =>
        current.key === requestKey && current.loaded
          ? current
          : {
              key: requestKey,
              loaded: false,
              showLoading: true,
              tokenConfigured: false,
              items: []
            }
      )
    }, CANDIDATE_LOADING_INDICATOR_DELAY_MS)

    void window.api.harnessBoard
      .getProjectRequirementCandidates({ projectCode: requestKey })
      .then((result) => {
        if (cancelled) return
        setCandidateState({
          key: requestKey,
          loaded: true,
          showLoading: false,
          tokenConfigured: result.tokenConfigured,
          items: result.items
        })
      })
      .catch(() => {
        if (cancelled) return
        setCandidateState({
          key: requestKey,
          loaded: true,
          showLoading: false,
          tokenConfigured: true,
          items: []
        })
      })
      .finally(() => {
        window.clearTimeout(loadingTimer)
      })

    return () => {
      cancelled = true
      window.clearTimeout(loadingTimer)
    }
  }, [requestKey])

  const matchesCurrentRequest = Boolean(requestKey) && candidateState.key === requestKey
  const loaded = matchesCurrentRequest && candidateState.loaded
  const loading = Boolean(requestKey) && !loaded
  const showLoading = matchesCurrentRequest && candidateState.showLoading && !loaded
  const tokenConfigured = matchesCurrentRequest && candidateState.tokenConfigured
  const candidates = matchesCurrentRequest ? candidateState.items : EMPTY_CANDIDATES

  const filteredCandidates = useMemo(
    () => (filtering ? filterRequirementCandidates(candidates, value) : candidates),
    [candidates, filtering, value]
  )

  const canShowCandidates = enabled && !disabled && Boolean(requestKey)
  const shouldShowPopover =
    canShowCandidates && open && ((loading && showLoading) || (loaded && tokenConfigured))

  const handleSelectCandidate = (item: HarnessProjectRequirementCandidateItem): void => {
    isComposingRef.current = false
    onComposingChange?.(false)
    setFiltering(false)
    onChange(resolveCandidateFeatureName(item))
    setOpen(false)
  }

  return (
    <Popover
      open={shouldShowPopover}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen)
      }}
    >
      <PopoverAnchor asChild>
        <div className="relative">
          <Input
            ref={inputRef}
            value={value}
            onCompositionStart={() => {
              isComposingRef.current = true
              onComposingChange?.(true)
            }}
            onCompositionEnd={(event) => {
              isComposingRef.current = false
              onComposingChange?.(false)
              onChange(sanitizeHarnessNameInput(event.currentTarget.value))
            }}
            onBlur={(event) => {
              if (!isComposingRef.current) return
              isComposingRef.current = false
              onComposingChange?.(false)
              onChange(sanitizeHarnessNameInput(event.currentTarget.value))
            }}
            onChange={(event) => {
              const composing = isImeComposing(
                isComposingRef.current,
                event.nativeEvent as InputEvent
              )
              setFiltering(true)
              onChange(
                resolveNormalizedInputValue(event.target.value, composing, sanitizeHarnessNameInput)
              )
              if (canShowCandidates) setOpen(true)
            }}
            onFocus={() => {
              if (canShowCandidates) setOpen(true)
            }}
            onClick={() => {
              if (canShowCandidates) setOpen(true)
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" && shouldShowPopover && filteredCandidates.length > 0) {
                event.preventDefault()
                listRef.current?.querySelector("button")?.focus()
              }
            }}
            placeholder="请输入特性名称"
            className={cn(
              "bg-background shadow-none focus-visible:border-ring focus-visible:ring-0",
              loaded && tokenConfigured && canShowCandidates && "pr-8"
            )}
            autoFocus={autoFocus}
            disabled={disabled}
            aria-autocomplete={loaded && tokenConfigured ? "list" : undefined}
            aria-invalid={ariaInvalid ? true : undefined}
          />
          {loaded && tokenConfigured && canShowCandidates && (
            <button
              type="button"
              tabIndex={-1}
              aria-label={open ? "收起特性名称候选项" : "展开特性名称候选项"}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded-sm p-0.5 text-muted-foreground transition-colors hover:text-foreground"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.preventDefault()
                event.stopPropagation()
                inputRef.current?.focus()
                setFiltering(false)
                setOpen((current) => !current)
              }}
            >
              <ChevronDown className={cn("size-4 transition-transform", open && "rotate-180")} />
            </button>
          )}
        </div>
      </PopoverAnchor>
      <PopoverPrimitive.Portal container={portalContainer ?? undefined}>
        <PopoverPrimitive.Content
          data-slot="popover-content"
          align="start"
          sideOffset={4}
          className={harnessProjectPopoverContentClassName}
          onEscapeKeyDown={(event) => event.stopPropagation()}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => {
            if (
              event.target instanceof Node &&
              inputRef.current?.parentElement?.contains(event.target)
            ) {
              event.preventDefault()
            }
          }}
        >
          <div className="max-h-72 overflow-hidden py-1 text-sm">
            {loading ? (
              <div className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                加载需求与功能...
              </div>
            ) : filteredCandidates.length > 0 ? (
              <div ref={listRef} className="max-h-64 overscroll-y-contain overflow-y-auto py-0.5">
                {filteredCandidates.map((item) => {
                  const isFr = item.type === "fr"
                  const creatorText = [item.creatorName, item.creatorSapId]
                    .filter(Boolean)
                    .join(" · ")
                  return (
                    <button
                      key={`${item.type}:${item.code}:${item.title}`}
                      type="button"
                      className="group grid w-full cursor-pointer gap-1 px-2.5 py-2 text-left outline-none transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground"
                      onClick={() => handleSelectCandidate(item)}
                      onKeyDown={(event) => {
                        const button = event.currentTarget
                        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                          event.preventDefault()
                          const next =
                            event.key === "ArrowDown"
                              ? button.nextElementSibling
                              : (button.previousElementSibling ?? inputRef.current)
                          if (next instanceof HTMLElement) next.focus()
                        }
                      }}
                    >
                      <span className="flex min-w-0 items-center gap-2 text-foreground group-hover:text-accent-foreground group-focus-visible:text-accent-foreground">
                        <span
                          className={cn(
                            "inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[11px] font-medium leading-none",
                            isFr
                              ? "border-blue-500/30 bg-blue-500/10 text-blue-600 dark:text-blue-400"
                              : "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400"
                          )}
                        >
                          {isFr ? (
                            <Layers className="size-3 shrink-0" />
                          ) : (
                            <FileText className="size-3 shrink-0" />
                          )}
                          {isFr ? "功能" : "需求"}
                        </span>
                        <span className="shrink-0 font-mono text-xs text-muted-foreground group-hover:text-accent-foreground group-focus-visible:text-accent-foreground">
                          {item.code || "-"}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-medium" title={item.title}>
                          {item.title || "-"}
                        </span>
                      </span>
                      {creatorText && (
                        <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground group-hover:text-accent-foreground group-focus-visible:text-accent-foreground">
                          <User className="size-3 shrink-0" />
                          <span className="truncate">{creatorText}</span>
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            ) : (
              <div role="status" className="px-3 py-3 text-center text-xs text-muted-foreground">
                暂无可选需求或功能
              </div>
            )}
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </Popover>
  )
}
