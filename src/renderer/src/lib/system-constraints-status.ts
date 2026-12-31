import type { HarnessAgentmdLoadStatusState } from "@/lib/thread-context"

export function getSystemConstraintsLoadCounts(
  state: HarnessAgentmdLoadStatusState | null | undefined
): { loaded: number; total: number } {
  const items = state?.items ?? []
  return {
    loaded: items.filter((item) => item.loaded).length,
    total: items.length
  }
}

export function hasNoLoadedSystemConstraints(
  state: HarnessAgentmdLoadStatusState | null | undefined
): boolean {
  const { loaded, total } = getSystemConstraintsLoadCounts(state)
  return total > 0 && loaded === 0
}

export function getSystemConstraintsOverviewTitle(
  state: HarnessAgentmdLoadStatusState | null | undefined
): string {
  if (hasNoLoadedSystemConstraints(state)) {
    return state?.loader === "cmbdevclaw"
      ? "CMBDevClaw 未加载全部系统约束"
      : "插件未加载全部系统约束"
  }
  return state?.loader === "cmbdevclaw" ? "CMBDevClaw 已加载系统约束" : "插件已加载系统约束"
}
