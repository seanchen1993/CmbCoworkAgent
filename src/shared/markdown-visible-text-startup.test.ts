import { expect, it, vi } from "vitest"
import { unified } from "unified"
import { projectMarkdownVisibleText } from "./markdown-visible-text"

vi.mock("unified", async (importOriginal) => {
  const original = await importOriginal<typeof import("unified")>()
  return { ...original, unified: vi.fn(() => original.unified()) }
})

it("constructs one parser on the first admitted Markdown document", () => {
  expect(projectMarkdownVisibleText("literal")).toEqual({ text: "literal", truncated: false })
  expect(projectMarkdownVisibleText("a".repeat(256 * 1024 + 1)).truncated).toBe(true)
  expect(unified).not.toHaveBeenCalled()
  expect(projectMarkdownVisibleText("**bold**").text).toBe("bold")
  expect(projectMarkdownVisibleText("[link](url)").text).toBe("link")
  expect(unified).toHaveBeenCalledTimes(1)
})
