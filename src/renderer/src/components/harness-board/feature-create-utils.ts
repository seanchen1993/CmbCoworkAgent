import type {
  HarnessDeployUnitMapping,
  HarnessProjectRequirementCandidateItem
} from "../../../../shared/harness-board-types"
import { sanitizeHarnessFeatureName } from "../../../../shared/harness-feature-name"

export function filterDeployUnitMappings(
  mappings: HarnessDeployUnitMapping[],
  keyword: string
): HarnessDeployUnitMapping[] {
  const normalizedKeyword = keyword.trim().toLowerCase()
  if (!normalizedKeyword) return mappings
  return mappings.filter((mapping) =>
    [mapping.deployUnitId, mapping.description, mapping.localRepoPath].some((field) =>
      field?.toLowerCase().includes(normalizedKeyword)
    )
  )
}

export function filterRequirementCandidates(
  items: HarnessProjectRequirementCandidateItem[],
  keyword: string
): HarnessProjectRequirementCandidateItem[] {
  const normalizedKeyword = keyword.trim().toLowerCase()
  if (!normalizedKeyword) return items
  return items.filter((item) =>
    [
      item.code,
      item.title,
      sanitizeHarnessFeatureName(item.title),
      item.creatorName,
      item.creatorSapId
    ].some((field) => field.toLowerCase().includes(normalizedKeyword))
  )
}

export function resolveCandidateFeatureName(item: HarnessProjectRequirementCandidateItem): string {
  return sanitizeHarnessFeatureName(item.title) || sanitizeHarnessFeatureName(item.code)
}
