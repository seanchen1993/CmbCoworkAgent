import { readFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { Homepage } from "../components/chat/Homepage"

vi.mock("../components/chat/welcome-home-actions", () => ({ openWelcomeMode: vi.fn() }))
vi.mock("@/lib/store", () => ({
  useAppStore: (selector: (state: { accountRevision: number }) => unknown) =>
    selector({ accountRevision: 0 })
}))

const composer = createElement("form", { "data-original-composer": true })

describe("Homepage", () => {
  it("renders the slogan above the composer and four ordered navigation buttons below it, with no greeting or skill strip", () => {
    const html = renderToStaticMarkup(
      createElement(Homepage, { active: true, hasMessages: false, threadId: "test", children: composer })
    )
    expect(html).not.toContain("欢迎你")
    expect(html.replace(/<[^>]+>/g, "")).toContain("让想法启动，让成果发生")
    expect(html).toMatch(/让想法<img[^>]+think\.webp[^>]*\/>启动/)
    expect(html.indexOf("Bots")).toBeLessThan(html.indexOf("产品模式"))
    expect(html).toContain("设计模式")
    expect(html.indexOf("产品模式")).toBeLessThan(html.indexOf("设计模式"))
    expect(html.indexOf("设计模式")).toBeLessThan(html.indexOf("项目模式"))
    expect(html.indexOf("data-homepage-header")).toBeLessThan(html.indexOf("data-original-composer"))
    expect(html.indexOf("data-homepage-modes")).toBeGreaterThan(
      html.indexOf("data-original-composer")
    )
    expect(html).not.toContain("精品技能")
    expect(html).toContain("rounded-full")
    expect(html).toContain("oklch(from var(--primary)")
    expect(html).toContain("calc(c * 1.45)")
    expect(html).toContain("group-hover:[clip-path:circle(150%_at_19px_50%)]")
    expect(html).toContain("group-hover:-translate-y-[70%]")
    expect(html).toContain("group-hover:delay-[160ms]")
    expect(html).toContain("motion-reduce:transition-none")
    expect(html).toContain("text-primary-foreground")
    expect(html).toContain("active:border-[color:var(--animated-gradient-start)]")
    expect(html).toContain("hover:border-[color:var(--animated-gradient-start)]")
  })
  it("does not show the welcome UI in other chat states", () => {
    const html = renderToStaticMarkup(
      createElement(Homepage, { active: false, hasMessages: true, threadId: "test", children: composer })
    )
    expect(html).toContain("data-original-composer")
    expect(html).not.toContain("data-homepage")
    expect(html).not.toContain("think.webp")
  })
  it("uses the existing composer and scopes homepage layout to ordinary empty chats", () => {
    const source = readFileSync(
      new URL("../components/chat/ChatContainer.tsx", import.meta.url),
      "utf8"
    )
    expect(source).toContain(
      'const showHomepage = surface === "default" && !sideComposer && !managedTurn'
    )
    expect(source).toContain(
      "!currentThread?.metadata?.botId && !currentThread?.metadata?.requirementId"
    )
    const homepageGuard = source.slice(source.indexOf("const showHomepage ="), source.indexOf("return React.createElement(", source.indexOf("const showHomepage =")))
    expect(homepageGuard).toContain("visible && !showCustomizeView && !deferWorkflowCardReads")
    expect(homepageGuard).toContain("!restoredBotDraft && !restoredBotDraftError")
    expect(homepageGuard).toContain("!currentThread?.metadata?.botWorkId && !currentThread?.metadata?.botLocalConversation")
    expect(source).toContain("<Homepage active={showHomepage && !isDraftCreation} hasMessages={threadMessages.length > 0} threadId={threadId}>")
    expect(source).not.toContain('showHomepage ? "hidden" : "contents"')
    expect(source).toContain("<WorkspacePicker")
    expect(source).toContain('minHeight: isDraftCreation ? "120px" : "var(--homepage-textarea-min-height, 44px)"')
  })
})
