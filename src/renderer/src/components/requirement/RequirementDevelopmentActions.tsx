import { useMemo, useState } from "react"
import { Code2, FolderOpen, RotateCcw } from "lucide-react"
import { toast } from "sonner"
import { useAppStore } from "@/lib/store"
import {
  findRequirementDevelopmentThreads,
  findRequirementDevelopmentAssociation,
  getRequirementDevelopmentMetadata,
  removeRequirementDevelopmentAssociation,
  requirementDevelopmentFolderFromFilePath,
  resolveRequirementDevelopmentThreadId
} from "@/lib/requirement-development"
import type { RequirementRecord } from "./requirement-data"
import { RequirementResetDialog } from "./RequirementResetDialog"
import { REQUIREMENT_ACTION_HINTS, RequirementActionButton } from "./RequirementActionButton"

export function RequirementDevelopmentActions({
  requirement,
  onStartDevelopment,
  onContinueDevelopment,
  onResetDevelopment,
  disabledReason
}: {
  requirement: RequirementRecord
  onStartDevelopment: () => void | Promise<void>
  onContinueDevelopment: (threadId: string) => void | Promise<void>
  onResetDevelopment: () => void | Promise<void>
  disabledReason?: string
}): React.JSX.Element {
  const threads = useAppStore((state) => state.threads)
  const developmentThreads = useMemo(
    () => findRequirementDevelopmentThreads(requirement.id, threads),
    [requirement.id, threads]
  )
  const existingThreadId = resolveRequirementDevelopmentThreadId(requirement, developmentThreads)
  const requirementFilePath = getRequirementDevelopmentMetadata(
    developmentThreads[0]
  )?.requirementFilePath.trim()
  const storedAssociation = findRequirementDevelopmentAssociation(requirement.id)
  const requirementFolder = requirementDevelopmentFolderFromFilePath(
    requirementFilePath || storedAssociation?.requirementFilePath || ""
  )
  const inProgress = Boolean(existingThreadId)
  const [resetOpen, setResetOpen] = useState(false)

  return (
    <>
      <div className="flex items-center gap-1.5">
        {requirementFolder ? (
          <RequirementActionButton
            type="button"
            size="icon"
            variant="outline"
            className="size-7"
            hint="在文件管理器中打开当前需求的开发文件夹。"
            aria-label="打开当前需求文件夹"
            onClick={() => {
              void window.electron.ipcRenderer
                .invoke("open-folder", requirementFolder)
                .then((value: unknown) => {
                  const result = value as { success?: boolean; error?: string }
                  if (!result?.success) toast.error(result?.error || "打开需求文件夹失败")
                })
                .catch((error: unknown) => {
                  toast.error(error instanceof Error ? error.message : "打开需求文件夹失败")
                })
            }}
          >
            <FolderOpen className="size-3.5" />
          </RequirementActionButton>
        ) : null}
        {inProgress && (
          <RequirementActionButton
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1 px-2 text-[11px] text-destructive hover:text-destructive"
            hint={REQUIREMENT_ACTION_HINTS.resetDevelopment}
            onClick={() => setResetOpen(true)}
          >
            <RotateCcw className="size-3" />
            重置
          </RequirementActionButton>
        )}
        <RequirementActionButton
          type="button"
          size="sm"
          className="h-7 gap-1 px-2 text-[11px]"
          hint={
            disabledReason ||
            (inProgress
              ? REQUIREMENT_ACTION_HINTS.continueDevelopment
              : REQUIREMENT_ACTION_HINTS.startDevelopment)
          }
          disabled={Boolean(disabledReason)}
          onClick={() => {
            if (existingThreadId) void onContinueDevelopment(existingThreadId)
            else void onStartDevelopment()
          }}
        >
          <Code2 className="size-3" />
          {inProgress ? "继续开发" : "去开发"}
        </RequirementActionButton>
      </div>

      <RequirementResetDialog open={resetOpen} onOpenChange={setResetOpen} kind="development"
        onReset={async () => {
          await onResetDevelopment()
          removeRequirementDevelopmentAssociation(requirement.id)
        }} />
    </>
  )
}
