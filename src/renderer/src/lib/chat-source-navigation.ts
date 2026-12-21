import { create } from "zustand"

type ChatSourceTarget = {
  threadId: string
  messageId: string
  ordinal: number
  /** The task is already quoted. Its original message may no longer be available. */
  withWorkReference?: boolean
}

/** One explicit navigation request. Never persisted with conversation or model data. */
export const useChatSourceNavigation = create<{
  target: ChatSourceTarget | null
  request(target: ChatSourceTarget): void
  clear(): void
}>((set) => ({
  target: null,
  request: (target) => set({ target }),
  clear: () => set({ target: null })
}))
