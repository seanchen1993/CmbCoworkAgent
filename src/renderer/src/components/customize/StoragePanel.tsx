import { ThreadStoragePanel } from "./ThreadStoragePanel"
import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import type { StorageSettingsState } from "../../../../shared/storage-settings"
import type {
  StorageCleanupPreview,
  StorageUsageReport
} from "../../../../shared/storage-management"

function size(bytes: number | null): string {
  if (bytes === null) return "未知"
  const unit = ["B", "KiB", "MiB", "GiB", "TiB"]
  const index = bytes > 0 ? Math.min(unit.length - 1, Math.floor(Math.log2(bytes) / 10)) : 0
  return (
    (bytes / 1024 ** index).toLocaleString("zh-CN", { maximumFractionDigits: 2 }) +
    " " +
    unit[index]
  )
}

const categories: Record<string, string> = {
  threads: "会话检查点",
  "git-hooks": "Git 事件",
  databases: "主数据库与备份",
  projects: "项目会话文件",
  traces: "运行跟踪",
  agents: "用户智能体",
  browser: "浏览器脚本",
  "lsp-vsix": "语言服务扩展",
  "lsp-runtime": "语言服务运行时",
  "lsp-data": "语言服务数据",
  "lsp-shared-index": "语言服务共享索引",
  logs: "日志",
  other: "其他"
}

export function StoragePanel(): React.JSX.Element {
  const api = window.api.storageManagement
  const [state, setState] = useState<StorageSettingsState>()
  const [usage, setUsage] = useState<StorageUsageReport>()
  const [preview, setPreview] = useState<StorageCleanupPreview>()
  const [working, setWorking] = useState("")
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")
  const mounted = useRef(false)
  const action = useRef("")
  const perform = async (name: string, operation: () => Promise<void>) => {
    if (action.current) return
    action.current = name
    setWorking(name)
    setMessage("")
    setError("")
    try {
      await operation()
    } catch (reason) {
      if (mounted.current) setError(String(reason instanceof Error ? reason.message : reason))
    } finally {
      action.current = ""
      if (mounted.current) setWorking("")
    }
  }
  useEffect(() => {
    mounted.current = true
    let live = true
    api
      .state()
      .then((value) => {
        if (live) setState(value)
      })
      .catch((reason) => {
        if (live) setError(String(reason))
      })
    return () => {
      mounted.current = false
      live = false
      if (action.current === "scan") void api.cancelScan().catch(() => {})
    }
  }, [api])
  const rescan = async () => {
    const report = await api.scan()
    if (mounted.current) setUsage(report)
  }
  const busy = Boolean(working)
  const phase = state?.migration.phase
  const canMove =
    state?.windows &&
    state.source !== "environment" &&
    ["idle", "cancelled", "released", "completed"].includes(phase ?? "")
  return (
    <div className="min-w-0 flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-3xl space-y-6">
        <h2 className="text-xl font-semibold">存储管理</h2>
        {error && (
          <p role="alert" className="break-words text-sm text-destructive">
            {error}
          </p>
        )}
        {message && (
          <p role="status" className="text-sm">
            {message}
          </p>
        )}
        {!state && (
          <Button
            disabled={busy}
            onClick={() => void perform("state", async () => setState(await api.state()))}
          >
            读取存储位置
          </Button>
        )}
        {state && (
          <section className="space-y-3 rounded-lg border p-4">
            <h3 className="font-medium">应用数据目录</h3>
            <p className="select-text break-all font-mono text-sm">{state.root}</p>
            <p className="text-sm text-muted-foreground">
              {
                {
                  default: "当前使用用户目录下的默认位置。",
                  environment: "由部署环境变量 CMB_COWORK_AGENT_HOME 管理。",
                  selection: "当前使用已选择的数据位置。"
                }[state.source]
              }
            </p>
            <div className="flex flex-wrap gap-2">
              {canMove && (
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void perform("move", async () => {
                      await api.move()
                      setState(await api.state())
                    })
                  }
                >
                  迁移整个应用数据目录
                </Button>
              )}
              {phase === "prepared" && (
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void perform("cancel", async () => {
                      await api.cancelMove()
                      setState(await api.state())
                    })
                  }
                >
                  取消待执行迁移
                </Button>
              )}
              {state.oldCopies.map((copy) => (
                <div key={copy.id} className="space-y-1">
                  <p className="break-all text-xs">旧副本 {copy.source}</p>
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      void perform("release", async () => {
                        const result = await api.release(copy.id)
                        if (result)
                          setMessage(
                            `已移除 ${result.removedFiles} 个旧文件（${size(result.releasedBytes)}），保留 ${result.preservedFiles} 个文件。` +
                              (result.unverifiedTargetFiles
                                ? `其中 ${result.unverifiedTargetFiles} 个文件在当前位置缺少匹配的副本，已保留在原位置。`
                                : "")
                          )
                        setState(await api.state())
                      })
                    }
                  >
                    释放旧副本
                  </Button>
                </div>
              ))}
            </div>
            {working === "move" && (
              <p role="status" className="text-sm">
                正在检查迁移位置和磁盘空间…
              </p>
            )}
            {state.migration.error && (
              <p role="alert" className="text-sm text-destructive">
                {state.migration.error}
              </p>
            )}
            {state.migration.warning && (
              <p role="alert" className="text-sm">
                {state.migration.warning}
              </p>
            )}
            <details className="text-xs text-muted-foreground">
              <summary>系统目录</summary>
              <p className="mt-2 break-all">Electron 配置 {state.profile}</p>
              <p className="break-all">临时目录 {state.temporary}</p>
            </details>
          </section>
        )}
        {working === "会话存储" && <p role="status" className="text-sm">正在核对会话存储信息…</p>}
        {canMove && state && <ThreadStoragePanel primary={state.root} busy={busy} perform={perform} size={size} />}
        <section className="space-y-3 rounded-lg border p-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-medium">空间占用</h3>
            {working === "scan" ? (
              <Button
                variant="outline"
                onClick={() => void api.cancelScan().catch((reason) => setError(String(reason)))}
              >
                取消统计
              </Button>
            ) : (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void perform("scan", rescan)}
              >
                统计用量
              </Button>
            )}
          </div>
          {usage && (
            <>
              <p className="text-sm">
                应用数据目录内文件合计 {size(usage.logicalBytes)}，硬链接去重后 {size(usage.uniqueBytes)}，卷可用{" "}
                {size(usage.freeBytes)}。
              </p>
              <div className="divide-y">
                {usage.categories.map((row) => (
                  <div className="flex justify-between py-1 text-sm" key={row.key}>
                    <span>{categories[row.key] ?? row.key}</span>
                    <span>{size(row.bytes)}</span>
                  </div>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">
                {new Date(usage.scannedAt).toLocaleString()} 统计，跳过 {usage.skippedEntries} 项。
              </p>
              <p className="text-sm">
                Git 待处理事件 {usage.ready.count} 个
                {usage.ready.oldestAt
                  ? "，最早于 " + new Date(usage.ready.oldestAt).toLocaleString()
                  : ""}
                。
              </p>
              {usage.additionalLocations.length > 0 && (
                <div className="space-y-2">
                  <h4 className="text-sm font-medium">其他配置的数据位置</h4>
                  {usage.additionalLocations.map((row) => (
                    <div key={row.path} className="text-sm">
                      <p>
                        {row.stores
                          .map((key) =>
                            key === "traces" ? "独立跟踪目录" : (categories[key] ?? key)
                          )
                          .join("、")}
                        {" · "}
                        {size(row.bytes)}（跳过 {row.skippedEntries} 项）
                      </p>
                      <p className="select-text break-all font-mono text-xs">{row.path}</p>
                      {row.includedIn && (
                        <p className="break-all text-xs text-muted-foreground">
                          已计入 {row.includedIn}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {usage.threads.length > 0 && (
                <details>
                  <summary className="text-sm">按会话查看占用</summary>
                  {usage.threads.map((row) => (
                    <div className="mt-1 flex justify-between gap-2 text-xs" key={row.threadId}>
                      <span className="break-all">{row.threadId}</span>
                      <span className="shrink-0">{size(row.bytes)}</span>
                    </div>
                  ))}
                </details>
              )}
            </>
          )}
        </section>
        <section className="space-y-3 rounded-lg border p-4">
          <h3 className="font-medium">Git 事件归档</h3>
          <p className="text-sm text-muted-foreground">
            可清理至少 30 天无修改的已处理或已跳过归档。待处理事件和去重记录继续保留。
          </p>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() =>
              void perform("preview", async () => setPreview(await api.previewCleanup()))
            }
          >
            预览可清理归档
          </Button>
          {preview && (
            <div className="space-y-2 text-sm">
              <p>
                本批可清理 {preview.eligibleCount} 项，共 {size(preview.eligibleBytes)}。跳过{" "}
                {preview.skippedEntries} 项。
              </p>
              {preview.eligibleCount > 0 && (
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void perform("clean", async () => {
                      const result = await api.clean(preview.token)
                      if (!result) return
                      setPreview(undefined)
                      setUsage(undefined)
                      setMessage(
                        `已移除 ${result.removedCount} 项（${size(result.removedBytes)}），跳过 ${result.skippedCount} 项，失败 ${result.failedCount} 项。卷可用空间从 ${size(result.freeBytesBefore)} 变为 ${size(result.freeBytesAfter)}。`
                      )
                    })
                  }
                >
                  清理本批归档
                </Button>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
