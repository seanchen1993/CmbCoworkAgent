import { useEffect, useState } from "react"
import { Archive, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import { SystemConstraintsGuideButton } from "./SystemConstraintsGuideButton"
import { isSelectableKnowledgeBase } from "./knowledge-dialog-utils"
import { KnowledgeBaseSelector } from "./KnowledgeBaseSelector"
import type { HarnessArchiveArtifactsOptions } from "../../../../shared/harness-board-types"
import type { KnowledgeBaseListResult } from "../../../../shared/knowledge-base-types"

interface ArchiveDialogProps {
  projectId: string
  slug: string
  knowledgeBases: KnowledgeBaseListResult | null
  knowledgeBaseLoadFailed: boolean
  formatError: (error: unknown) => string
  onArchived: (knowledgeBaseId: string) => void
}

function toggleSelection(values: Set<string>, value: string): Set<string> {
  const next = new Set(values)
  if (next.has(value)) next.delete(value)
  else next.add(value)
  return next
}

export function ArtifactArchiveDialog({
  disabled,
  ...props
}: ArchiveDialogProps & { disabled: boolean }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!submitting) setOpen(next)
      }}
    >
      <DialogTrigger asChild>
        <Button type="button" variant="ghost" size="sm" disabled={disabled}>
          <Archive className="size-4" />
          产物归档
        </Button>
      </DialogTrigger>
      {open && (
        <ArtifactArchiveForm
          {...props}
          submitting={submitting}
          onSubmittingChange={setSubmitting}
          onClose={() => setOpen(false)}
        />
      )}
    </Dialog>
  )
}

function ArtifactArchiveForm({
  projectId,
  slug,
  knowledgeBases,
  knowledgeBaseLoadFailed,
  formatError,
  onArchived,
  submitting,
  onSubmittingChange,
  onClose
}: ArchiveDialogProps & {
  submitting: boolean
  onSubmittingChange: (submitting: boolean) => void
  onClose: () => void
}): React.JSX.Element {
  const [options, setOptions] = useState<HarnessArchiveArtifactsOptions | null>(null)
  const [knowledgeBaseIds, setKnowledgeBaseIds] = useState<string[]>([])
  const [artifactPaths, setArtifactPaths] = useState(() => new Set<string>())
  const [deployUnitIds, setDeployUnitIds] = useState(() => new Set<string>())
  const [loadError, setLoadError] = useState("")
  const [submitError, setSubmitError] = useState("")
  const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null)

  useEffect(() => {
    let cancelled = false
    void window.api.harnessBoard.getArchiveArtifactsOptions(projectId, slug).then(
      (result) => {
        if (cancelled) return
        setOptions(result)
        setDeployUnitIds(new Set(result.defaultDeployUnitIds))
      },
      (error) => {
        if (!cancelled) setLoadError(formatError(error))
      }
    )
    return () => {
      cancelled = true
    }
  }, [projectId, slug, formatError])

  const archiveBases =
    knowledgeBases?.knowledgeBases.filter(
      (item) => item.knowledgeType === 1 && item.visibility === "visible"
    ) ?? []
  const selectableBases = archiveBases.filter((item) => isSelectableKnowledgeBase(item, 1))
  const failed = knowledgeBaseLoadFailed || Boolean(knowledgeBases?.queryError)
  const knowledgeBaseId = knowledgeBaseIds[0]
  const canSubmit =
    Boolean(options) &&
    selectableBases.some((item) => item.idKey === knowledgeBaseId) &&
    artifactPaths.size > 0 &&
    !submitting

  async function submit(): Promise<void> {
    if (!canSubmit) return
    onSubmittingChange(true)
    setSubmitError("")
    try {
      await window.api.harnessBoard.archiveArtifacts({
        projectId,
        slug,
        knowledgeBaseId,
        artifactPaths: [...artifactPaths],
        deployUnitIds: [...deployUnitIds]
      })
      onClose()
      onArchived(knowledgeBaseId)
    } catch (error) {
      setSubmitError(formatError(error))
    } finally {
      onSubmittingChange(false)
    }
  }

  return (
    <DialogContent ref={setPortalContainer} className="z-[60] max-w-xl">
      <DialogHeader>
        <DialogTitle>产物归档</DialogTitle>
        <DialogDescription>
          将项目产物归档至专用知识库，用于后续复用。{" "}
          <SystemConstraintsGuideButton label="查看使用指引" />
        </DialogDescription>
      </DialogHeader>
      <div className="max-h-[65vh] space-y-4 overflow-y-auto">
        <div className="space-y-1.5">
          <KnowledgeBaseSelector
            items={knowledgeBases?.knowledgeBases ?? []}
            knowledgeType={1}
            selectedIds={knowledgeBaseIds}
            supportsKnowledgeBaseContext
            disabled={submitting}
            portalContainer={portalContainer}
            placeholder="请选择产物归档目标知识库"
            onChange={setKnowledgeBaseIds}
          />
          {selectableBases.length === 0 &&
            (failed ? (
              <p role="alert" className="text-xs text-status-critical">
                知识库加载失败，请稍后重试。
              </p>
            ) : (
              <p role="status" className="text-xs leading-5 text-muted-foreground">
                {!knowledgeBases ? (
                  "正在加载知识库…"
                ) : !knowledgeBases.ready ? (
                  "知识库配置尚未就绪，请稍后重试。"
                ) : archiveBases.length > 0 ? (
                  "暂无可用的归档知识库。"
                ) : (
                  <>
                    暂无可用的归档知识库，请联系所在组织的管理员添加「归档」类型的知识库。{" "}
                    <SystemConstraintsGuideButton label="查看配置方法" />
                  </>
                )}
              </p>
            ))}
        </div>
        {loadError && (
          <p role="alert" className="text-sm text-status-critical">
            {loadError}
          </p>
        )}
        {!options && !loadError && (
          <p role="status" className="text-sm">
            正在加载产物和发布单元…
          </p>
        )}
        {options && (
          <>
            <fieldset disabled={submitting} className="space-y-2">
              <legend className="text-sm font-medium">产物</legend>
              {options.artifacts.length === 0 && (
                <p className="text-sm text-muted-foreground">暂无可归档产物</p>
              )}
              <ScrollArea
                type="auto"
                className="rounded-md [&>[data-radix-scroll-area-viewport]]:max-h-48"
              >
                {options.artifacts.map(({ path, label }) => (
                  <label
                    key={path}
                    className="flex items-start gap-2 rounded px-2 py-1.5 hover:bg-muted"
                  >
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={artifactPaths.has(path)}
                      onChange={() => setArtifactPaths((values) => toggleSelection(values, path))}
                    />
                    <span className="min-w-0">
                      <span className="block break-words text-sm">{label}</span>
                      <span className="block break-all text-xs text-muted-foreground">{path}</span>
                    </span>
                  </label>
                ))}
              </ScrollArea>
            </fieldset>
            <fieldset disabled={submitting} className="space-y-2">
              <legend className="text-sm font-medium">发布单元</legend>
              <ScrollArea
                type="auto"
                className="rounded-md [&>[data-radix-scroll-area-viewport]]:max-h-32"
              >
                {options.deployUnits.map((unit) => (
                  <label
                    key={unit.deployUnitId}
                    className="flex items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted"
                  >
                    <input
                      type="checkbox"
                      checked={deployUnitIds.has(unit.deployUnitId)}
                      onChange={() =>
                        setDeployUnitIds((values) => toggleSelection(values, unit.deployUnitId))
                      }
                    />
                    <span className="min-w-0 break-words">
                      {unit.deployUnitId}
                      {unit.description && ` · ${unit.description}`}
                    </span>
                  </label>
                ))}
              </ScrollArea>
            </fieldset>
          </>
        )}
        {submitError && (
          <p role="alert" className="break-words text-sm text-status-critical">
            {submitError}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={submitting}>
          取消
        </Button>
        <Button type="button" disabled={!canSubmit} onClick={() => void submit()}>
          {submitting && <Loader2 className="size-4 animate-spin" />}
          {submitting ? "正在归档" : "确认归档"}
        </Button>
      </DialogFooter>
    </DialogContent>
  )
}
