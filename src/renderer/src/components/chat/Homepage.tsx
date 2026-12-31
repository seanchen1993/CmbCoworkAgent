import { ArrowUpRight } from "lucide-react"
import { useLayoutEffect, useRef, type ReactNode } from "react"
import { useAppStore } from "@/lib/store"
import thinkImage from "@/assets/think.webp"
import { openWelcomeMode } from "./welcome-home-actions"
import InteractiveHoverButton from "@/components/ui/fancy-interactive-hover-button"

const modes = [
  { mode: "bots", title: "Bots" },
  { mode: "product", title: "产品模式" },
  { mode: "design", title: "设计模式" },
  { mode: "harness", title: "项目模式" }
] as const

function HomepageModeActions() {
  return (
    <div
      className="mx-auto mt-6 flex max-w-4xl flex-wrap items-center justify-center gap-2.5 pb-1"
      aria-label="工作模式快速入口"
      data-homepage-modes
    >
      {modes.map(({ mode, title }) => (
        <InteractiveHoverButton
          key={mode}
          onClick={() => openWelcomeMode(mode)}
          endIcon={<ArrowUpRight className="size-3.5 shrink-0" strokeWidth={1.8} aria-hidden="true" />}
        >
          {title}
        </InteractiveHoverButton>
      ))}
    </div>
  )
}

/** Keep the same composer mounted when moving from the homepage into a conversation. */
export function Homepage({ active, hasMessages, threadId, children }: {
  active: boolean; hasMessages: boolean; threadId: string; children: ReactNode
}) {
  const enteredHomepage = useRef(false)
  useLayoutEffect(() => {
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
          data-homepage-header
        >
          让想法<img src={thinkImage} alt="" className="mx-1 inline-block size-[1.15em] object-contain align-middle" />启动，让成果发生
        </h1>
      )}
      {children}
      {active && <HomepageModeActions />}
    </>
  )
}
