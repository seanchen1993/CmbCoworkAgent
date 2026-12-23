import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"
import { invalidateSidebarSession, resolveSidebarSession } from "../services/sidebar-session"
import { assertActiveBotDraft } from "./draft-session"
import { BotDraftPreviews } from "./deferred-preview"

afterEach(() => { vi.useRealTimers() })

it.each(["logout", "expiry", "window", "remove"])("revokes accepted inputs at %s", reason => {
  vi.useFakeTimers()
  const drafts = new BotDraftPreviews()
  const id = "input-" + randomUUID()
  const ticket = { token: randomUUID(), attachmentId: randomUUID(), attempt: 1 }
  const current = () => resolveSidebarSession(null).session
  const captured = current()
  const sessionLive = () => current() === captured
  const assertOwner = () => { if (!sessionLive()) throw new Error("expired") }
  const release = vi.fn(async () => {})
  try {
    drafts.remember({
      ticket, assertCurrent: assertOwner, owner: 17, entry: "bot-private",
      draft: "pending", authority: "local"
    }, "sample.txt", id, async () => new Uint8Array(), { assertOwner, sessionLive, release })
    drafts.accept([ticket])
    drafts.release(18, ticket)
    expect(() => assertActiveBotDraft(id)).not.toThrow()
    if (reason === "logout") {
      invalidateSidebarSession()
      invalidateSidebarSession()
      expect(() => assertActiveBotDraft(id)).toThrow("失效")
    } else if (reason === "expiry") {
      vi.advanceTimersByTime(3600_000)
      expect(() => assertActiveBotDraft(id)).toThrow("失效")
    } else if (reason === "window") drafts.expire(Date.now(), 17)
    else drafts.release(17, ticket)
    drafts.expire()
    expect(drafts.find(17, ticket)).toBeUndefined()
    expect(() => assertActiveBotDraft(id)).toThrow("失效")
    expect(release).toHaveBeenCalledTimes(1)
  } finally {
    drafts.expire(Infinity)
  }
})
