function stripIpcErrorPrefix(message: string): string {
  return message.replace(/^Error invoking remote method '[^']+':\s*/i, "").replace(/^Error:\s*/, "")
}

export function cleanIpcError(error: unknown): string {
  return error instanceof Error ? stripIpcErrorPrefix(error.message) : String(error)
}

export interface ProjectLoadErrorContext {
  operation: string
  channel: string
  projectId?: string
  projectIds?: readonly string[]
  featureSlug?: string
}

export interface ProjectLoadError extends ProjectLoadErrorContext {
  message: string
  errorName?: string
  rawMessage: string
}

const expectedCancellationMessages = new Set([
  "Harness catalog request was superseded",
  "Harness detail request was superseded",
  "Harness adapter detail request was superseded",
  "Harness run detail request was superseded"
])

export function getProjectLoadError(
  error: unknown,
  context: ProjectLoadErrorContext
): ProjectLoadError | null {
  const rawMessage = error instanceof Error ? error.message : String(error)
  const message = stripIpcErrorPrefix(rawMessage)
  // Electron can replace the error name with "Error" and put the original one in the message.
  const errorNamePrefix = /^([A-Za-z]*Error):\s*/
  const serializedName = message.match(errorNamePrefix)?.[1]
  const errorName = serializedName ?? (error instanceof Error ? error.name : undefined)
  const reason = message.replace(errorNamePrefix, "")
  if (
    expectedCancellationMessages.has(reason) ||
    (errorName === "AbortError" && reason === "This operation was aborted")
  ) {
    return null
  }
  return { ...context, message, errorName, rawMessage }
}
