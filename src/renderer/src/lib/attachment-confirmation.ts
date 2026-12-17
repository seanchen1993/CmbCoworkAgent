import { create } from "zustand"

type Decision = {
  title: string
  description: string
  action: string
  groups: string[][]
  answer(accepted: boolean): void
}

export const useAttachmentConfirmation = create<{ pending: Decision | null }>(() => ({
  pending: null
}))

/** A background queue must never replace or accept another composer's decision. */
export function askAboutAttachments(prompt: Omit<Decision, "answer">): Promise<boolean> {
  if (useAttachmentConfirmation.getState().pending) return Promise.resolve(false)
  return new Promise((resolve) => {
    const answer = (accepted: boolean) => {
      if (useAttachmentConfirmation.getState().pending?.answer !== answer) return
      useAttachmentConfirmation.setState({ pending: null })
      resolve(accepted)
    }
    useAttachmentConfirmation.setState({ pending: { ...prompt, answer } })
  })
}

export class AttachmentSendCancelled extends Error {
  constructor() {
    super("已保留草稿，未发送消息。")
  }
}
