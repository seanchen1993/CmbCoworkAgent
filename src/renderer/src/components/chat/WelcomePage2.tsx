import { useEffect, useMemo, useState } from "react"
import { marketApi, type MarketItem } from "../../api/market"
import { useAppStore } from "@/lib/store"
import {
  initializeRequirementProductState,
  setRequirementNavigation
} from "@/lib/requirement-product-store"
import type { SkillMetadata } from "@/types"
import { WelcomeFeatureJourney, type FeatureDestination } from "./WelcomeFeatureJourney"

type WelcomePage2Props = {
  skills: SkillMetadata[]
  onUseSkill: (skill: SkillMetadata) => void
  onViewMoreSkills: () => void
  onComposerSlotChange: (element: HTMLDivElement | null) => void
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

export function WelcomePage2({
  skills,
  onUseSkill,
  onViewMoreSkills,
  onComposerSlotChange
}: WelcomePage2Props) {
  const [marketSkills, setMarketSkills] = useState<MarketItem[]>([])
  const dashboardAllowed = useAppStore((state) => state.dashboardAllowed === true)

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

  const openFeature = (destination: FeatureDestination) => {
    if (destination === "chat") {
      document
        .querySelector<HTMLTextAreaElement>('[data-welcome-home="true"] textarea.composer-textarea')
        ?.focus()
      return
    }
    if (destination === "design" || destination === "design-mode") {
      initializeRequirementProductState()
      if (destination === "design-mode") {
        setRequirementNavigation({ target: "design", entries: [] })
        return
      }
      setRequirementNavigation(null)
    }
    useAppStore
      .getState()
      .setMainView(
        destination as Parameters<ReturnType<typeof useAppStore.getState>["setMainView"]>[0]
      )
  }

  return (
    <div data-welcome-page2 className="mx-auto flex w-full max-w-[920px] -translate-y-6 flex-col items-center gap-5 px-3 py-4">
      <WelcomeFeatureJourney
        onNavigate={openFeature}
        dashboardAllowed={dashboardAllowed}
        onComposerSlotChange={onComposerSlotChange}
      />

      <section
        className="mx-auto flex max-w-[660px] flex-wrap justify-center gap-2"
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
