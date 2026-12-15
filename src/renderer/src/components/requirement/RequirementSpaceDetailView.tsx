import { useEffect, useState } from "react"
import {
  ArrowLeft,
  FileText,
  Loader2,
  LockKeyhole,
  PenTool,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
  UserPlus
} from "lucide-react"
import { toast } from "sonner"
import {
  leanstarRequirementsApi,
  type RichComponent,
  type RequirementDetail,
  type RequirementDocumentContent
} from "@/api/leanstar-requirements"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog"
import { HtmlThumbnailPreview } from "@/components/ui/html-thumbnail-preview"
import { MarkdownPreview } from "@/components/ui/MarkdownPreview/MarkdownPreview"
import { findRequirementDesignEntry } from "@/lib/requirement-design-entry"
import { isCanvasPrototypeFile } from "./requirement-data"
import type { RequirementRecord } from "./requirement-data"
import { RequirementDevelopmentActions } from "./RequirementDevelopmentActions"
import { isRequirementDevelopmentUnavailable } from "./requirement-persona"
import {
  cacheRichComponent,
  getCachedRichComponent,
  richComponentCacheKey
} from "@/lib/requirement-rich-component-cache"
import { REQUIREMENT_ACTION_HINTS, RequirementActionButton } from "./RequirementActionButton"
import { RequirementSpaceStatusTag } from "./RequirementSpaceStatusTag"
import { RequirementSpacePeople } from "./RequirementSpacePeople"

function isPermissionDeniedError(reason: unknown): boolean {
  if ((reason as { code?: unknown })?.code === "LRDFA02") return true
  const message = reason instanceof Error ? reason.message : String(reason ?? "")
  return message.includes("无权限") || message.includes("操作无权限")
}

function normalizeLeanstarMarkdown(value: string): string {
  const lines = value.split("\n")
  return lines
    .map((line, index) => {
      if (!/^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/.test(line)) return line
      const previous = lines[index - 1]?.trim() || ""
      if (previous.startsWith("|") && previous.endsWith("|")) return line
      const cells = Math.max(1, (line.match(/\|/g)?.length ?? 2) - 1)
      return `| ${Array.from({ length: cells }, () => "").join(" | ")} |\n${line}`
    })
    .join("\n")
}

function renderRichComponent(
  markdown: string,
  component: RichComponent,
  url: string,
  description?: string
): string {
  const escapedId = component.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const resource = component.resourceName || "附件"
  const isImage =
    (component.type || "").toUpperCase().includes("IMAGE") || /图片|image/i.test(resource)
  const rendered = isImage ? `![${resource}](${url})` : `[下载 ${resource}](${url})`
  const withDescription = description
    ? `${rendered}\n\n> **${resource}描述：** ${description.replace(/\n/g, " ")}`
    : rendered
  return markdown.replace(
    new RegExp(`!\\[[^\\]]*\\]\\((?:pic)?${escapedId}\\)`, "g"),
    withDescription
  )
}

function renderRichComponentError(
  markdown: string,
  component: RichComponent,
  message: string
): string {
  const escapedId = component.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return markdown.replace(
    new RegExp(`!\\[[^\\]]*\\]\\((?:pic)?${escapedId}\\)`, "g"),
    `> 无法获取到本资源（${component.resourceName || "附件"}）的数据，因为：${message}`
  )
}

export function RequirementSpaceDetailView({
  requirement,
  onDesignRequirement,
  onResetDesign,
  onUploadHtml,
  onStartDevelopment,
  onContinueDevelopment,
  onResetDevelopment,
  onBack
}: {
  requirement: RequirementRecord
  onDesignRequirement: (requirement: RequirementRecord, content?: string) => Promise<void>
  onResetDesign: () => void | Promise<void>
  onUploadHtml: () => boolean | Promise<boolean>
  onStartDevelopment: () => void | Promise<void>
  onContinueDevelopment: (threadId: string) => void | Promise<void>
  onResetDevelopment: () => void | Promise<void>
  onBack: () => void
}): React.JSX.Element {
  const [detail, setDetail] = useState<RequirementDetail | null>(null)
  const [document, setDocument] = useState<RequirementDocumentContent | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [permissionDenied, setPermissionDenied] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)
  const [renderedContent, setRenderedContent] = useState("")
  const [prototypeHtml, setPrototypeHtml] = useState("")
  const [designResetOpen, setDesignResetOpen] = useState(false)
  const [designResetting, setDesignResetting] = useState(false)
  const [htmlUploading, setHtmlUploading] = useState(false)
  const [prototypeAccessDenied, setPrototypeAccessDenied] = useState(false)
  const [reauthorizingHtml, setReauthorizingHtml] = useState(false)
  const designBinding = findRequirementDesignEntry(requirement.id)
  const isUploadedHtml = designBinding?.origin === "uploaded"

  useEffect(() => {
    let cancelled = false
    const htmlFile = designBinding?.htmlFile?.trim()
    if (!htmlFile || !/\.html?$/i.test(htmlFile)) {
      setPrototypeHtml("")
      setPrototypeAccessDenied(false)
      return
    }
    void window.api.file.readText(htmlFile).then((result) => {
      if (cancelled) return
      if (result.success) {
        setPrototypeAccessDenied(false)
        setPrototypeHtml(result.content || "")
      } else {
        setPrototypeAccessDenied(result.errorCode === "ACCESS_DENIED")
        setPrototypeHtml("")
      }
    })
    return () => {
      cancelled = true
    }
  }, [designBinding?.htmlFile, reloadToken])

  useEffect(() => {
    let cancelled = false
    const code = requirement.sourceName.trim()
    setDetail(null)
    void Promise.allSettled([
      leanstarRequirementsApi.getRequirementDetail(code),
      leanstarRequirementsApi.getRequirementDocumentContent(code)
    ])
      .then(([detailResult, documentResult]) => {
        if (cancelled) return
        const denied = [detailResult, documentResult].some(
          (result) => result.status === "rejected" && isPermissionDeniedError(result.reason)
        )
        setPermissionDenied(denied)
        if (detailResult.status === "fulfilled") setDetail(detailResult.value)
        if (documentResult.status === "fulfilled") {
          setDocument(documentResult.value)
          setRenderedContent(
            normalizeLeanstarMarkdown(documentResult.value?.documentTextContent?.trim() || "")
          )
        }
        const unexpectedError = [detailResult, documentResult].find(
          (result) => result.status === "rejected" && !isPermissionDeniedError(result.reason)
        )
        if (unexpectedError?.status === "rejected") throw unexpectedError.reason
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : "加载需求详情失败")
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
          setRefreshing(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [requirement, reloadToken])

  useEffect(() => {
    const components = document?.richComponents ?? []
    if (!components.length || permissionDenied) return
    let cancelled = false
    const code = document?.code?.trim() || requirement.sourceName.trim()
    void (async () => {
      let descriptions = new Map<string, string>()
      try {
        descriptions = await leanstarRequirementsApi.getMultimodalComponentDescriptions(components)
      } catch {
        // Binary resources remain useful even when multimodal descriptions are unavailable.
      }
      let next = normalizeLeanstarMarkdown(document?.documentTextContent?.trim() || "")
      for (const component of components) {
        if (cancelled) return
        const key = richComponentCacheKey(code, component)
        const cached = getCachedRichComponent(key)
        try {
          const url =
            cached?.url ||
            URL.createObjectURL(
              await leanstarRequirementsApi.downloadRichComponent(component, code)
            )
          const description = cached?.description || descriptions.get(component.id)
          if (!cached) cacheRichComponent(key, { url, description })
          next = renderRichComponent(next, component, url, description)
        } catch (reason) {
          const message = reason instanceof Error ? reason.message : "未知错误"
          next = renderRichComponentError(next, component, message)
          if (!cancelled) setRenderedContent(next)
          return
        }
        if (!cancelled) setRenderedContent(next)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [document, permissionDenied, requirement.sourceName])

  const title = document?.title?.trim() || detail?.title?.trim() || requirement.title
  const content =
    renderedContent || normalizeLeanstarMarkdown(document?.documentTextContent?.trim() || "")
  const ownerName = requirement.owner?.name.trim()
  const hasPrototypePreview = Boolean(prototypeHtml && designBinding?.htmlFile)
  const prototypeActions = (
    <>
      {designBinding?.htmlId ? (
        <RequirementActionButton
          type="button"
          variant="outline"
          size="sm"
          className="h-7 gap-1 px-2 text-[11px] text-destructive hover:text-destructive"
          hint={
            isUploadedHtml
              ? "仅解除所选 HTML 文件与当前需求的关联，不会删除原始文件。"
              : REQUIREMENT_ACTION_HINTS.resetDesign
          }
          onClick={() => setDesignResetOpen(true)}
        >
          <RotateCcw className="size-3" />
          重置
        </RequirementActionButton>
      ) : null}
      {!isUploadedHtml ? (
        <RequirementActionButton
          type="button"
          size="sm"
          className="h-7 text-xs"
          hint={
            permissionDenied
              ? "暂无该需求文件的查看权限，无法开始或继续设计。"
              : designBinding?.htmlId
                ? REQUIREMENT_ACTION_HINTS.continueDesign
                : REQUIREMENT_ACTION_HINTS.startDesign
          }
          onClick={() => void onDesignRequirement(requirement, content)}
          disabled={permissionDenied}
        >
          <PenTool className="mr-1.5 size-3.5" />
          {designBinding?.htmlId ? "继续设计" : "去设计"}
        </RequirementActionButton>
      ) : null}
      {!designBinding?.htmlFile ? (
        <RequirementActionButton
          type="button"
          variant="outline"
          size="sm"
          className="h-7 text-xs"
          hint="上传本地 HTML 文件并在此预览。"
          disabled={htmlUploading}
          onClick={() => {
            setHtmlUploading(true)
            void Promise.resolve(onUploadHtml())
              .then((uploaded) => {
                if (uploaded) {
                  setReloadToken((value) => value + 1)
                  toast.success("HTML 原型已上传")
                }
              })
              .catch((uploadError) => {
                toast.error(uploadError instanceof Error ? uploadError.message : "上传 HTML 失败")
              })
              .finally(() => setHtmlUploading(false))
          }}
        >
          {htmlUploading ? (
            <Loader2 className="mr-1.5 size-3.5 animate-spin" />
          ) : (
            <Upload className="mr-1.5 size-3.5" />
          )}
          上传 HTML
        </RequirementActionButton>
      ) : null}
    </>
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background-elevated">
      <header className="flex min-h-12 shrink-0 items-center gap-3 border-b border-border bg-background-elevated px-5 py-1">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-8"
          onClick={onBack}
          aria-label="返回需求列表"
        >
          <ArrowLeft className="size-4" />
        </Button>
        <div className="flex min-w-0 flex-1 items-center gap-2 whitespace-nowrap">
          <span className="shrink-0 rounded-md border border-primary/25 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
            需求空间3.0
          </span>
          <h2 className="truncate text-sm font-semibold text-foreground">{title}</h2>
          {requirement.status ? <RequirementSpaceStatusTag status={requirement.status} /> : null}
          <RequirementSpacePeople detail={detail} />
          {requirement.owner ? (
            <span className="text-[11px] text-muted-foreground">
              需求用户：{requirement.owner.name} / {requirement.owner.id}
            </span>
          ) : null}
        </div>
        <div className="shrink-0">
          <RequirementDevelopmentActions
            requirement={requirement}
            onStartDevelopment={onStartDevelopment}
            onContinueDevelopment={onContinueDevelopment}
            onResetDevelopment={onResetDevelopment}
            disabledReason={
              permissionDenied ? "暂无该需求文件的查看权限，无法带入项目模式开发。" : undefined
            }
          />
        </div>
      </header>

      {loading ? (
        <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin text-primary" />
          正在加载需求详情
        </div>
      ) : error ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
          <p>{error}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setLoading(true)
              setError(null)
              setPermissionDenied(false)
              setReloadToken((value) => value + 1)
            }}
          >
            <RefreshCw className="mr-1.5 size-3.5" />
            重新加载
          </Button>
        </div>
      ) : (
        <main className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-auto p-2 lg:grid-cols-[minmax(0,1.08fr)_minmax(380px,0.92fr)]">
          <section className="flex min-h-[500px] min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-background-elevated">
            <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-4">
              <FileText className="size-4 text-primary" />
              <h3 className="text-sm font-semibold">需求文件预览</h3>
              <span className="ml-auto text-[11px] text-muted-foreground">只读</span>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {permissionDenied ? (
                <div className="flex h-full items-center justify-center bg-muted/20 px-6 py-10">
                  <div className="w-full max-w-lg overflow-hidden rounded-2xl border border-border/80 bg-background shadow-sm">
                    <div className="flex flex-col items-center border-b border-border/60 px-6 py-6 text-center">
                      <span className="flex size-11 items-center justify-center rounded-full bg-status-warning/10 text-status-warning ring-1 ring-status-warning/20">
                        <LockKeyhole className="size-5" />
                      </span>
                      <h4 className="mt-3 text-base font-semibold text-foreground">
                        暂时无法预览该需求文件
                      </h4>
                      <p className="mt-2 max-w-md text-sm leading-6 text-muted-foreground">
                        需求空间平台目前仅支持查看
                        <strong className="px-1 font-semibold text-foreground">“实施中”</strong>
                        状态的需求信息。其他状态暂时无法预览，请参考下方临时解决方案。
                      </p>
                    </div>
                    <div className="px-6 py-5">
                      <div className="flex items-start gap-3 rounded-xl border border-primary/15 bg-primary/5 px-4 py-3.5 text-left">
                        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                          <UserPlus className="size-4" />
                        </span>
                        <div className="min-w-0 text-sm leading-6 text-muted-foreground">
                          <p className="font-medium text-foreground">临时解决方案</p>
                          <p className="mt-1">
                            请联系需求负责人
                            {ownerName ? (
                              <strong className="mx-1 font-semibold text-primary">
                                {ownerName}
                              </strong>
                            ) : null}
                            ，请其将你添加为该需求的
                            <strong className="px-0.5 font-semibold text-foreground">参与人</strong>
                            。获得权限后，即可返回此处查看需求文件。
                          </p>
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="mt-4 w-full"
                        disabled={refreshing}
                        onClick={() => {
                          setRefreshing(true)
                          setError(null)
                          setReloadToken((value) => value + 1)
                        }}
                      >
                        {refreshing ? (
                          <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                        ) : (
                          <RefreshCw className="mr-1.5 size-3.5" />
                        )}
                        {refreshing ? "正在刷新" : "刷新需求信息"}
                      </Button>
                    </div>
                  </div>
                </div>
              ) : content ? (
                <MarkdownPreview
                  content={content}
                  showHeader={false}
                  showModeToggle={false}
                  whiteBackground
                  allowBlobUrls
                  className="min-h-full"
                />
              ) : (
                <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                  暂无可预览的需求文件内容
                </div>
              )}
            </div>
          </section>

          <section className="flex min-h-[500px] min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-background-elevated">
            <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-4 ">
              <PenTool className="size-4 text-primary" />
              <h3 className="text-sm font-semibold">原型预览</h3>
              {hasPrototypePreview ? (
                <div className="ml-auto flex items-center gap-2">{prototypeActions}</div>
              ) : null}
            </div>
            {isCanvasPrototypeFile(designBinding?.htmlFile) ? (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
                <p>画布原型请前往设计模式预览</p>
                {prototypeActions}
              </div>
            ) : prototypeHtml && designBinding?.htmlFile ? (
              <HtmlThumbnailPreview
                html={prototypeHtml}
                title={`原型预览 ${designBinding.htmlFile}`}
                browserUrl={designBinding.htmlFile}
                browserWorkspacePath={designBinding.workspacePath}
                fit="fill"
                className="min-h-0 flex-1"
              />
            ) : prototypeAccessDenied && designBinding?.htmlFile ? (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-8 text-center">
                <div className="flex size-14 items-center justify-center rounded-2xl bg-amber-500/10 text-amber-600">
                  <LockKeyhole className="size-6" />
                </div>
                <h4 className="mt-4 text-sm font-semibold">本地 HTML 需要重新授权读取</h4>
                <p className="mt-1.5 max-w-sm text-xs leading-5 text-muted-foreground">
                  重新选择一次原本地 HTML 文件即可恢复预览，不会重置或修改当前绑定关系。
                </p>
                <div className="mt-4 flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    className="h-7 text-xs"
                    disabled={reauthorizingHtml}
                    onClick={() => {
                      const targetPath = designBinding.htmlFile?.trim()
                      if (!targetPath) return
                      setReauthorizingHtml(true)
                      void window.api.file
                        .reauthorizePath({ targetPath, kind: "file" })
                        .then((result) => {
                          if (result.canceled) return
                          if (!result.success) {
                            toast.error(result.error || "重新授权失败")
                            return
                          }
                          setPrototypeAccessDenied(false)
                          setReloadToken((value) => value + 1)
                          toast.success("已恢复本地 HTML 预览授权")
                        })
                        .catch((err) => {
                          toast.error(err instanceof Error ? err.message : "重新授权失败")
                        })
                        .finally(() => setReauthorizingHtml(false))
                    }}
                  >
                    {reauthorizingHtml ? (
                      <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                    ) : (
                      <LockKeyhole className="mr-1.5 size-3.5" />
                    )}
                    重新授权预览
                  </Button>
                  {prototypeActions}
                </div>
              </div>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-8 text-center">
                <div className="flex size-14 items-center justify-center rounded-2xl bg-primary/10 text-primary">
                  <PenTool className="size-6" />
                </div>
                <h4 className="mt-4 text-sm font-semibold">暂无可预览的原型</h4>
                <p className="mt-1.5 max-w-sm text-xs leading-5 text-muted-foreground">
                  {isUploadedHtml
                    ? "当前原型来自本地 HTML，可预览并带入开发；如需更换，请先重置。"
                    : designBinding?.htmlId
                      ? "原型正在设计中，完成后即可在此预览效果。"
                      : isRequirementDevelopmentUnavailable()
                        ? "你可以基于当前需求创建并持续完善原型设计，完成后即可在此预览效果。"
                        : "原型设计并非开发的必需步骤。你可以直接点击页面上方的“去开发”，前往项目模式开始开发；也可以先完善原型，再进入开发。"}
                </p>
                <div className="mt-4 flex items-center gap-2">{prototypeActions}</div>
              </div>
            )}
          </section>
        </main>
      )}
      <Dialog
        open={designResetOpen}
        onOpenChange={(open) => {
          if (!designResetting) setDesignResetOpen(open)
        }}
      >
        <DialogContent className="rounded-2xl sm:max-w-[460px]">
          <DialogHeader>
            <DialogTitle>
              {isUploadedHtml ? "确认删除上传的 HTML？" : "确认重置原型设计？"}
            </DialogTitle>
            <DialogDescription className="pt-2 leading-6">
              {isUploadedHtml
                ? "重置后仅解除所选 HTML 文件与当前需求的关联，不会删除或修改原始本地文件。"
                : "重置后将删除工作区中与该原型相关的文件和文件夹，同时删除关联的设计会话及全部历史记录。此操作不可恢复。"}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={designResetting}
              onClick={() => setDesignResetOpen(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={designResetting}
              onClick={() => {
                setDesignResetting(true)
                void Promise.resolve(onResetDesign())
                  .then(() => {
                    setPrototypeHtml("")
                    setReloadToken((value) => value + 1)
                    setDesignResetOpen(false)
                    toast.success("原型设计已重置")
                  })
                  .catch((error) => {
                    toast.error(error instanceof Error ? error.message : "重置原型设计失败")
                  })
                  .finally(() => setDesignResetting(false))
              }}
            >
              {designResetting ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Trash2 className="size-3.5" />
              )}
              确认重置
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
