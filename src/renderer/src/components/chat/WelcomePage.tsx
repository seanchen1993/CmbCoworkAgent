import { lazy, Suspense, useEffect, useMemo, useState } from "react"
import { Bot, Boxes, ClipboardList } from "lucide-react"
import { marketApi, type MarketItem } from "../../api/market"
import { useAppStore } from "@/lib/store"
import {
  initializeRequirementProductState,
  setRequirementNavigation
} from "@/lib/requirement-product-store"
import type { SkillMetadata } from "@/types"

// Start downloading the scene alongside the chat UI. The module promise is reused
// whenever the welcome page mounts; the WebGL context itself is still short-lived.
const workspaceFactory3DModule = import("./WorkspaceFactory3D")
const WorkspaceFactory3D = lazy(() => workspaceFactory3DModule)

function SceneFallback() {
  const [showLoading, setShowLoading] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setShowLoading(true), 350)
    return () => window.clearTimeout(timer)
  }, [])
  return (
    <div className="grid h-full place-items-center text-xs text-muted-foreground">
      {showLoading ? "正在加载 3D 工作台…" : null}
    </div>
  )
}

type WelcomePageProps = {
  skills: SkillMetadata[]
  onUseSkill: (skill: SkillMetadata) => void
  onViewMoreSkills: () => void
}

const mockFeaturedSkillNames = [
  "frontend-design",
  "code-review-expert",
  "planning-with-files",
  "webapp-testing",
  "pdf",
  "xlsx",
  "pptx",
  "docx",
  "skill-creator",
  "mcp-builder",
  "security-review",
  "architecture-patterns"
]

export function WelcomePage({ skills, onUseSkill, onViewMoreSkills }: WelcomePageProps) {
  const [marketSkills, setMarketSkills] = useState<MarketItem[]>([])

  useEffect(() => {
    const controller = new AbortController()
    void marketApi
      .getSkills({ signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setMarketSkills(result.data ?? [])
      })
      .catch(() => undefined)
    return () => controller.abort()
  }, [])

  const featuredSkills = useMemo(() => {
    const byName = new Map(skills.map((skill) => [skill.name, skill]))
    const names = [
      ...marketSkills.filter((item) => item.featured === "精品").map((item) => item.name),
      ...mockFeaturedSkillNames,
      ...skills.map((skill) => skill.name)
    ]
    return [...new Set(names)]
      .map((name) => byName.get(name))
      .filter((skill): skill is SkillMetadata => Boolean(skill))
      .slice(0, 11)
  }, [marketSkills, skills])

  const openMode = (mode: "harness" | "design" | "bots") => {
    if (mode === "design") {
      initializeRequirementProductState()
      setRequirementNavigation(null)
    }
    useAppStore.getState().setMainView(mode)
  }

  return (
    <div className="mx-auto w-full max-w-[720px] px-3 pb-5 pt-4">
      <h1 className="mb-4 text-center text-xl font-semibold tracking-tight text-foreground">
        让想法启动，让成果发生
      </h1>

      <div className="relative h-[240px] overflow-hidden rounded-2xl border border-border/70 bg-transparent sm:h-[280px]">
        <Suspense fallback={<SceneFallback />}>
          <WorkspaceFactory3D height="100%" embed />
        </Suspense>
      </div>

      <p className="mt-3 text-center text-[11px] leading-5 tracking-wide text-muted-foreground">
        任务 → Bots → 需求 → 设计 → 开发 → 知识沉淀
      </p>

      <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
        {(
          [
            { mode: "harness", title: "项目模式", Icon: Boxes },
            { mode: "design", title: "产品模式", Icon: ClipboardList },
            { mode: "bots", title: "Bots", Icon: Bot }
          ] as const
        ).map(({ mode, title, Icon }) => (
          <button
            key={mode}
            type="button"
            onClick={() => openMode(mode)}
            className="inline-flex h-9 items-center justify-center gap-2 rounded-md border-2 border-foreground/70 bg-card px-4 text-xs font-medium text-foreground shadow-[3px_3px_0_var(--foreground)] transition-all hover:translate-x-[3px] hover:translate-y-[3px] hover:shadow-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Icon className="size-4 shrink-0" aria-hidden="true" />
            {title}
          </button>
        ))}
      </div>

      <section
        className="mx-auto mt-5 flex max-w-[660px] flex-wrap justify-center gap-2"
        aria-label="精品技能"
      >
        {featuredSkills.map((skill) => {
          const marketItem = marketSkills.find((item) => item.name === skill.name)
          return (
            <button
              key={skill.path}
              type="button"
              onClick={() => onUseSkill(skill)}
              className="max-w-full truncate rounded-md border border-border bg-transparent px-3 py-1.5 text-xs text-foreground transition-colors hover:border-foreground/60 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {marketItem?.chinese_name || skill.name}
            </button>
          )
        })}
        <button
          type="button"
          onClick={onViewMoreSkills}
          className="max-w-full rounded-md border border-border bg-transparent px-3 py-1.5 text-xs text-foreground transition-colors hover:border-foreground/60 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          查看更多精品技能 →
        </button>
      </section>
    </div>
  )
}
