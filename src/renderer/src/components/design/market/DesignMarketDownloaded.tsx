import {
  AlertTriangle,
  Copy,
  Download,
  ExternalLink,
  RefreshCw,
  RotateCcw,
  Trash2
} from "lucide-react"
import { Button } from "@/components/ui/button"
import type { LocalMarketAssetsState } from "../../../../../shared/design-market"
import { formatMarketVersion } from "../../../../../shared/design-market-semver"

export function DesignMarketDownloaded({
  onOpenNewDesign,
  downloaded,
  downloadingKey,
  onUpdateSystem,
  onUpdateTemplate,
  onRepairSystemForTemplate,
  onUninstallSystem,
  onRestoreSystem,
  onUninstallTemplate,
  onRestoreTemplate,
  onCopySystemLocal,
  onCopyTemplateLocal,
  onPreviewTemplate
}: {
  onOpenNewDesign?: (id: string) => void
  downloaded: LocalMarketAssetsState
  downloadingKey: string | null
  onUpdateSystem: (systemId: string) => void
  onUpdateTemplate: (templateId: string) => void
  onRepairSystemForTemplate: (templateId: string, versionId: string) => void
  onUninstallSystem: (entry: { localId: string; name: string; version: string }) => void
  onRestoreSystem: (localSystemId: string) => Promise<void>
  onUninstallTemplate: (entry: { localId: string; name: string; version: string }) => void
  onRestoreTemplate: (localTemplateId: string) => Promise<void>
  onCopySystemLocal: (localSystemId: string) => void
  onCopyTemplateLocal: (localTemplateId: string) => void
  onPreviewTemplate: (localTemplateId: string) => void
}): React.JSX.Element {
  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-foreground">
          已下载的设计系统（{downloaded.systems.length}）
        </h3>
        {downloaded.systems.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border bg-background-elevated p-6 text-xs text-muted-foreground">
            本机尚未下载设计市场的设计系统。
          </p>
        ) : (
          <div className="space-y-2.5">
            {downloaded.systems.map((sys) => (
              <div
                key={sys.localId}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-background-elevated px-4 py-3"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-foreground">{sys.name}</span>
                    <span className="rounded border border-border bg-muted/40 px-2 py-0.5 text-[11px] font-medium">
                      {formatMarketVersion(sys.version)}
                    </span>
                    {sys.updateAvailable && sys.latestMarketVersion && (
                      <span className="rounded bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary">
                        可更新至 {formatMarketVersion(sys.latestMarketVersion)}
                      </span>
                    )}
                    {sys.removedFromPicker && (
                      <span className="rounded bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                        已从选择器移除（历史设计仍可读）
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {sys.ownerName} · {sys.category}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {onOpenNewDesign && !sys.removedFromPicker && (
                    <Button type="button" size="sm" onClick={() => onOpenNewDesign(sys.localId)}>
                      用此系统新建设计
                    </Button>
                  )}
                  {sys.updateAvailable && !sys.removedFromPicker && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={Boolean(downloadingKey)}
                      onClick={() => onUpdateSystem(sys.systemId)}
                    >
                      <RefreshCw className="size-3.5" />
                      更新
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => onCopySystemLocal(sys.localId)}
                  >
                    <Copy className="size-3.5" />
                    另存为本地副本
                  </Button>
                  {sys.removedFromPicker && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => void onRestoreSystem(sys.localId)}
                    >
                      <RotateCcw className="size-3.5" />
                      恢复到选择器
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="border-destructive/30 text-destructive hover:bg-destructive/10"
                    onClick={() =>
                      onUninstallSystem({
                        localId: sys.localId,
                        name: sys.name,
                        version: sys.version
                      })
                    }
                  >
                    <Trash2 className="size-3.5" />
                    卸载
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-semibold text-foreground">
          已下载的模板（{downloaded.templates.length}）
        </h3>
        {downloaded.templates.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border bg-background-elevated p-6 text-xs text-muted-foreground">
            本机尚未下载设计市场的模板。
          </p>
        ) : (
          <div className="space-y-2.5">
            {downloaded.templates.map((tpl) => (
              <div
                key={tpl.localId}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-background-elevated px-4 py-3"
              >
                <div className="flex min-w-0 items-center gap-3">
                  {tpl.coverDataUrl && (
                    <img
                      src={tpl.coverDataUrl}
                      alt={tpl.name}
                      className="h-12 w-20 shrink-0 rounded border border-border object-cover object-top"
                    />
                  )}
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-foreground">{tpl.name}</span>
                      <span className="rounded border border-border bg-muted/40 px-2 py-0.5 text-[11px] font-medium">
                        {formatMarketVersion(tpl.version)}
                      </span>
                      {tpl.missingCompatibleSystem && (
                        <span className="inline-flex items-center gap-1 rounded border border-status-warning/40 bg-background px-2 py-0.5 text-[11px] font-medium text-foreground">
                          <AlertTriangle className="size-3" />
                          需补齐设计系统（{formatMarketVersion(tpl.minSystemVersion)}+）
                        </span>
                      )}
                      {tpl.updateAvailable && tpl.latestMarketVersion && (
                        <span className="rounded bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary">
                          可更新至 {formatMarketVersion(tpl.latestMarketVersion)}
                        </span>
                      )}
                      {tpl.removedFromPicker && (
                        <span className="rounded bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                          已从选择器移除
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      所属：{tpl.systemName} · 作者：{tpl.ownerName} · 入口：{tpl.defaultEntryPath}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {tpl.missingCompatibleSystem && !tpl.removedFromPicker && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={Boolean(downloadingKey)}
                      onClick={() => onRepairSystemForTemplate(tpl.templateId, tpl.versionId)}
                    >
                      <Download className="size-3.5" />
                      补齐设计系统
                    </Button>
                  )}
                  {tpl.updateAvailable && !tpl.removedFromPicker && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={Boolean(downloadingKey)}
                      onClick={() => onUpdateTemplate(tpl.templateId)}
                    >
                      <RefreshCw className="size-3.5" />
                      更新
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => onPreviewTemplate(tpl.localId)}
                  >
                    <ExternalLink className="size-3.5" />
                    交互预览
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => onCopyTemplateLocal(tpl.localId)}
                  >
                    <Copy className="size-3.5" />
                    另存为本地副本
                  </Button>
                  {tpl.removedFromPicker && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => void onRestoreTemplate(tpl.localId)}
                    >
                      <RotateCcw className="size-3.5" />
                      恢复到选择器
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="border-destructive/30 text-destructive hover:bg-destructive/10"
                    onClick={() =>
                      onUninstallTemplate({
                        localId: tpl.localId,
                        name: tpl.name,
                        version: tpl.version
                      })
                    }
                  >
                    <Trash2 className="size-3.5" />
                    卸载
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
