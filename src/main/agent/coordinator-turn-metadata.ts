// The coordinator persists these fields together on resume. Relocation uses the same
// declaration to distinguish a derived prompt from an executable skill selection.
export const coordinatorMetadataFields = {
  coordinatorSelectedSkill: "skill",
  coordinatorExplicitSelectedSkill: "skill",
  coordinatorTurnPrompt: "turnPrompt",
  coordinatorNotificationSelectedSkills: "notificationSkills"
} as const

export function buildCoordinatorTurnContextPrompt(workerContext: string): string | undefined {
  if (!workerContext) return undefined
  return `This is internal coordinator state for the current turn only. Use it for orchestration decisions, but do not treat it as visible user input or repeat it verbatim unless it materially helps the user.

${workerContext}`
}
