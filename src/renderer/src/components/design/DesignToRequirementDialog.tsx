import { useEffect, useRef, useState } from "react"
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
import { RequirementWorkDirPicker } from "@/components/requirement/RequirementWorkDirPicker"
import { SystemSelectionDialog } from "@/components/requirement/SystemSelectionDialog"
import { createRequirementWithSkills } from "@/components/requirement/requirement-creation"
import { getSelectedRequirementSystem } from "@/components/requirement/requirement-store"
import { getRequirementSettings, setRequirementNavigation } from "@/lib/requirement-product-store"
import type { RequirementDomainSelection } from "@/api/leanstar-requirements"
import type {
  DesignPageSelector,
  DesignRequirementPageSummary
} from "../../../../shared/requirement-design-source"
import { designSourceStateLabel } from "@/components/requirement/requirement-design-source-ui"
import type { SessionMeta } from "./types"

export type RequirementDesignSelection = {
  sessionId: string
  title: string
  /** The design session's actual workspace. New requirements should start here. */
  workspacePath?: string | null
  selector?: DesignPageSelector
  allCanvasPages: boolean
  flush: () => Promise<void>
}

type SavedRequirement = Awaited<ReturnType<typeof window.api.requirements.list>>[number]
type SessionPages = { sessionId: string; pages: DesignRequirementPageSummary[]; error?: string }

export function DesignToRequirementDialog({
  selection,
  sessions,
  onClose
}: {
  selection: RequirementDesignSelection
  sessions: SessionMeta[]
  onClose: () => void
}): React.JSX.Element {
  const [title, setTitle] = useState(selection.title)
  const [workDir, setWorkDir] = useState<string | null>(selection.workspacePath ?? null)
  const [systemId, setSystemId] = useState(() => getRequirementSettings().selectedSystemId)
  const [domainSelection, setDomainSelection] = useState<RequirementDomainSelection>()
  const [choosingSystem, setChoosingSystem] = useState(false)
  const [inspections, setInspections] = useState<SessionPages[]>([])
  const [selected, setSelected] = useState(new Set<string>())
  const [additionalSession, setAdditionalSession] = useState("")
  const [requirements, setRequirements] = useState<SavedRequirement[]>([])
  const [existingId, setExistingId] = useState("")
  const [working, setWorking] = useState(false)
  const [error, setError] = useState("")
  const busy = useRef(false)
  const command = useRef<{ signature: string; id: string } | undefined>(undefined)
  const active = useRef(true)

  const inspect = async (sessionId: string, defaults: "current" | "all" | "keep") => {
    const response = await window.api.design.readRequirementDesignPage({
      mode: "inspect",
      sessionId
    })
    if (!active.current) return
    const pages = response.success && "pages" in response ? response.pages : []
    setInspections((current) => [
      ...current.filter((item) => item.sessionId !== sessionId),
      { sessionId, pages, error: !response.success ? response.error : undefined }
    ])
    if (defaults === "keep") return
    const ready = pages.filter((page) => page.state === "ready" && page.snapshotToken)
    const next =
      defaults === "all" || selection.allCanvasPages
        ? ready
        : selection.selector
          ? ready.filter(({ selector }) =>
              selector.kind === "html"
                ? selection.selector?.kind === "html" &&
                  selector.variationId === selection.selector.variationId
                : selection.selector?.kind === "canvas" &&
                  selector.pageId === selection.selector.pageId
            )
          : ready.slice(0, 1)
    setSelected((current) => new Set([...current, ...next.map((page) => page.pageKey)]))
  }

  const run = async (operation: () => Promise<void>) => {
    if (busy.current) return
    busy.current = true
    setWorking(true)
    setError("")
    try {
      await operation()
    } catch (error) {
      if (active.current) setError(error instanceof Error ? error.message : String(error))
    } finally {
      busy.current = false
      if (active.current) setWorking(false)
    }
  }

  useEffect(() => {
    active.current = true
    void run(async () => {
      const tasks = await Promise.allSettled([
        inspect(selection.sessionId, "current"),
        // A design session is already bound to a concrete directory. Reuse it
        // for the new requirement instead of silently falling back to the
        // requirement mode's last directory. Older callers without a design
        // workspace retain the existing fallback behavior.
        ...(selection.workspacePath
          ? []
          : [window.api.requirements.getWorkDir().then((path) => {
              if (active.current) setWorkDir(path)
            })]),
        window.api.requirements.list().then((items) => {
          if (active.current) setRequirements(items)
        })
      ])
      const failed = tasks.find((task) => task.status === "rejected")
      if (failed?.status === "rejected") throw failed.reason
    })
    return () => {
      active.current = false
    }
    // The selection is fixed for the lifetime of this dialog.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection])

  const pages = inspections.flatMap((item) => item.pages)
  const selectedPages = pages.filter(
    (page) => selected.has(page.pageKey) && page.state === "ready" && page.snapshotToken
  )
  const sessionIds = new Set(
    (selectedPages.length ? selectedPages : pages).map((page) => page.selector.sessionId)
  )
  sessionIds.add(selection.sessionId)
  const associated = requirements.filter(
    (item) =>
      item.source.design?.pages.some((page) => sessionIds.has(page.sessionId)) ||
      [item.prdManifest.prd, ...item.prdManifest.functions].some((entry) =>
        sessionIds.has(entry.htmlId)
      )
  )
  const existing = associated.find((item) => item.reqId === existingId) ?? associated[0]
  const openRequirement = (
    requirementId: string,
    bindDesignGenerationId?: string,
    draftPrompt?: string
  ) => {
    setRequirementNavigation({
      target: "requirement",
      requirementId,
      bindDesignGenerationId,
      draftPrompt
    })
  }
  const submit = () =>
    void run(async () => {
      if (!systemId || !workDir || !title.trim() || !selectedPages.length) return
      await selection.flush()
      const picked = selectedPages.map((page) => ({
        selector: page.selector,
        snapshotToken: page.snapshotToken!
      }))
      const duplicatePolicy = existing ? "create-another" : "reuse"
      const signature = JSON.stringify({
        title: title.trim(),
        systemId,
        workDir,
        domainSelection,
        picked,
        duplicatePolicy
      })
      if (command.current?.signature !== signature)
        command.current = { signature, id: crypto.randomUUID() }
      const result = await createRequirementWithSkills({
        title: title.trim(),
        systemId,
        workDir,
        domainSelection,
        source: {
          type: "text",
          fileName: "设计来源",
          design: { commandId: command.current.id, duplicatePolicy, pages: picked }
        }
      })
      if (!active.current) return
      if ((result.existingRequirementIds?.length ?? 0) > 1) {
        setRequirements(await window.api.requirements.list())
        setExistingId(result.requirement.reqId)
        return
      }
      openRequirement(
        result.requirement.reqId,
        result.generationId,
        result.generationId ? "请根据本轮设计来源及页面生成范围，整理需求和验收条件。" : undefined
      )
    })
  const recoverBaseline = (sessionId: string) =>
    void run(async () => {
      const result = await window.api.design.recoverRequirementBaseline({ sessionId })
      if (!result.success) throw new Error(result.error)
      if ("baselineId" in result) await inspect(sessionId, "keep")
    })

  return (
    <>
      <Dialog
        open={!choosingSystem}
        onOpenChange={(open) => {
          if (!open && !busy.current) onClose()
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>从设计生成需求</DialogTitle>
            <DialogDescription>
              选择已保存的设计页面。创建后可在需求沟通中审阅并发送草稿。
            </DialogDescription>
          </DialogHeader>
          <fieldset disabled={working} className="space-y-3">
            <label className="block space-y-1 text-sm">
              需求名称
              <Input value={title} onChange={(event) => setTitle(event.target.value)} />
            </label>
            <div className="flex items-center justify-between gap-2 text-sm">
              <span>
                {getSelectedRequirementSystem(systemId)?.name || systemId || "尚未选择系统"}
              </span>
              <Button variant="outline" size="sm" onClick={() => setChoosingSystem(true)}>
                选择系统
              </Button>
            </div>
            <RequirementWorkDirPicker
              workDir={workDir}
              onWorkDirChange={setWorkDir}
              disabled={working}
            />
            <div className="flex items-center gap-2">
              <select
                aria-label="其他设计会话"
                value={additionalSession}
                onChange={(event) => setAdditionalSession(event.target.value)}
                className="min-w-0 flex-1 rounded-md border bg-background p-2 text-sm"
              >
                <option value="">选择其他已保存的设计</option>
                {sessions
                  .filter(
                    (session) =>
                      session.id !== selection.sessionId &&
                      !inspections.some((item) => item.sessionId === session.id)
                  )
                  .map((session) => (
                    <option key={session.id} value={session.id}>
                      {session.title}
                    </option>
                  ))}
              </select>
              <Button
                variant="outline"
                size="sm"
                disabled={!additionalSession}
                onClick={() =>
                  void run(async () => {
                    await inspect(additionalSession, "all")
                    setAdditionalSession("")
                  })
                }
              >
                添加页面
              </Button>
            </div>
            {inspections.map((item) => (
              <section key={item.sessionId} className="space-y-2 rounded-md border p-3">
                <h3 className="text-sm font-medium">
                  {sessions.find((session) => session.id === item.sessionId)?.title ??
                    selection.title}
                </h3>
                {item.error && <p className="text-sm text-destructive">{item.error}</p>}
                {item.pages.map((page) => (
                  <div key={page.pageKey} className="space-y-1 text-sm">
                    <label className="flex flex-wrap items-center gap-2">
                      <input
                        type="checkbox"
                        disabled={page.state !== "ready" || !page.snapshotToken}
                        checked={selected.has(page.pageKey) && page.state === "ready"}
                        onChange={(event) =>
                          setSelected((current) => {
                            const next = new Set(current)
                            if (event.target.checked) next.add(page.pageKey)
                            else next.delete(page.pageKey)
                            return next
                          })
                        }
                      />
                      {page.title}
                      {page.pageRole && (
                        <span className="rounded bg-secondary px-2 py-0.5 text-xs text-secondary-foreground">
                          {page.pageRole === "insight" ? "设计洞察" : page.pageRole === "screen" ? "主页面" : page.pageRole === "guide" ? "操作说明" : page.pageRole === "modal" ? "弹层" : "画布"}
                        </span>
                      )}
                      {page.displayLabel && page.displayLabel !== page.title && (
                        <span className="text-xs text-muted-foreground">{page.displayLabel}</span>
                      )}
                      {page.selector.kind === "html" && page.selector.variationId
                        ? ` · 方案 ${page.selector.variationId.toUpperCase()}`
                        : ""}
                      {page.generationScope && (
                        <span className="rounded bg-primary/10 px-2 py-0.5 text-xs text-primary">
                          {page.generationScope === "full" ? "全部内容" : "仅变更内容"}
                        </span>
                      )}
                      <span className="text-xs text-muted-foreground">
                        {designSourceStateLabel[page.state]}
                        {page.changeCount !== undefined ? ` · ${page.changeCount} 项变更` : ""}
                      </span>
                    </label>
                    {page.diagnostics?.map((diagnostic) => (
                      <p key={diagnostic} className="text-xs text-muted-foreground">
                        {diagnostic}
                      </p>
                    ))}
                  </div>
                ))}
                {item.pages.some((page) => page.state === "baseline_missing") && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => recoverBaseline(item.sessionId)}
                  >
                    选择原始导入文件
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    void run(async () => {
                      if (item.sessionId === selection.sessionId) await selection.flush()
                      await inspect(item.sessionId, "keep")
                    })
                  }
                >
                  重新检查
                </Button>
              </section>
            ))}
            {existing && (
              <div className="flex items-center gap-2 text-sm">
                {associated.length > 1 ? (
                  <select
                    aria-label="已关联的需求"
                    className="min-w-0 flex-1 rounded border bg-background p-2"
                    value={existing.reqId}
                    onChange={(event) => setExistingId(event.target.value)}
                  >
                    {associated.map((item) => (
                      <option key={item.reqId} value={item.reqId}>
                        {item.title}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="flex-1 truncate">已关联需求 · {existing.title}</span>
                )}
                <Button variant="outline" size="sm" onClick={() => openRequirement(existing.reqId)}>
                  查看需求
                </Button>
              </div>
            )}
          </fieldset>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={working} onClick={onClose}>
              取消
            </Button>
            <Button
              disabled={
                working ||
                !workDir ||
                !systemId ||
                !title.trim() ||
                selectedPages.length === 0 ||
                selectedPages.length > 12
              }
              onClick={submit}
            >
              {working ? "处理中…" : existing ? "新建另一份" : "生成需求"}
            </Button>
          </DialogFooter>
          {selectedPages.length > 12 && (
            <p className="text-xs text-destructive">每次最多选择 12 个页面。</p>
          )}
        </DialogContent>
      </Dialog>
      {choosingSystem && (
        <SystemSelectionDialog
          initialSystemId={systemId}
          onCancel={() => setChoosingSystem(false)}
          confirmLabel="确认系统"
          onConfirm={(id, domain) => {
            setSystemId(id)
            setDomainSelection(domain)
            setChoosingSystem(false)
          }}
        />
      )}
    </>
  )
}
