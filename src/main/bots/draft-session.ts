import { BotError } from "../../shared/bots/contracts"

// A durable picker row cannot establish a live draft after a crash, logout
// or renderer reload. Only file-jobs may supply the in-process admission check.
const live = new Map<string, (requireAccepted: boolean) => void>()

export function registerBotDraft(id: string, check: (requireAccepted: boolean) => void) {
  if (live.has(id)) throw new Error("附件编号已被使用")
  live.set(id, check)
  return () => {
    if (live.get(id) === check) live.delete(id)
  }
}

export function assertActiveBotDraft(id: string, requireAccepted = true) {
  try {
    const current = live.get(id)
    if (!current) throw new Error()
    current(requireAccepted)
  } catch {
    throw new BotError("CONFLICT", "附件草稿已失效，请重新添加。")
  }
}
