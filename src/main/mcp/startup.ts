import type { McpCapabilityService } from "./capability-types"

// The caller owns the service. A late catalog continues warming the shared
// cache; explicit search/invoke still waits for its authenticated scope.
export async function initialMcpCatalog(
  service: Pick<McpCapabilityService, "listTools">,
  signal?: AbortSignal
) {
  signal?.throwIfAborted()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const tools = await Promise.race([
      service.listTools().catch(() => {
        signal?.throwIfAborted()
        console.warn("[MCP] startup discovery unavailable, retry on demand")
        return undefined
      }),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 300)
      })
    ])
    signal?.throwIfAborted()
    return tools
  } finally {
    clearTimeout(timer)
  }
}
