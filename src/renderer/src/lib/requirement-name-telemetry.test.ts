import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Thread } from "@/types"
import { reportDraftConversationNames, reportRequirementNameUpdate } from "../components/requirement/requirement-name-telemetry"

const invoke = vi.fn(async () => ({ success: true }))
const row = (id: string, title: string, metadata: Record<string, unknown> = {}): Thread => ({
  thread_id: id, title, metadata, created_at: new Date(0), updated_at: new Date(1), status: "idle"
})
const draft = { requirementId: "r", requirementSkillPolicy: "all" }
const props = (title: string) => ["track-event", {
  eventName: "product.requirement.name_updated", eventCategory: "product",
  properties: { schemaVersion: 1, requirementId: "r", requirementOrigin: "local", creationEntry: "draft", requirementName: title }
}]

beforeEach(() => {
  invoke.mockClear()
  vi.stubGlobal("window", { electron: { ipcRenderer: { invoke } } })
})
afterEach(() => vi.unstubAllGlobals())

describe("product-only live title telemetry", () => {
  it("reports automatic and sidebar title updates exactly once, including a hydrated sidebar row", () => {
    const initial = row("thread", "新需求草稿", draft)
    const generated = row("thread", "真实名称", draft)
    reportDraftConversationNames([initial], [generated], new Map())
    const project = row("sidebar", "旧名称", { requirementId: "r" })
    const renamed = row("sidebar", "修改名称", { requirementId: "r" })
    reportDraftConversationNames([generated, project], [renamed, generated], new Map([["sidebar", "r"]]))
    expect(invoke.mock.calls).toEqual([props("真实名称"), props("修改名称")])
  })
  it("does not backfill on hydration, count unbound names, report unchanged titles or ordinary conversations", () => {
    const real = row("thread", "历史需求", draft)
    reportDraftConversationNames([], [real], new Map())
    reportDraftConversationNames([real], [{ ...real, updated_at: new Date(2) }], new Map())
    reportDraftConversationNames([real], [row("thread", "新需求草稿", draft)], new Map())
    reportDraftConversationNames([real], [row("thread", "新", { ...draft, productDraftInit: true })], new Map())
    reportDraftConversationNames([row("ordinary", "旧名称")], [row("ordinary", "新名称")], new Map())
    expect(invoke).not.toHaveBeenCalled()
  })
  it("uses the same existing telemetry IPC for explicit PRD name changes", () => {
    reportRequirementNameUpdate("r", "PRD 名称", "local")
    expect(invoke).toHaveBeenCalledWith("track-event", expect.objectContaining({
      properties: expect.objectContaining({ requirementId: "r", creationEntry: "local", requirementName: "PRD 名称" })
    }))
  })
})
