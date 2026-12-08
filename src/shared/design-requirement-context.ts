import type { DesignCreationSelection } from "../renderer/src/components/design/types"

export function designRequirementSummary(selection?: DesignCreationSelection | null): string {
  const requirement = selection?.requirement
  if (requirement?.mode !== "select" || !requirement.requirement) return ""
  return [
    `命名空间：${requirement.pathName}（${requirement.namespaceId}）`,
    `需求特性：${requirement.requirement.title}（${requirement.requirement.code}）`,
    ...requirement.implementationDetails.map(
      (detail) => `实施详情：${detail.title}（${detail.code}）`
    )
  ].join("\n")
}
