import { create } from "zustand"
import {
  GROUP_OPEN_ID,
  type ZhaohuGroupCandidate,
  type CreateZhaohuGroupOptions,
  type CreateZhaohuGroupResult
} from "../../../shared/bots/im-create-group"

export interface ZhaohuGroupRequest {
  id: string
  options: CreateZhaohuGroupOptions
  finish(result: CreateZhaohuGroupResult): void
}

// The modal is mounted above all three views. Candidate identities live only for this dialog.
export const useZhaohuGroupRequest = create<{ pending: ZhaohuGroupRequest | null }>(() => ({
  pending: null
}))

export function openCreateZhaohuGroup(
  options: CreateZhaohuGroupOptions
): Promise<CreateZhaohuGroupResult> {
  if (useZhaohuGroupRequest.getState().pending)
    return Promise.resolve({ status: "failed", message: "请先完成当前建群操作。" })

  return new Promise((resolve) => {
    const finish = (result: CreateZhaohuGroupResult) => {
      if (useZhaohuGroupRequest.getState().pending?.finish !== finish) return
      useZhaohuGroupRequest.setState({ pending: null })
      resolve(result)
    }
    useZhaohuGroupRequest.setState({
      pending: { id: crypto.randomUUID(), options: structuredClone(options), finish }
    })
  })
}

/** Deduplicate by exact platform identity. Names and employee numbers are for display only. */
export function prepareCandidates(input: readonly ZhaohuGroupCandidate[] = []) {
  const unique = new Map<string, ZhaohuGroupCandidate>()
  const invalid: ZhaohuGroupCandidate[] = []
  for (const item of input) {
    const openId = item.openId?.trim()
    const name = item.name?.trim()
    if (!openId || !GROUP_OPEN_ID.test(openId) || !name || name.length > 100) {
      invalid.push(item)
      continue
    }
    const previous = unique.get(openId)
    if (!previous) unique.set(openId, { ...item, openId, name })
    else if (item.selected) previous.selected = true
  }
  return { candidates: [...unique.values()], invalid }
}
