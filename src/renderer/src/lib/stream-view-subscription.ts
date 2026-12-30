type ViewState = { isLoading: boolean; messageAttempts?: unknown }

// Coalesce only view invalidations. The transport and transcript accumulator
// still see every frame, including tool calls and the final partial reply.
export function subscribeStreamView(
  subscribe: (notify: () => void) => () => void,
  snapshot: () => ViewState,
  notify: () => void
): () => void {
  let previous = snapshot()
  let timer: ReturnType<typeof setTimeout> | undefined
  const flush = () => {
    clearTimeout(timer)
    timer = undefined
    notify()
  }
  const unsubscribe = subscribe(() => {
    const current = snapshot()
    const streaming = previous.isLoading && current.isLoading &&
      previous.messageAttempts === current.messageAttempts
    previous = current
    if (!streaming) flush()
    else timer ??= setTimeout(flush, 50)
  })
  return () => {
    clearTimeout(timer)
    unsubscribe()
  }
}
