import { afterEach, describe, expect, it, vi } from "vitest"
import { DraftExcerptCache, enabledSelectionEntry } from "./draft-excerpts"
import { MAX_PASSAGE_CHARS, PassageCollector } from "./file-attachment-parser/excerpts"
import { boundedDraftPreview } from "./file-attachment-parser/protocol"

const grant = {
  owner: 11,
  draft: "draft",
  authority: "window-thread",
  entry: "project" as const,
  ticket: { token: "ticket", attachmentId: "a", attempt: 2 },
  assertCurrent: vi.fn()
}
const passage = { location: "第 1 行", text: "x".repeat(MAX_PASSAGE_CHARS) }
const excerpt = { parserVersion: 1 as const, sha256: "0".repeat(64), head: passage, tail: passage }

describe("draft excerpt limits", () => {
  afterEach(() => vi.unstubAllEnvs())

  it("rejects bot selection on Design sessions and drafts", () => {
    expect(enabledSelectionEntry({ kind: "design", designSessionId: "a", workspacePath: null,
      fairText: true, entry: "bot-private" })).toBeUndefined()
    expect(enabledSelectionEntry({ kind: "design-draft", draftId: "b",
      fairText: true, entry: "bot-new" })).toBeUndefined()
  })

  it("requires a negotiated, enabled entry on the matching route", () => {
    const request = { kind: "bot", botId: "a", fairText: true, entry: "bot-private" } as const
    expect(enabledSelectionEntry(request)).toBe("bot-private")
    expect(enabledSelectionEntry({ ...request, groupId: "group" })).toBeUndefined()
    expect(enabledSelectionEntry({ ...request, entry: "project" })).toBeUndefined()
    expect(enabledSelectionEntry({ ...request, fairText: undefined })).toBeUndefined()
    vi.stubEnv("CMB_ATTACHMENT_V2_DISABLED", "ordinary, bot-private")
    expect(enabledSelectionEntry(request)).toBeUndefined()
    expect(enabledSelectionEntry({ ...request, entry: "bot-new" })).toBe("bot-new")
    vi.stubEnv("CMB_ATTACHMENT_D41_DISABLED", "1")
    expect(enabledSelectionEntry({ ...request, entry: "bot-new" })).toBeUndefined()
  })

  it("keeps 256 maximum-length first and last records, then releases by scope", () => {
    const cache = new DraftExcerptCache()
    for (let i = 0; i < 256; i++) {
      const file = { draftTextToken: String(i) }
      cache.remember(grant, file, excerpt)
      expect(cache.read(file, grant.owner)).toEqual(excerpt)
      expect(cache.read(file, grant.owner + 1)).toBeNull()
      expect(cache.read({ ...file, botInputId: "other" })).toBeNull()
    }
    cache.releaseText(grant.owner + 1, "0")
    expect(cache.read({ draftTextToken: "0" })).toEqual(excerpt)
    cache.releaseText(grant.owner, "0")
    expect(cache.read({ draftTextToken: "0" })).toBeNull()
    cache.expire(Date.now(), grant.owner)
    expect(cache.read({ draftTextToken: "255" })).toBeNull()
  })

  it("never displaces another draft or an earlier grant when capacity is exhausted", () => {
    const cache = new DraftExcerptCache(30_000, 55_000)
    const first = { draftTextToken: "first" }
    const next = { draftTextToken: "next" }
    cache.remember(grant, first, excerpt)
    cache.remember(grant, next, excerpt)
    expect(cache.read(next)).toBeNull()
    cache.remember({ ...grant, draft: "second" }, next, excerpt)
    expect(cache.read(next)).toEqual(excerpt)
    cache.remember({ ...grant, draft: "third" }, { botInputId: "c" }, excerpt)
    expect(cache.read({ botInputId: "c" })).toBeNull()
    expect(cache.read(first)).toEqual(excerpt)
    cache.expire(Date.now() + 3600_001)
    expect(cache.read(first)).toBeNull()
    expect(cache.read(next)).toBeNull()
  })

  it("accepts exactly one full passage, rejects oversized worker data and trailing partial records", () => {
    const body = { content: "x", truncated: true, excerpt }
    expect(boundedDraftPreview(body)).toBe(true)
    expect(
      boundedDraftPreview({
        ...body,
        excerpt: { ...excerpt, tail: { ...passage, text: passage.text + "1" } }
      })
    ).toBe(false)
    const parsed = new PassageCollector()
    parsed.write(passage.text + "\r")
    parsed.write("\n" + passage.text + "1")
    const result = parsed.finish(Buffer.alloc(0))
    expect(result.head).toEqual(passage)
    expect(result.tail).toBeUndefined()
    expect(result.unavailable).toContain("过长")
    const malformed = new PassageCollector(true)
    malformed.write('a,"invalid')
    expect(malformed.finish(Buffer.alloc(0)).head).toBeUndefined()
  })
})
