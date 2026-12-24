import { TaskCommitBindingControl } from "../git/TaskCommitBindingControl"
import { ThreadRemoteAccessSwitcher } from "../chat/ThreadRemoteAccessSwitcher"
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react"
import { ShieldCheck } from "lucide-react"
import { useAppStore } from "@/lib/store"
import { useDesignRemoteAccess } from "@/lib/builtin-robot-remote-access"
import { YoloEnableConfirmDialog } from "@/components/YoloEnableConfirmDialog"
import { ConversationSettingsPopover } from "../chat/ConversationSettingsPopover"
import { MemorySessionSwitcher } from "../chat/MemorySessionSwitcher"
import { OutputStyleSwitcher } from "../chat/OutputStyleSwitcher"
import { SystemPromptPreviewButton } from "../chat/SystemPromptPreviewButton"
import type { useYoloMode } from "../chat/use-yolo-mode"
import { getDesignSessionClient } from "./session-client"
import { DEFAULT_DESIGN_SESSION_SETTINGS } from "../../../../shared/managed-design-session"

export function DesignConversationSettings({
  sessionId,
  disabled,
  yolo,
  trigger,
  onOpenConstraints
}: {
  sessionId: string
  disabled: boolean
  yolo: ReturnType<typeof useYoloMode>
  trigger: RefObject<HTMLButtonElement | null>
  onOpenConstraints: () => void
}) {
  const [open, setOpen] = useState(false)
  const [commitContainer, setCommitContainer] = useState<HTMLDivElement | null>(null)
  const [previewAllowed, setPreviewAllowed] = useState(false)
  const openingDialog = useRef(false)
  const openSettings = useAppStore((state) => state.setShowCustomizeView)
  const client = getDesignSessionClient()
  const subscribe = useCallback((listener: () => void) => client.subscribe(listener), [client])
  const getSnapshot = useCallback(() => client.get(sessionId), [client, sessionId])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot)
  const settings = snapshot?.settings ?? DEFAULT_DESIGN_SESSION_SETTINGS
  const workspacePath = snapshot?.workspacePath ?? null
  const remoteAccess = useDesignRemoteAccess(open && workspacePath ? sessionId : undefined)

  useEffect(() => {
    let current = true
    void window.api.agent
      ?.canPreviewSystemPrompt?.()
      .then((allowed) => {
        if (current) setPreviewAllowed(allowed)
      })
      .catch(() => {})
    return () => {
      current = false
    }
  }, [sessionId])

  return (
    <>
      {(yolo.yoloMode || yolo.yoloModeLoadFailed) && (
        <span
          className="rounded-full bg-status-warning/15 px-1.5 text-[10px] text-foreground"
          title={yolo.yoloModeLoadFailed ? "YOLO 状态读取失败" : "全局 YOLO 已开启"}
        >
          {yolo.yoloModeLoadFailed ? "YOLO?" : "YOLO"}
        </span>
      )}
      <ConversationSettingsPopover
        composerSettingsOpen={open}
        setComposerSettingsOpen={setOpen}
        composerSettingsTriggerRef={trigger}
        openingCommitSettingsRef={openingDialog}
        yolo={yolo}
        sessionControls={
          <>
            <MemorySessionSwitcher
              session={{
                enabled: settings.memoryEnabled,
                update: (memoryEnabled) => client.patchSettings(sessionId, { memoryEnabled })
              }}
              onOpenSettings={() => {
                setOpen(false)
                openSettings(true, "memory")
              }}
            />
            <OutputStyleSwitcher
              disabled={disabled}
              session={{
                style: settings.outputStyle,
                update: (outputStyle) => client.patchSettings(sessionId, { outputStyle })
              }}
            />
            {remoteAccess && (
              <ThreadRemoteAccessSwitcher
                key={sessionId}
                access={remoteAccess}
                onOpenSettings={() => {
                  setOpen(false)
                  openSettings(true, "robot")
                }}
              />
            )}
            <div className="contents" ref={setCommitContainer} />
          </>
        }
        promptControls={
          <>
            {previewAllowed && <SystemPromptPreviewButton threadId={sessionId} design />}
            <button
              type="button"
              className="flex h-9 w-full items-center gap-2 rounded-md px-2 text-xs text-foreground hover:bg-muted"
              onClick={() => {
                openingDialog.current = true
                setOpen(false)
                onOpenConstraints()
              }}
            >
              <ShieldCheck className="size-3.5" />
              系统约束
            </button>
          </>
        }
      />
      <TaskCommitBindingControl
        surface="design"
        threadId={sessionId}
        readOnly={false}
        workspacePath={workspacePath}
        conversationSettings={{
          container: commitContainer,
          trigger,
          close: () => {
            openingDialog.current = true
            setOpen(false)
          }
        }}
      />
      <YoloEnableConfirmDialog
        open={yolo.yoloEnableConfirmOpen}
        pending={yolo.yoloModePending}
        onOpenChange={yolo.setYoloEnableConfirmOpen}
        onConfirm={() => void yolo.handleConfirmEnableYoloMode()}
      />
    </>
  )
}

/** Only the settings that can be seeded on creation are available before Send. */
export function DraftConversationSettings({ settings, onChange }: {
  settings: typeof DEFAULT_DESIGN_SESSION_SETTINGS
  onChange: (next: typeof DEFAULT_DESIGN_SESSION_SETTINGS) => void
}) {
  const openSettings = useAppStore(state => state.setShowCustomizeView)
  return <>
    <MemorySessionSwitcher session={{ enabled: settings.memoryEnabled,
      update: async memoryEnabled => onChange({ ...settings, memoryEnabled }) }}
      onOpenSettings={() => openSettings(true, "memory")} />
    <OutputStyleSwitcher disabled={false} session={{ style: settings.outputStyle,
      update: async outputStyle => onChange({ ...settings, outputStyle }) }} />
  </>
}
