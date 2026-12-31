import { describe, it, expect } from "vitest"
import { agentToolStates, toolPhaseLabel } from "./live-tool-phases"
import { getWorkerToolUiKey } from "./worker-tool-result-key"
import type { AgentToolBatch } from "../../../shared/tool-phase"
import type { Message } from "../types"

const call = { id: "read", name: "read_file", args: {} }
const parent: Message = { id: "a", role: "assistant", content: "", created_at: new Date(),
  tool_calls: [call, { ...call, id: "b" }] }
const receipt: Message = { ...parent, role: "tool", id: "receipt", tool_calls: undefined, tool_call_id: "b" }
const batch: AgentToolBatch = { parentId: "a", slots: [
  { callId: "read", slot: 0, phase: "admitting" },
  { callId: "b", slot: 1, phase: "settled" }
] }

describe("agent tool phases", () => {
  it("keeps siblings after an early result without shadowing the receipt", () => {
    const result = getWorkerToolUiKey("a", "b", 1)
    const states = agentToolStates([parent, receipt], batch, new Map([[result, {}]]))
    expect(states?.size).toBe(1)
    expect(toolPhaseLabel(states?.get(getWorkerToolUiKey("a", "read", 0)))).toBe("等待准入")
    expect(toolPhaseLabel(agentToolStates([parent], batch, new Map())?.get(result)))
      .toBe("执行结束，等待结果")
  })
  it("rejects ambiguous identities, a newer assistant, or calls in the wrong order", () => {
    const row = { ...parent, id: "a2", provider_source_id: "a", provider_occurrence: 2 }
    expect(agentToolStates([parent, row], batch, new Map())).toBeUndefined()
    expect(agentToolStates([parent, row], {
      ...batch, provider_source_id: "a", provider_occurrence: 2
    }, new Map())?.size).toBe(2)
    expect(agentToolStates([parent, { ...row, tool_calls: undefined }], batch, new Map())).toBeUndefined()
    expect(agentToolStates([{ ...parent, tool_calls: [call, call] }], batch, new Map())).toBeUndefined()
    expect(agentToolStates([{ ...parent, tool_calls: parent.tool_calls!.slice().reverse() }], batch, new Map())).toBeUndefined()
  })
  it("honours worker turn scopes and omits structured submissions", () => {
    const row = { ...parent, id: "worker-turn-w-3::a", worker_provider_identity: true as const }
    expect(agentToolStates([row], batch, new Map(), 3)?.size).toBe(2)
    expect(agentToolStates([row], batch, new Map(), 2)).toBeUndefined()
    expect(agentToolStates([{ ...parent, tool_calls: [{ ...call, name: "structured_output" }] }],
      batch, new Map())).toBeUndefined()
  })
})
