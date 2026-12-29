import { createElement as h } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import type { Thread } from "@/types"
import { isSidebarChat } from "../../../../shared/chat-sidebar"
import { sidebarGuard } from "@/lib/chat-sidebar-directory"
import { TooltipProvider } from "@/components/ui/tooltip"
import { ThreadListItem, ThreadProjectHeader } from "./ThreadSidebar"
import { SectionHeading } from "./SectionHeading"
import * as sections from "./sidebar-sections"

const localWork = {
  botId: "bot", botHostId: "local", botWorkId: "work", botAudienceKey: "desktop"
}
const remoteInbox = { targetKind: "inbox", remoteState: "historical", remoteReadOnly: true }
const btwId = "btw-a51423d3-0101-4502-b250-3cd170f07629-1231584a-8487-4f1f-a9bf-f8b292143c77"
const row = (metadata: Record<string, unknown> = {}): Thread => ({
  thread_id: "chat", title: "Synthetic session", status: "idle",
  created_at: new Date(1), updated_at: new Date(1), metadata
})

describe("ordinary sidebar membership", () => {
  it.each([
    ["ordinary", "chat", {}, true],
    ["auxiliary BTW", btwId, {}, false],
    ["BTW under a local Bot", btwId, localWork, false],
    ["desktop private work", "work", localWork, true],
    ["independent IM work", "im-work", { ...localWork, botAudienceKey: "im:group", botMockBindingId: "binding", botMockTransport: "im" }, true],
    ["legacy independent IM work", "im-work", { ...localWork, botAudienceKey: "im:group", botMockBindingId: "binding" }, true],
    ["private Bot main thread", "private", { botId: "bot", botHostId: "local", botAudienceKey: "desktop" }, false],
    ["group work", "group", { ...localWork, botGroupId: "group" }, false],
    ["remote Bot work", "remote-bot", { ...localWork, botHostId: "cloud" }, false],
    ["remote ordinary history", "remote", remoteInbox, true],
    ["project session", "project", { harnessFeature: { projectId: "p", slug: "s" } }, false],
    ["requirement conversation", "requirement", { requirementId: "req" }, false],
    ["provisional requirement", "draft", { productDraftInit: true }, false]
  ] as const)("preserves sidebar filtering for %s", (_name, id, metadata, expected) => {
    expect(isSidebarChat(id, metadata)).toBe(expected)
  })

  it("keeps remote inbox history read-only via the existing sidebar guard", () => {
    expect(sidebarGuard(row(remoteInbox), "session")).toMatchObject({ inbox: true, readOnly: true })
  })
})

function markup(options: Partial<Parameters<typeof ThreadListItem>[0]> = {}) {
  return renderToStaticMarkup(h(TooltipProvider, null, h(ThreadListItem, {
    thread: row(), isLoading: false, hasPendingApproval: false, hasPendingUserInput: false,
    hasContextReminder: false, scheduledTaskLoading: false, isExporting: false, isSelected: false,
    isEditing: false, isUnread: false, editingTitle: "",
    onSelect: vi.fn(), onDelete: vi.fn(), onExport: vi.fn(), onRunFinished: vi.fn(),
    onProjectEdit: vi.fn(), onStartEditing: vi.fn(), onSaveTitle: vi.fn(),
    onCancelEditing: vi.fn(), onEditingTitleChange: vi.fn(), ...options
  })))
}

describe("workspace activity", () => {
  it.each([
    [true, true, 1],
    [true, false, 0],
    [false, true, 0],
    [false, false, 0]
  ] as const)("collapsed=%s running=%s shows %d spinner", (isCollapsed, hasRunningThread, count) => {
    const html = renderToStaticMarkup(h(TooltipProvider, null, h(ThreadProjectHeader, {
      projectKey: "a", name: "Alpha", defaultName: "Alpha", path: "/a", session: "session",
      workspaceProject: null, guideEligible: false, hasCustomName: false, threadCount: 3,
      isManagedInbox: false, isPinned: true, isCollapsed, isHovered: false, hasSelectedThread: false,
      hasContextReminderThread: false, hasRunningThread, isUnread: true, onProjectEdit: vi.fn(),
      setHoveredProjectKey: vi.fn(), toggleProject: vi.fn(), toggleProjectPin: vi.fn(),
      renameProject: vi.fn(), createProjectThread: vi.fn(), openProjectDeleteDialog: vi.fn()
    })))
    expect(html.match(/motion-safe:animate-spin/g) ?? []).toHaveLength(count)
    expect(html.includes('aria-description="有会话正在运行"')).toBe(Boolean(count))
    expect(html).toContain("bg-status-info")
    expect(html).toContain(`aria-expanded="${!isCollapsed}"`)
    expect(html).not.toContain("data-workspace-handle")
  })

  it("only summarizes activity on the folded section and retains the pending dot", () => {
    const folded = new Set<string>(["workspaces"])
    const mock = vi.spyOn(sections, "useCollapsedSections").mockReturnValue(folded)
    try {
      const render = (running: boolean) => renderToStaticMarkup(
        h(SectionHeading, { section: "workspaces", pending: true, running })
      )
      expect(render(true)).toContain("有待处理的会话")
      expect(render(true)).toContain("motion-safe:animate-spin")
      expect(render(false)).not.toContain("motion-safe:animate-spin")
      folded.clear()
      expect(render(true)).not.toContain("motion-safe:animate-spin")
    } finally {
      mock.mockRestore()
    }
  })
})

describe("shared row action presentation", () => {
  it("keeps ordinary and project fallback hover icons, without focusable row or compact dropdown", () => {
    const html = markup()
    expect(html).toContain("lucide-tag")
    expect(html).toContain("lucide-pencil")
    expect(html).toContain("lucide-trash2")
    expect(html).not.toContain('aria-label="更多会话操作"')
    expect(html).not.toMatch(/data-sidebar-thread-id="chat"[^>]*tabindex="0"/i)
  })

  it("opts product rows into only the compact menu, with no pin control", () => {
    const html = markup({ compactActions: true })
    expect(html).toContain('aria-label="更多会话操作"')
    expect(html).not.toContain("lucide-tag")
    expect(html).not.toContain('aria-label="置顶会话"')
    expect(html).toMatch(/data-sidebar-thread-id="chat"[^>]*tabindex="0"/i)
  })

  it("preserves ordinary controlled rows' existing pin and more controls", () => {
    const html = markup({ controls: {
      preferences: { session: "session", temporary: false, revision: 0, sort: "updated", pins: [] },
      disabled: false, index: -1, origin: "workspace", change: vi.fn()
    } })
    expect(html).toContain('aria-label="更多会话操作"')
    expect(html).toContain('aria-label="置顶会话"')
    expect(html).toMatch(/data-sidebar-thread-id="chat"[^>]*tabindex="0"/i)
  })

  it("does not expose write actions on read-only remote fallback rows", () => {
    const html = markup({ thread: row(remoteInbox), readOnly: true })
    expect(html).not.toContain("lucide-pencil")
    expect(html).not.toContain("lucide-trash2")
    expect(html).not.toContain('aria-label="更多会话操作"')
  })

  it("keeps managed local Bot delete hover action disabled", () => {
    const html = markup({ thread: row(localWork) })
    expect(html).toContain("lucide-trash2")
    expect(html).toMatch(/aria-disabled="true"[^>]*>\s*<svg[^>]*class="[^"]*lucide-trash2/)
  })
})
