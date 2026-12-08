const publishingThreads = new Set<string>()

export function stageThreadPublication(threadId: string): () => void {
  publishingThreads.add(threadId)
  return () => {
    publishingThreads.delete(threadId)
  }
}

export function isThreadPublicationPending(threadId: string): boolean {
  return publishingThreads.has(threadId)
}

export function hasPendingThreadPublication(): boolean {
  return publishingThreads.size > 0
}
