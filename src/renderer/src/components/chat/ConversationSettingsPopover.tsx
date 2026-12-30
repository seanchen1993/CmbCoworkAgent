import { useId, type ReactNode, type RefObject } from "react"
import { CircleAlert, Loader2, SlidersHorizontal, Zap } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { ToggleThumb } from "@/components/ui/toggle-thumb"
import { cn } from "@/lib/utils"
import type { useYoloMode } from "./use-yolo-mode"

export function ConversationSettingsPopover({
  composerSettingsOpen,
  setComposerSettingsOpen,
  composerSettingsTriggerRef,
  openingCommitSettingsRef,
  yolo,
  sessionControls,
  promptControls
}: {
  composerSettingsOpen: boolean
  setComposerSettingsOpen: (open: boolean) => void
  composerSettingsTriggerRef?: RefObject<HTMLButtonElement | null>
  openingCommitSettingsRef?: RefObject<boolean>
  yolo: ReturnType<typeof useYoloMode>
  sessionControls: ReactNode
  promptControls?: ReactNode
}) {
  const id = useId()
  const {
    yoloMode,
    yoloModeLoadState,
    yoloModeLoaded,
    yoloModeLoadFailed,
    yoloModePending,
    fetchYoloMode,
    handleToggleYoloMode
  } = yolo
  return (
    <Popover open={composerSettingsOpen} onOpenChange={setComposerSettingsOpen}>
      <TooltipProvider delayDuration={180}>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <button
                type="button"
                ref={composerSettingsTriggerRef}
                aria-label="更多会话设置"
                className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
              >
                <SlidersHorizontal className="size-3.5" />
              </button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={6}>
            更多会话设置
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <PopoverContent
        align="end"
        side="top"
        sideOffset={8}
        onCloseAutoFocus={(event) => {
          if (openingCommitSettingsRef?.current) {
            openingCommitSettingsRef.current = false
            event.preventDefault()
          }
        }}
        className="w-[328px] max-w-[calc(100vw-24px)] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto rounded-2xl border-border/60 bg-popover/95 p-1.5 shadow-2xl backdrop-blur-xl"
      >
        <div className="flex items-center gap-2 px-2 py-1.5">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-background-interactive text-muted-foreground">
            <SlidersHorizontal className="size-3.5" />
          </span>
          <div className="min-w-0">
            <div className="text-xs font-semibold text-foreground">会话设置</div>
            <div className="mt-0.5 text-[10px] leading-4 text-muted-foreground">
              运行选项与会话辅助功能
            </div>
          </div>
        </div>

        <div className="space-y-2 p-0.5">
          <section aria-labelledby={`${id}-run`}>
            <div
              id={`${id}-run`}
              className="px-2 pb-1 text-[10px] font-medium text-muted-foreground/80"
            >
              运行控制
            </div>
            <div className="rounded-xl bg-background-interactive/60 p-2">
              <div className="flex items-center gap-2.5">
                <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-status-warning/15 text-status-warning">
                  {yoloModePending || yoloModeLoadState === "loading" ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : yoloModeLoadFailed ? (
                    <CircleAlert className="size-3.5" />
                  ) : (
                    <Zap className="size-3.5" />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-semibold text-foreground">
                    {yoloModeLoadFailed ? "YOLO 状态读取失败" : "YOLO 模式"}
                  </span>
                  <span className="mt-0.5 block text-[10px] leading-4 text-muted-foreground">
                    {yoloModeLoadFailed
                      ? "无法确认全局自动审批状态；部分操作仍可能按已保存设置自动批准。"
                      : yoloModeLoadState === "loading"
                        ? "正在读取全局自动审批状态…"
                        : "全局自动审批设置；切换后立即影响后续操作。"}
                  </span>
                </span>
                {yoloModeLoadFailed ? (
                  <button
                    type="button"
                    onClick={fetchYoloMode}
                    className="h-7 shrink-0 rounded-md px-2 text-[10px] font-medium text-status-warning transition-colors hover:bg-status-warning/10"
                  >
                    重新读取
                  </button>
                ) : (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={yoloMode}
                    aria-label={yoloMode ? "关闭 YOLO 模式" : "开启 YOLO 模式"}
                    disabled={!yoloModeLoaded || yoloModePending}
                    onClick={() => {
                      handleToggleYoloMode(() => setComposerSettingsOpen(false))
                    }}
                    className={cn(
                      "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border p-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50",
                      yoloMode
                        ? "border-status-warning/60 bg-status-warning"
                        : "border-border-emphasis bg-muted"
                    )}
                  >
                    <ToggleThumb
                      className={cn("size-3.5", yoloMode ? "translate-x-4" : "translate-x-0")}
                    />
                  </button>
                )}
              </div>
            </div>
          </section>

          <section aria-labelledby={`${id}-session`}>
            <div
              id={`${id}-session`}
              className="px-2 pb-1 text-[10px] font-medium text-muted-foreground/80"
            >
              会话行为
            </div>
            <div className="grid gap-0.5 rounded-xl bg-background-interactive/45 p-1 [&_[data-slot=popover-trigger]]:h-9 [&_[data-slot=popover-trigger]]:w-full [&_[data-slot=popover-trigger]]:justify-start [&_[data-slot=popover-trigger]]:rounded-lg">
              {sessionControls}
            </div>
          </section>

          {promptControls && (
            <section aria-labelledby={`${id}-preview`}>
              <div
                id={`${id}-preview`}
                className="px-2 pb-1 text-[10px] font-medium text-muted-foreground/80"
              >
                提示词与约束
              </div>
              <div className="grid gap-0.5 rounded-xl bg-background-interactive/45 p-1 [&_[data-slot=popover-trigger]]:h-9 [&_[data-slot=popover-trigger]]:w-full [&_[data-slot=popover-trigger]]:justify-start [&_[data-slot=popover-trigger]]:rounded-lg">
                {promptControls}
              </div>
            </section>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
