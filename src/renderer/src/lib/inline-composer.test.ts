import { describe, expect, it, vi, afterEach } from "vitest"
import { inlineDisplay, replaceInline, reconcileInline, expandedParts } from "./inline-composer"
import { InlineComposerSession } from "./inline-composer-session"

afterEach(() => vi.unstubAllGlobals())

describe("inline attachment editor", () => {
  it("preserves the replacement caret between a pair of surviving characters", () => {
    const draft = replaceInline([{ type: "text", text: "ABCD" }], 1, 3, [{ type: "text", text: "XX" }])
    expect(inlineDisplay(draft.parts)).toBe("AXXD")
    const typed = replaceInline(draft.parts, draft.start, draft.end, [{ type: "text", text: "Y" }])
    expect(inlineDisplay(typed.parts)).toBe("AXXYD")
  })
  it("separates literal labels and identical-looking references across UTF-16 edits", () => {
    const text = "😀[附件 1]中"
    const draft = replaceInline([{ type: "text", text }], 2, 2,
      [{ type: "attachment", attachmentId: "a" }, { type: "attachment", attachmentId: "b" }])
    expect(inlineDisplay(draft.parts)).toBe("😀[附件 1][附件 2][附件 1]中")
    const changed = reconcileInline(draft, "😀[附件 1][附件 ][附件 1]中", "😀[附件 1][附件 ".length)
    expect(changed.parts).toEqual([{ type: "text", text: "😀" }, { type: "attachment", attachmentId: "a" },
      { type: "text", text: "[附件 1]中" }])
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
    const empty = session.edit(value, 0, value.length, [])
    expect(session.undo(inlineDisplay(empty.parts), false)?.parts).toEqual(parts.parts)
    expect(session.undo(value, true)?.parts).toEqual([])
  })
})
