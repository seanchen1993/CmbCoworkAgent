export { generateTitle } from "../../shared/message-title"

export function defaultThreadTitle(date = new Date()): string {
  return `Thread ${date.toLocaleDateString()}`
}

/**
 * Check if the title generator is ready (always true for heuristic approach)
 */
export function isModelReady(): boolean {
  return true
}
