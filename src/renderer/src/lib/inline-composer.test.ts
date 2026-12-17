import { describe, expect, it, vi, afterEach } from "vitest"
import { inlineDisplay, replaceInline, reconcileInline, expandedParts } from "./inline-composer"
import { InlineComposerSession } from "./inline-composer-session"

afterEach(() => vi.unstubAllGlobals())

describe("inline attachment editor", () => {
  it("preserves leading cards on command selection, typing and history recall", () => {
    const session = new InlineComposerSession()
    const first = { type: "attachment" as const, attachmentId: "first" }
    const second = { type: "attachment" as const, attachmentId: "second" }
    session.edit("", 0, 0, [first])
    session.change("", "/bro", 4)
    expect(session.replaceText("/bro", "")?.parts).toEqual([first])
    expect(session.replaceText("", "recalled")?.parts).toEqual([first, { type: "text", text: "recalled" }])
    session.replaceText("recalled", "")
    session.change("", "after", 5)
    session.edit("after", 5, 5, [second])
    expect(session.parts("after")).toEqual([first, { type: "text", text: "after" }, second])
    expect(session.replaceText("after", "goal")?.parts).toEqual([first, { type: "text", text: "goal" }, second])
    expect(session.undo("goal", false)?.parts).toEqual([first, { type: "text", text: "after" }, second])
  })
  it("checks the current thread layout when an old editor receives a delayed receipt", () => {
    const original = new InlineComposerSession()
    const first = original.edit("AB", 0, 0, [{ type: "attachment", attachmentId: "first" }])
    const reopened = new InlineComposerSession()
    reopened.restore(first)
    const pending = reopened.edit("AB", 1, 1, [{ type: "attachment", attachmentId: "second" }])
    expect(original.semanticParts("AB", pending)).toEqual(pending.parts)
    expect(original.semanticParts("AB")).toEqual(first.parts)
    expect(original.semanticParts("changed", pending)).toBeUndefined()
  })
  it("preserves the replacement caret between a pair of surviving characters", () => {
    const draft = replaceInline([{ type: "text", text: "ABCD" }], 1, 3, [{ type: "text", text: "XX" }])
    expect(inlineDisplay(draft.parts)).toBe("AXXD")
    const typed = replaceInline(draft.parts, draft.start, draft.end, [{ type: "text", text: "Y" }])
    expect(inlineDisplay(typed.parts)).toBe("AXXYD")
  })
  it.each(["a", "\n", "😀"])("keeps the native caret before a repeated %j suffix without input data", unit => {
    const label = { type: "attachment" as const, attachmentId: "file" }
    const text = (count: number) => ({ type: "text" as const, text: unit.repeat(count) })
    const draft = { version: 2 as const, parts: [text(2), label, text(2)], start: unit.length, end: unit.length }
    const changed = reconcileInline(draft, unit.repeat(5), 2 * unit.length)
    expect(changed.parts).toEqual([text(3), label, text(2)])
    expect([changed.start, changed.end]).toEqual([2 * unit.length, 2 * unit.length])
    expect(reconcileInline(changed, unit.repeat(4), unit.length)).toEqual(draft)
  })
  it("separates literal labels and identical-looking references across UTF-16 edits", () => {
    const text = "😀[附件 1]中"
    const draft = replaceInline([{ type: "text", text }], 2, 2,
      [{ type: "attachment", attachmentId: "a" }, { type: "attachment", attachmentId: "b" }])
    expect(inlineDisplay(draft.parts)).toBe(text)
    expect(draft.start).toBe(2)
    const changed = reconcileInline(draft, "😀新[附件 1]中", 3)
    expect(changed.parts).toEqual([{ type: "text", text: "😀" }, { type: "attachment", attachmentId: "a" },
      { type: "attachment", attachmentId: "b" }, { type: "text", text: "新[附件 1]中" }])
    const session = new InlineComposerSession()
    session.restore(changed)
    const value = inlineDisplay(changed.parts)
    const removed = session.removeAttachment(value, "a", 2, 3)
    expect(inlineDisplay(removed.parts)).toBe(value)
    expect(removed.parts[1]).toEqual({ type: "attachment", attachmentId: "b" })
    expect(session.undo(value, false)?.parts).toEqual(changed.parts)
    expect(session.copied(value, 0, value.length)).toBe(value)
    const replaced = session.edit(value, 0, value.length, [{ type: "text", text: "问" }])
    expect(replaced.parts.slice(0, 2)).toEqual(changed.parts.slice(1, 3))
  })
  it("restores identity and paste contents from the draft and across undo/redo", () => {
    const store = new Map<string, string>()
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k), setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k) })
    const session = new InlineComposerSession()
    const parts = session.edit("AB", 1, 1, [{ type: "paste", text: "报告".repeat(700) }, { type: "attachment", attachmentId: "first" }])
    const value = inlineDisplay(parts.parts), cold = new InlineComposerSession()
    cold.restore(structuredClone(parts))
    expect(cold.parts(value)).toEqual(expandedParts(parts.parts))
    expect(cold.copied(value, 0, value.length)).toContain("报告".repeat(700))
    expect(new InlineComposerSession().parts(value)).toEqual([{ type: "text", text: value }])
    const token = session.cutToken(value, 0, value.length)!
    expect(cold.takeCut(token, () => true)).toBeUndefined()
    expect(session.takeCut(token, id => id === "first")).toEqual(parts.parts)
    expect(session.takeCut(token, () => true)).toBeUndefined()
    const empty = session.edit(value, 0, value.length, [], true)
    expect(session.undo(inlineDisplay(empty.parts), false)?.parts).toEqual(parts.parts)
    expect(session.undo(value, true)?.parts).toEqual([])
  })
})
