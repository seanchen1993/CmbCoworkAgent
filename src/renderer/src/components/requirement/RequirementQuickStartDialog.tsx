import { useEffect, useState } from "react"
import { ArrowRight, ArrowUpRight, Check } from "lucide-react"
import { cn } from "@/lib/utils"
import { useRequirementProductStore } from "@/lib/requirement-product-store"
import {
  readStoredRequirementPersona,
  REQUIREMENT_PERSONA_CHANGED_EVENT,
  REQUIREMENT_PERSONA_IMAGES,
  saveRequirementPersonaSettings,
  type RequirementPersona
} from "./requirement-persona"

export type RequirementQuickStartSelection = "prd" | "space" | "design" | "development"
export const REQUIREMENT_PERSONA_SELECT_EVENT = "requirement:select-persona"

const personas: Array<{
  value: RequirementPersona
  title: string
  description: string
  image: string
  featureColorLight: string
  tagClassName: string
}> = [
  {
    value: "business",
    title: "产品经理",
    description: "从 0 到 1 梳理并创建新的业务需求",
    image: REQUIREMENT_PERSONA_IMAGES.business,
    featureColorLight: "#e8b49e",
    tagClassName: "bg-status-warning text-primary-foreground shadow-sm"
  },
  {
    value: "development",
    title: "开发人员",
    description: "创建技术需求，原型设计，代码开发",
    image: REQUIREMENT_PERSONA_IMAGES.development,
    featureColorLight: "var(--status-info)",
    tagClassName: "bg-status-info text-primary-foreground shadow-sm"
  },
  {
    value: "design",
    title: "设计人员",
    description: "基于已有特性 需求澄清，UI设计",
    image: REQUIREMENT_PERSONA_IMAGES.design,
    featureColorLight: "#beb2e8",
    tagClassName: "bg-primary text-primary-foreground shadow-sm"
  }
]

const quickStartItems: Array<{ target: RequirementQuickStartSelection; title: string; description: string }> = [
  {
    target: "prd",
    title: "已有草稿，快速生成发布PRD",
    description: "导入需求材料，分析澄清并生成规范 PRD。"
  },
  {
    target: "space",
    title: "选择需求空间3.0需求",
    description: "直接选择一条已沉淀的需求，进行开发或设计"
  },
  {
    target: "design",
    title: "导入需求，去设计原型",
    description: "上传需求文件或粘贴需求链接，开始设计"
  },
  {
    target: "development",
    title: "导入需求，直接开发",
    description: "上传需求文件或粘贴需求链接，开始开发"
  }
]

function getRequirementQuickStartItems(persona: RequirementPersona | null) {
  if (!persona) return []
  if (persona === "business") return quickStartItems.filter(item => item.target === "prd")
  if (persona === "development") return quickStartItems
  return quickStartItems.filter(item => item.target === "space" || item.target === "design")
}

export function RequirementQuickStartLinks({ onSelect }: {
  onSelect: (selection: RequirementQuickStartSelection) => void
}): React.JSX.Element | null {
  const persona = useRequirementProductStore(state => state.settings.quickStart.persona)
  const items = getRequirementQuickStartItems(persona)
  if (!items.length) return null
  return (
    <div className="mx-auto mt-6 flex max-w-3xl flex-col items-start gap-2.5">
      {items.map(item => (
        <button key={item.target} type="button"
          className="flex max-w-full items-center gap-3 rounded-full border border-primary/20 bg-primary/[0.07] px-4 py-2 text-left text-sm text-foreground transition-colors hover:border-primary/35 hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          title={item.description}
          onClick={() => onSelect(item.target)}>
          <span className="truncate">{item.title}</span>
          <ArrowUpRight className="size-4 shrink-0" />
        </button>
      ))}
    </div>
  )
}

export function RequirementQuickStartDialog({ open, onOpenChange }: {
  open: boolean
  onOpenChange: (open: boolean) => void
}): React.JSX.Element | null {
  const [persona, setPersona] = useState<RequirementPersona | null>(readStoredRequirementPersona)

  useEffect(() => {
    const openPersonaSelection = (): void => {
      setPersona(readStoredRequirementPersona())
      onOpenChange(true)
    }
    window.addEventListener(REQUIREMENT_PERSONA_SELECT_EVENT, openPersonaSelection)
    return () => window.removeEventListener(REQUIREMENT_PERSONA_SELECT_EVENT, openPersonaSelection)
  }, [onOpenChange])

  const changeOpen = (nextOpen: boolean): void => {
    if (!nextOpen) {
      setPersona(readStoredRequirementPersona())
    }
    onOpenChange(nextOpen)
  }

  const continueWithPersona = (): void => {
    if (!persona) return
    saveRequirementPersonaSettings(persona)
    window.dispatchEvent(new Event(REQUIREMENT_PERSONA_CHANGED_EVENT))
    changeOpen(false)
  }

  if (!open) return null
  return (
        <section className="fixed inset-0 z-40 flex min-h-0 flex-col overflow-auto bg-background">
          <div className="flex flex-1 items-center justify-center px-6 py-12">
            <div className="w-full max-w-6xl">
              <div className="mb-8 text-center">
                <h1 className="text-2xl font-semibold tracking-tight text-foreground">
                  选择你的角色
                </h1>
                <p className="mt-2 text-sm text-muted-foreground">
                  我们会根据你的角色，提供最合适的需求入口
                </p>
              </div>

              <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
                {personas.map((item, index) => {
                  const selected = persona === item.value
                  const cardStyle = {
                    "--feature-color-light": item.featureColorLight,
                    animationDelay: `${index * 70}ms`,
                    background:
                      "radial-gradient(circle at 50% 30%, color-mix(in srgb, var(--feature-color-light) 35%, var(--background-elevated)) 0%, var(--background-elevated) 70%)"
                  } as React.CSSProperties & { "--feature-color-light": string }
                  return (
                    <button
                      key={item.value}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setPersona(item.value)}
                      className={cn(
                        "group relative h-[410px] overflow-hidden rounded-[24px] border p-6 text-left shadow-[0_3px_10px_rgba(15,23,42,0.08)]",
                        "transition-all duration-300 ease-out hover:-translate-y-2 hover:scale-[1.015] hover:shadow-[0_22px_45px_-18px_rgba(15,23,42,0.28)]",
                        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:ring-offset-2",
                        selected
                          ? "-translate-y-1 border-primary ring-2 ring-primary/20"
                          : "border-border hover:border-primary/50"
                      )}
                      style={cardStyle}
                    >
                      <span className="relative flex items-start justify-end">
                        <span
                          className={cn(
                            "flex size-6 items-center justify-center rounded-full border transition-all duration-200",
                            selected
                              ? "scale-100 border-primary bg-primary text-primary-foreground"
                              : "scale-90 border-border bg-background text-transparent group-hover:scale-100 group-hover:border-primary/60"
                          )}
                        >
                          <Check className="size-3.5" strokeWidth={3} />
                        </span>
                      </span>

                      <span className="absolute inset-x-0 top-[62px] flex h-[210px] items-center justify-center overflow-hidden">
                        <img
                          src={item.image}
                          alt={item.title}
                          className="size-[190px] object-contain drop-shadow-[0_14px_14px_rgba(15,23,42,0.16)] transition-transform duration-500 ease-out group-hover:scale-[1.16]"
                        />
                      </span>

                      <span className="absolute inset-x-6 bottom-6 rounded-[18px] border border-border/70 bg-background-elevated/95 p-5 shadow-sm backdrop-blur-sm transition-transform duration-300 group-hover:-translate-y-1">
                        <span
                          className={cn(
                            "inline-flex rounded-full px-4 py-1.5 text-sm font-bold tracking-wide transition-transform duration-300 group-hover:scale-105",
                            item.tagClassName
                          )}
                        >
                          {item.title}
                        </span>
                        <span className="mt-3 block text-base font-semibold leading-6 text-foreground">
                          {item.description}
                        </span>
                        <span className="mt-3 flex items-center gap-1 text-xs font-medium text-muted-foreground opacity-0 transition-all duration-300 group-hover:translate-x-1 group-hover:opacity-100">
                          选择此角色 <ArrowRight className="size-3.5" />
                        </span>
                      </span>
                    </button>
                  )
                })}
              </div>

              <div className="mt-8 flex flex-col items-center gap-3">
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => changeOpen(false)}
                    className="min-w-28 rounded-xl border border-border bg-background px-6 py-3 text-sm font-semibold text-muted-foreground transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/60 hover:bg-primary/5 hover:text-primary"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={!persona}
                    onClick={continueWithPersona}
                    className="group flex min-w-40 items-center justify-center gap-2 rounded-xl bg-primary px-7 py-3 text-sm font-semibold text-primary-foreground shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:bg-primary/90 hover:shadow-md disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:translate-y-0"
                  >
                    确定
                  </button>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  角色会保存在本机，下次将自动使用此角色
                </p>
              </div>
            </div>
          </div>
        </section>
  )
}
