import CodeHighlightWorker from "./code-highlight-worker?worker"
import type { LanguageRegistration } from "shiki/core"

import type { HighlightSection } from "./code-highlight-worker"

interface PendingHighlight {
  resolve: (html: string) => void
  reject: (error: Error) => void
}

interface HighlightWorkerResponse {
  type: "result"
  requestId: number
  ok: boolean
  html?: string
  error?: string
}

let worker: Worker | null = null
const sentGrammars = new Set<string>()
let nextRequestId = 1
const pending = new Map<number, PendingHighlight>()

function rejectAll(error: Error): void {
  for (const request of pending.values()) request.reject(error)
  pending.clear()
}

function getWorker(): Worker {
  if (worker) return worker
  const created = new CodeHighlightWorker({ name: "code-highlight" })
  sentGrammars.clear()
  created.onmessage = (event: MessageEvent<HighlightWorkerResponse>) => {
    const response = event.data
    if (!response.ok && worker === created) sentGrammars.clear()
    const request = pending.get(response.requestId)
    if (!request) return
    pending.delete(response.requestId)
    if (response.ok && typeof response.html === "string") {
      request.resolve(response.html)
    } else {
      request.reject(new Error(response.error || "Code highlighting failed"))
    }
  }
  created.onerror = () => {
    rejectAll(new Error("Code highlight worker stopped unexpectedly"))
    created.terminate()
    if (worker === created) worker = null
  }
  worker = created
  return created
}

export function requestCodeHighlight(
  content: string | HighlightSection[],
  language: string,
  grammar?: LanguageRegistration[]
): { promise: Promise<string>; cancel: () => void } {
  const requestId = nextRequestId++
  const activeWorker = getWorker()
  const promise = new Promise<string>((resolve, reject) => {
    pending.set(requestId, { resolve, reject })
    const extraGrammar = grammar && !sentGrammars.has(language) ? grammar : undefined
    try {
      activeWorker.postMessage({ type: "highlight", requestId, content, language, grammar: extraGrammar })
    } catch (error) {
      pending.delete(requestId)
      throw error
    }
    if (extraGrammar) sentGrammars.add(language)
  })
  return {
    promise,
    cancel: () => {
      const request = pending.get(requestId)
      if (!request) return
      pending.delete(requestId)
      request.reject(new Error("Code highlighting was cancelled"))
      activeWorker.postMessage({ type: "cancel", requestId })
    }
  }
}
