import { useEffect, useRef } from "react"
import { AlertCircle } from "lucide-react"
import type { ProjectLoadError } from "@/lib/harness-ipc-error"

export function ProjectLoadErrorNotice({ error }: { error: ProjectLoadError }) {
  const lastLoggedError = useRef<ProjectLoadError | null>(null)
  useEffect(() => {
    if (lastLoggedError.current === error) return
    lastLoggedError.current = error
    console.error("[项目模式加载失败]", error)
  }, [error])

  return (
    <div className="flex items-start gap-2 rounded-xl border border-status-critical/30 bg-status-critical/10 px-4 py-3 text-sm text-status-critical shadow-sm">
      <AlertCircle className="mt-0.5 size-4 shrink-0" />
      <div>{error.message}</div>
    </div>
  )
}
