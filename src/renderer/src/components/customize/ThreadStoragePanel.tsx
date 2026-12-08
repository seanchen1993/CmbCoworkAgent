import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import type { ThreadLibraryState, ThreadStorageUsage } from "../../../../shared/storage-settings"

interface Props {
  primary: string
  busy: boolean
  perform: (name: string, action: () => Promise<void>) => Promise<void>
  size: (bytes: number) => string
}

export function ThreadStoragePanel({ primary, busy, perform, size }: Props) {
  const api = window.api.storageManagement
  const [state, setState] = useState<ThreadLibraryState>()
  const [rows, setRows] = useState<ThreadStorageUsage[]>()
  const [selected, setSelected] = useState<string[]>([])
  const [target, setTarget] = useState("")
  const [error, setError] = useState("")
  const [query, setQuery] = useState("")
  const [limit, setLimit] = useState(100)
  const refresh = async () => {
    setState(await api.threadLibraries())
    setError("")
  }
  useEffect(() => {
    let active = true
    api
      .threadLibraries()
      .then((value) => {
        if (active) setState(value)
      })
      .catch((e) => {
        if (active) setError(String(e))
      })
    return () => {
      active = false
    }
  }, [api, primary])
  const libraries = [{ root: primary, online: true }, ...(state?.libraries ?? [])]
  const scanned = rows?.filter((row) =>
    (row.title + row.id).toLowerCase().includes(query.trim().toLowerCase())
  )
  const run = (fn: () => Promise<void>) => void perform("会话存储", fn)
  const choices = libraries.map((lib) => (
    <option key={lib.root} value={lib.root} disabled={!lib.online}>
      {lib.root}
      {lib.online ? "" : "（离线）"}
    </option>
  ))
  return (
    <section className="space-y-3 rounded-lg border p-4">
      <h3 className="font-medium">会话存储</h3>
      <p className="text-sm text-muted-foreground">
        可以单独移动会话检查点、专属图片和项目会话文件。主数据库、共享文件及工作区仍在原位置。
      </p>
      {error && (
        <p role="alert">
          {error}{" "}
          <Button variant="outline" disabled={busy} onClick={() => run(refresh)}>
            重试
          </Button>
        </p>
      )}
      {state && (
        <>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await api.registerLibrary()
                await refresh()
              })
            }
          >
            添加会话存储位置
          </Button>
          <label className="block text-sm">
            新建会话的文件保存到
            <select
              aria-label="新建会话的文件保存到"
              className="mt-1 block w-full rounded border bg-background p-2"
              disabled={busy}
              value={state.defaultRoot}
              onChange={(event) => {
                const root = event.target.value
                run(async () => {
                  await api.defaultLibrary(root)
                  await refresh()
                })
              }}
            >
              {choices}
            </select>
          </label>
          {state.retainedCopies.map((path) => (
            <p key={path} className="break-all text-sm">
              已撤回的会话副本保存在 <span className="select-text">{path}</span>。核对后可手动归档或删除。
            </p>
          ))}
          {state.abandoned.map((receipt) => (
            <div key={receipt.id} className="break-all text-sm">
              {receipt.kind === "source"
                ? "已迁移的会话仍有待核验的旧副本：" + receipt.sources.join("、")
                : "已撤回的迁移仍有临时副本：" + receipt.target}
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await api.cleanThreadReceipt(receipt.id)
                    await refresh()
                  })
                }
              >
                接回原盘后清理
              </Button>
              {receipt.kind === "source" && (
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      await api.keepThreadCopies(receipt.id)
                      await refresh()
                    })
                  }
                >
                  保留旧副本并结束清理
                </Button>
              )}
            </div>
          ))}
          {state.libraries.length > 0 && (
            <div className="space-y-2">
              <h4 className="text-sm font-medium">移动历史会话</h4>
              <label className="block text-sm">
                目标位置
                <select
                  aria-label="目标位置"
                  className="mt-1 block w-full rounded border bg-background p-2"
                  value={target}
                  disabled={busy}
                  onChange={(event) => {
                    setTarget(event.target.value)
                    setSelected([])
                  }}
                >
                  <option value="">请选择</option>
                  {choices}
                </select>
              </label>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    const result = await api.listThreadStorage()
                    setRows(result)
                    setSelected([])
                    setLimit(100)
                    await refresh()
                  })
                }
              >
                {rows ? "重新统计会话大小" : "按大小列出会话"}
              </Button>
              {rows && (
                <>
                  <input
                    aria-label="搜索会话"
                    placeholder="搜索会话标题或 ID"
                    value={query}
                    className="w-full rounded border bg-background p-2 text-sm"
                    onChange={(event) => {
                      setQuery(event.target.value)
                      setLimit(100)
                    }}
                  />
                  <div className="max-h-72 overflow-y-auto">
                    {scanned?.slice(0, limit).map((row) => (
                      <label key={row.id} className="flex items-start gap-2 border-b py-2 text-sm">
                        <input
                          type="checkbox"
                          aria-label={row.title || row.id}
                          checked={selected.includes(row.id)}
                          disabled={busy || !target || Boolean(row.blocker) || row.root === target}
                          onChange={(event) => {
                            const checked = event.target.checked
                            setSelected((previous) =>
                              checked
                                ? [...previous, row.id]
                                : previous.filter((id) => id !== row.id)
                            )
                          }}
                        />
                        <span className="min-w-0 flex-1 break-all">
                          {row.title || row.id}
                          <small className="block text-muted-foreground">
                            {row.root} {row.blocker}
                          </small>
                        </span>
                        <span>{size(row.bytes)}</span>
                      </label>
                    ))}
                    {!scanned?.length && <p className="text-sm">没有符合条件的会话。</p>}
                    {(scanned?.length ?? 0) > limit && (
                      <Button variant="outline" onClick={() => setLimit(limit + 100)}>
                        显示更多
                      </Button>
                    )}
                  </div>
                  <Button
                    disabled={busy || !target || !selected.length}
                    onClick={() => run(() => api.moveThreads(selected, target))}
                  >
                    预览移动{selected.length ? `（${selected.length} 个会话）` : ""}
                  </Button>
                </>
              )}
            </div>
          )}
        </>
      )}
    </section>
  )
}
