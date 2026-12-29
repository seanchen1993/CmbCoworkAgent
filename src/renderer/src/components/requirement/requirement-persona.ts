import businessRoleImage from "@/assets/requirement-roles/business.avif"
import designerRoleImage from "@/assets/requirement-roles/designer.avif"
import developerRoleImage from "@/assets/requirement-roles/developer.png"
import {
  getRequirementSettings,
  updateRequirementSettings,
  type RequirementPersona
} from "@/lib/requirement-product-store"

export type { RequirementPersona }

export const REQUIREMENT_PERSONA_IMAGES: Record<RequirementPersona, string> = {
  business: businessRoleImage,
  development: developerRoleImage,
  design: designerRoleImage
}

export const REQUIREMENT_PERSONA_CHANGED_EVENT = "requirement:persona-changed"

export function readStoredRequirementPersona(): RequirementPersona | null {
  return getRequirementSettings().quickStart.persona
}

export function saveRequirementPersonaSettings(persona: RequirementPersona): void {
  updateRequirementSettings((current) => ({
    ...current,
    quickStart: { ...current.quickStart, persona }
  }))
}

export function shouldAutoOpenRequirementQuickStart(
  localRequirementCount: number,
  persona: RequirementPersona | null
): boolean {
  return localRequirementCount === 0 && persona === null
}

export function isRequirementDevelopmentUnavailable(): boolean {
  const persona = readStoredRequirementPersona()
  return persona === "business" || persona === "design"
}
