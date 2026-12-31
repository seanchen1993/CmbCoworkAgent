import { describe, expect, it } from "vitest"
import { sanitizeDesignNavigationTarget, type DesignTarget } from "../components/design/use-design-workspace-controller"
import type { SessionMeta } from "../components/design/types"
import { getDesignWorkspaceContentKey } from "../components/design/use-design-workspace-shell"

const session = (id: string, groupId?: string) => ({ id, title: id, createdAt: 1, updatedAt: 1, ...(groupId ? { groupId } : {}) }) as SessionMeta

describe("design workspace navigation target validation", () => {
  it("drops deleted sessions and groups while preserving drafts", () => {
    const draft = { kind: "draft", draft: {} as never } satisfies DesignTarget
    expect(sanitizeDesignNavigationTarget(draft, [], [])).toBe(draft)
    expect(sanitizeDesignNavigationTarget({ kind: "session", id: "gone", groupId: null, entryIntent: "restore" }, [], [])).toBeNull()
    expect(sanitizeDesignNavigationTarget({ kind: "group", id: "gone" }, [], [])).toBeNull()
  })

  it("refreshes a session target when its group membership changes", () => {
    const target: DesignTarget = { kind: "session", id: "ds_a", groupId: "old", entryIntent: "restore" }
    expect(sanitizeDesignNavigationTarget(target, [session("ds_a", "new")], [{ id: "new" }])).toMatchObject({
      kind: "session", id: "ds_a", groupId: "new"
    })
  })

  it("forces a DesignView remount when a draft materializes into a session", () => {
    const draft = { kind: "draft", draft: { draftId: "same-id" } } as never
    const session = { kind: "session", id: "same-id" } as never
    expect(getDesignWorkspaceContentKey({ target: draft } as never)).toBe("draft:same-id")
    expect(getDesignWorkspaceContentKey({ target: session } as never)).toBe("session:same-id")
  })
})
