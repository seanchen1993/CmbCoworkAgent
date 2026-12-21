import { afterEach, describe, expect, it } from "vitest"
import { forgetChatVisit, recentChats, recordChatVisit, useChatVisits } from "./chat-visits"
import { parseSections } from "../components/sidebar/sidebar-sections"

const row = (id: string, token = id) => ({ id, incarnation: { token, legacyCreatedAt: 1 } })

describe("sidebar sections", () => {
  afterEach(() => useChatVisits.setState({ session: undefined, visits: [] }))

  it("only restores known section names, independent of nested workspace folds", () => {
    expect([...parseSections('["pins","recent","unknown","pins",42]')]).toEqual(["pins", "recent"])
    expect([...parseSections('["workspaces"]')]).toEqual(["workspaces"])
    for (const raw of [null, "not-json", "{}", "true"]) expect(parseSections(raw).size).toBe(0)
  })

  it("keeps only unique visits for the active session and fills gaps left by pins", () => {
    for (let i = 0; i < 50; i++) recordChatVisit("one", row(String(i)))
    recordChatVisit("one", row("25"))
    const visits = useChatVisits.getState().visits
    expect(visits).toHaveLength(25)
    expect(visits[0]).toEqual(row("25"))
    expect(recentChats(visits, [], visits.slice(0, 20))).toEqual(visits.slice(20))
    forgetChatVisit("25")
    expect(useChatVisits.getState().visits[0]).toEqual(row("49"))
    recordChatVisit("two", row("other"))
    expect(useChatVisits.getState().visits).toEqual([row("other")])
  })

  it("merges saved visits without hiding a replacement behind an obsolete pin", () => {
    const next = row("a", "new")
    const old = row("a", "old")
    expect(recentChats([next], [old, row("b"), row("c")], [old, row("c")])).toEqual([
      next,
      row("b")
    ])
  })
})
