import {
  BarChart3,
  Bot,
  Boxes,
  ChevronLeft,
  ChevronRight,
  ClipboardList,
  Clock3,
  Layers3,
  MessageSquareText,
  ShoppingBag
} from "lucide-react"
import type { LucideIcon } from "lucide-react"
import { useState } from "react"
import { WelcomeAgentState, type AgentStatus } from "./WelcomeAgentState"
import "./welcome-feature-journey.css"

export type FeatureDestination =
  | "chat"
  | "bots"
  | "design"
  | "design-mode"
  | "harness"
  | "scheduled"
  | "market"
  | "dashboard"

type Feature = {
  title: string
  description: string
  icon: LucideIcon
  destination: FeatureDestination
}

type Stage = {
  number: string
  title: string
  summary: string
  features: Feature[]
}

const stages: Stage[] = [
  {
    number: "01",
    title: "发起",
    summary: "从想法和协作开始",
    features: [
      {
        title: "对话",
        description: "提出问题、描述目标，或直接让 Agent 开始处理任务。",
        icon: MessageSquareText,
        destination: "chat"
      },
      {
        title: "Bots",
        description: "通过专属 Bot 协作，让任务在日常沟通中持续推进。",
        icon: Bot,
        destination: "bots"
      }
    ]
  },
  {
    number: "02",
    title: "定义",
    summary: "把需求变成可执行方案",
    features: [
      {
        title: "产品模式",
        description: "澄清需求，形成 PRD 与功能清单，为设计和开发准备依据。",
        icon: ClipboardList,
        destination: "design"
      },
      {
        title: "设计模式",
        description: "从空白或已有需求出发，制作、预览并迭代页面原型。",
        icon: Layers3,
        destination: "design-mode"
      }
    ]
  },
  {
    number: "03",
    title: "交付",
    summary: "执行、跟踪并复用任务",
    features: [
      {
        title: "项目模式",
        description: "围绕项目与特性组织开发，管理工作区、任务执行和交付。",
        icon: Boxes,
        destination: "harness"
      },
      {
        title: "自动化",
        description: "把周期性工作设为自动任务，按计划执行并查看结果。",
        icon: Clock3,
        destination: "scheduled"
      }
    ]
  },
  {
    number: "04",
    title: "沉淀",
    summary: "让成果进入下一轮",
    features: [
      {
        title: "应用市场",
        description: "发现并安装技能、插件与连接器，把成熟能力用于新任务。",
        icon: ShoppingBag,
        destination: "market"
      },
      {
        title: "运营面板",
        description: "查看使用与成果数据，发现值得复用和改进的实践。",
        icon: BarChart3,
        destination: "dashboard"
      }
    ]
  }
]

type Props = {
  onNavigate: (destination: FeatureDestination) => void
  dashboardAllowed: boolean
  onComposerSlotChange: (element: HTMLDivElement | null) => void
}

const previewStatus: Record<FeatureDestination, AgentStatus> = {
  chat: "idle",
  bots: "thinking",
  design: "needs-input",
  "design-mode": "thinking",
  harness: "working",
  scheduled: "working",
  market: "complete",
  dashboard: "complete"
}

export function WelcomeFeatureJourney({
  onNavigate,
  dashboardAllowed,
  onComposerSlotChange
}: Props) {
  const [activeFeature, setActiveFeature] = useState<Feature | null>(null)
  const [page, setPage] = useState(0)
  const features = stages
    .flatMap((stage) => stage.features)
    .filter((feature) => feature.destination !== "dashboard" || dashboardAllowed)
  const pageSize = 5
  const pageCount = Math.ceil(features.length / pageSize)
  const visibleFeatures = features.slice(page * pageSize, (page + 1) * pageSize)

  return (
    <section className="w-full" aria-label="功能全景">
      <div className="welcome-journey-preview mx-auto w-full bg-transparent px-4">
        <WelcomeAgentState
          status={activeFeature ? previewStatus[activeFeature.destination] : "thinking"}
          label={activeFeature?.title ?? "随时开始"}
          description={activeFeature?.description ?? "从一个想法出发，连接每一步工作。"}
        />
      </div>

      <div className="mt-1 flex w-full items-center gap-2" aria-label="功能入口">
        <button
          type="button"
          aria-label="上一页功能"
          disabled={page === 0}
          onClick={() => {
            setPage(page - 1)
            setActiveFeature(null)
          }}
          className="grid size-8 shrink-0 place-items-center rounded-full border border-border bg-card text-foreground disabled:opacity-35"
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
        </button>
        <div className="flex min-w-0 flex-1 items-center justify-center gap-2 overflow-x-auto py-1">
          {visibleFeatures.map((feature) => (
            <button
              key={feature.title}
              type="button"
              onMouseEnter={() => setActiveFeature(feature)}
              onMouseLeave={() => setActiveFeature(null)}
              onFocus={() => setActiveFeature(feature)}
              onBlur={() => setActiveFeature(null)}
              onClick={() => onNavigate(feature.destination)}
              className="inline-flex h-9 shrink-0 items-center gap-2 rounded-md border-2 border-foreground/70 bg-card px-4 text-xs font-medium text-foreground shadow-[3px_3px_0_var(--foreground)] transition-shadow hover:shadow-[1px_1px_0_var(--foreground)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <feature.icon className="size-3.5 text-muted-foreground" aria-hidden="true" />
              {feature.title}
            </button>
          ))}
        </div>
        <button
          type="button"
          aria-label="下一页功能"
          disabled={page >= pageCount - 1}
          onClick={() => {
            setPage(page + 1)
            setActiveFeature(null)
          }}
          className="grid size-8 shrink-0 place-items-center rounded-full border border-border bg-card text-foreground disabled:opacity-35"
        >
          <ChevronRight className="size-4" aria-hidden="true" />
        </button>
      </div>

      <div ref={onComposerSlotChange} className="mx-auto mt-3 w-full" />
    </section>
  )
}
