// Nested agents have their own thread IDs outside the desktop run registry.
// Multiple runs can overlap while an old execution is winding down.
const runs = new Map<string, number>()

export function holdMcpRun(threadId: string): () => void {
  runs.set(threadId, (runs.get(threadId) ?? 0) + 1)
  return () => {
    const remaining = (runs.get(threadId) ?? 0) - 1
    if (remaining > 0) runs.set(threadId, remaining)
    else runs.delete(threadId)
  }
}

export function hasMcpRun(threadId: string): boolean {
  return runs.has(threadId)
}

export async function withMcpRun<T>(threadId: string, run: () => Promise<T>): Promise<T> {
  const release = holdMcpRun(threadId)
  try {
    return await run()
  } finally {
    release()
  }
}
