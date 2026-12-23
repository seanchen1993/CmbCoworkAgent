import { useRequirementProductStore } from "@/lib/requirement-product-store"
import { REQUIREMENT_PERSONA_SELECT_EVENT } from "./RequirementQuickStartDialog"
import { REQUIREMENT_PERSONA_IMAGES } from "./requirement-persona"

export function NewRequirementChatWelcome({
  centeredComposer = false
}: {
  centeredComposer?: boolean
}): React.JSX.Element {
  const persona = useRequirementProductStore((state) => state.settings.quickStart.persona)
  const personaLabel =
    persona === "development"
      ? "developer"
      : persona === "design"
        ? "UI设计师"
        : persona === "business"
          ? "产品经理"
          : "选择角色"
  const personaImage = persona ? REQUIREMENT_PERSONA_IMAGES[persona] : undefined
  return (
    <div
      className={`pointer-events-none text-center px-4 ${centeredComposer ? "mb-10" : "absolute inset-x-0 z-10 top-1/3"}`}
    >
      <h1 className="flex items-center justify-center gap-1 whitespace-nowrap text-[clamp(1rem,2.2vw,1.875rem)] font-semibold text-foreground">
        <span className="inline-flex shrink-0 items-center gap-1">
          {persona && "你好，"}
          <button
            type="button"
            aria-label="切换角色"
            title="切换角色"
            className="pointer-events-auto font-semibold text-primary underline underline-offset-2 hover:text-primary/80 focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => window.dispatchEvent(new Event(REQUIREMENT_PERSONA_SELECT_EVENT))}
          >
            {personaLabel}
          </button>
          {personaImage && (
            <img src={personaImage} alt={personaLabel} className="size-9 shrink-0 object-contain" />
          )}
          {persona ? "！" : "，"}
        </span>
        <span className="min-w-0 truncate">一句话开启新需求</span>
      </h1>
    </div>
  )
}
