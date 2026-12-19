import { useEffect, useState } from "react"
import { Chrome, SquareArrowOutUpRight } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { LocalChromeStatus } from "../../../../shared/browser-types"

export function useLocalChromeStatus(
  threadId?: string | null,
  includeUnowned = false
): LocalChromeStatus | undefined {
  const owner = threadId ?? null
  const [snapshot, setSnapshot] = useState<{ owner: string | null; status: LocalChromeStatus }>()
  const api = window.api?.browser
  const enabled = Boolean(threadId) || includeUnowned

  useEffect(() => {
    const readStatus = api?.getLocalChromeStatus
    if (!enabled || !readStatus) return
    let revision = 0
    function apply(status: LocalChromeStatus): void {
      setSnapshot({ owner, status })
    }
    const refresh = (): void => {
      const request = ++revision
      void readStatus(owner).then(
        (status) => { if (request === revision) apply(status) },
        () => { if (request === revision) apply("builtin-busy") }
      )
    }
    const offStatus = api?.onLocalChromeStatus?.((id, status) => {
      if (id !== owner) return
      revision++
      apply(status)
    })
    const offOwner = api?.onBuiltinBrowserOwnerChanged?.(refresh)
    refresh()
    return () => {
      revision++
      offStatus?.()
      offOwner?.()
    }
  }, [api, owner, enabled])

  if (!enabled || !api?.getLocalChromeStatus) return "builtin"
  return snapshot?.owner === owner ? snapshot.status : undefined
}

export function ChromeSessionPanel({
  threadId,
  ready
}: {
  threadId: string
  ready: boolean
}): React.JSX.Element {
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState("")

  async function goToTab(): Promise<void> {
    if (!ready || opening) return
    setOpening(true)
    setError("")
    try {
      await window.api.browser.focusLocalChrome(threadId)
    } catch {
      setError("暂时无法切到该标签页，请确认它还在 Chrome 中打开。")
    } finally {
      setOpening(false)
    }
  }

  return (
    <div className="relative grid h-full min-h-0 place-items-center overflow-auto bg-white/80 px-4 py-5 backdrop-blur-md dark:bg-neutral-950/75">
      <div className="w-full max-w-[260px] space-y-3 rounded-xl border border-neutral-200/70 bg-transparent px-4 py-5 text-center text-slate-800 dark:border-neutral-700/60 dark:text-slate-100">
        <Chrome aria-hidden className="mx-auto size-6 text-slate-600 dark:text-slate-300" />
        <h2 className="text-sm font-semibold">正在操作本机 Chrome</h2>
        <p className="text-xs leading-5 text-slate-600 dark:text-slate-300" role="status">
          {ready
            ? "Agent 操作的是此会话在 Chrome 中的专属标签页。"
            : "本会话还没有可跳转的标签页。让 Agent 打开网页后即可跳转。"}
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="border-slate-300/75 bg-white/45 text-slate-800 hover:bg-white/75 hover:text-slate-900 dark:border-slate-600/75 dark:bg-slate-800/45 dark:text-slate-100 dark:hover:bg-slate-800/80"
          disabled={!ready || opening}
          onClick={() => void goToTab()}
        >
          <SquareArrowOutUpRight aria-hidden className="size-3.5" />
          {opening ? "正在跳转…" : "跳转到 Chrome 标签页"}
        </Button>
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
    </div>
  )
}
