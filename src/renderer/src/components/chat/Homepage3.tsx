import { ArrowUpRight } from "lucide-react"
import { useEffect, useRef, type ReactNode } from "react"
import { useAppStore } from "@/lib/store"
import thinkImage from "@/assets/think.webp"
import { openWelcomeMode } from "./welcome-home-actions"

const modes = [
  { mode: "bots", title: "Bots" },
  { mode: "product", title: "产品模式" },
  { mode: "design", title: "设计模式" },
  { mode: "harness", title: "项目模式" }
] as const

function Homepage3ModeActions() {
  const button =
    "inline-flex h-9 items-center justify-center gap-2 rounded-md border-2 border-foreground/70 bg-card px-3.5 text-xs font-medium text-foreground shadow-[3px_3px_0_var(--foreground)] transition-all hover:translate-x-[3px] hover:translate-y-[3px] hover:shadow-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
  return (
    <div
      className="mx-auto mt-8 flex max-w-4xl flex-wrap items-center justify-center gap-5 pb-1"
      aria-label="工作模式快速入口"
      data-homepage3-modes
    >
      {modes.map(({ mode, title }) => (
        <button key={mode} type="button" onClick={() => openWelcomeMode(mode)} className={button}>
          {title}
          <ArrowUpRight className="size-4" aria-hidden />
        </button>
      ))}
    </div>
  )
}

/** Keep the same composer mounted when moving from the homepage into a conversation. */
export function Homepage3({ active, hasMessages, threadId, children }: {
  active: boolean; hasMessages: boolean; threadId: string; children: ReactNode
}) {
  const enteredHomepage = useRef(false)
  useEffect(() => {
    const state = useAppStore.getState()
    if (state.mainView !== "thread" || state.currentThreadId !== threadId) return
    if (active) {
      enteredHomepage.current = true
      if (!state.rightPanelCollapsed) state.setRightPanelCollapsed(true)
    } else if (hasMessages && enteredHomepage.current) {
      enteredHomepage.current = false
      if (state.rightPanelCollapsed) state.setRightPanelCollapsed(false)
    }
  }, [active, hasMessages, threadId])
  return (
    <>
      {active && (
        <h1
          className="mx-auto mb-8 w-full max-w-4xl text-center text-[clamp(1.5rem,2.8vw,2.375rem)] font-semibold tracking-tight text-foreground"
          data-homepage3-header
        >
          让想法<img src={thinkImage} alt="" className="mx-1 inline-block size-[1.15em] object-contain align-middle" />启动，让成果发生
        </h1>
      )}
      {children}
      {active && <Homepage3ModeActions />}
    </>
  )
}
