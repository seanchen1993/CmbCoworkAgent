import { readFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { Homepage3 } from "../components/chat/Homepage3"

vi.mock("../components/chat/welcome-home-actions", () => ({ openWelcomeMode: vi.fn() }))
vi.mock("@/lib/store", () => ({
  useAppStore: (selector: (state: { accountRevision: number }) => unknown) =>
    selector({ accountRevision: 0 })
}))

const composer = createElement("form", { "data-original-composer": true })

describe("Homepage3", () => {
  it("renders the slogan above the composer and four ordered navigation buttons below it, with no greeting or skill strip", () => {
    const html = renderToStaticMarkup(
      createElement(Homepage3, { active: true, hasMessages: false, threadId: "test", children: composer })
    )
    expect(html).not.toContain("欢迎你")
    expect(html.replace(/<[^>]+>/g, "")).toContain("让想法启动，让成果发生")
    expect(html).toMatch(/让想法<img[^>]+think\.webp[^>]*\/>启动/)
    expect(html.indexOf("Bots")).toBeLessThan(html.indexOf("产品模式"))
    expect(html).toContain("设计模式")
    expect(html.indexOf("产品模式")).toBeLessThan(html.indexOf("设计模式"))
    expect(html.indexOf("设计模式")).toBeLessThan(html.indexOf("项目模式"))
    expect(html.indexOf("data-homepage3-header")).toBeLessThan(html.indexOf("data-original-composer"))
    expect(html.indexOf("data-homepage3-modes")).toBeGreaterThan(
      html.indexOf("data-original-composer")
    )
    expect(html).not.toContain("精品技能")
  })
  it("does not show the welcome UI in other chat states", () => {
    const html = renderToStaticMarkup(
      createElement(Homepage3, { active: false, hasMessages: true, threadId: "test", children: composer })
    )
    expect(html).toContain("data-original-composer")
    expect(html).not.toContain("data-homepage3")
    expect(html).not.toContain("think.webp")
  })
  it("uses the existing composer and scopes homepage layout to ordinary empty chats", () => {
    const source = readFileSync(
      new URL("../components/chat/ChatContainer.tsx", import.meta.url),
      "utf8"
    )
    expect(source).toContain(
      'const showHomepage3 = surface === "default" && !sideComposer && !managedTurn'
    )
    expect(source).toContain(
      "!currentThread?.metadata?.botId && !currentThread?.metadata?.requirementId"
    )
    const homepageGuard = source.slice(source.indexOf("const showHomepage3 ="), source.indexOf("return React.createElement(", source.indexOf("const showHomepage3 =")))
    expect(homepageGuard).toContain("visible && !showCustomizeView && !deferWorkflowCardReads")
    expect(homepageGuard).toContain("!restoredBotDraft && !restoredBotDraftError")
    expect(homepageGuard).toContain("!currentThread?.metadata?.botWorkId && !currentThread?.metadata?.botLocalConversation")
    expect(source).toContain("<Homepage3 active={showHomepage3} hasMessages={threadMessages.length > 0} threadId={threadId}>")
    expect(source).not.toContain('showHomepage3 ? "hidden" : "contents"')
    expect(source).toContain("<WorkspacePicker")
    expect(source).toContain('minHeight: "var(--homepage3-textarea-min-height, 44px)"')
  })
})
