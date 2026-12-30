import { getStoredBotContextBudget } from "../storage"

/** Only main Bot conversations have a ceiling. Use the run's owner, not a work referenced in its trace. */
export function botContextBudgetForRun(workId: string | undefined): number | undefined {
  return workId ? undefined : getStoredBotContextBudget()
}
