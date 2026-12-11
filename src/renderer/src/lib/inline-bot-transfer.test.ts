import { expect, it, vi } from "vitest"
import type { InlineDraft } from "./inline-composer"

vi.mock("@tiptap/core", () => { throw new Error("Ordinary chat must not initialize the rich editor") })

it("converts ordinary chat drafts and loads Bot layout storage without initializing TipTap", async () => {
  const { botLayoutFromInline, inlineFromBotLayout } = await import("./inline-bot-transfer")
  const { loadBotEditorLayout } = await import("./bot-editor-layout")
  const draft: InlineDraft = { version: 2, parts: [{ type: "text", text: "A\nB" }], start: 3, end: 3 }
  const layout = botLayoutFromInline(draft, [])
  expect(layout.text).toBe("A\nB")
  expect(inlineFromBotLayout(layout.doc, layout.text, []).parts).toEqual(draft.parts)
  expect(loadBotEditorLayout(undefined, "")).toBeUndefined()
})
