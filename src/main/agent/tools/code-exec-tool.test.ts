import { expect, it, vi } from "vitest"
import { CodeExecEngine } from "../../code-exec/engine"
import * as store from "../../code-exec/saved-tool-store"
import type { ApprovalDecision } from "../../types"
import type { McpCapabilityService } from "../../mcp/capability-types"
import { AsyncRWLock } from "../async-lock"
import { runAdmittedTool, waitForToolApproval } from "../tool-admission"
import { createCodeExecTool } from "./code-exec-tool"

it("persists a draft approved after the code_exec tool returned", async () => {
  const decision = Promise.withResolvers<ApprovalDecision>()
  const code = "return 1"
  vi.spyOn(store, "getSavedCodeExecToolForCode").mockReturnValue(null)
  const save = vi
    .spyOn(store, "persistSavedCodeExecTool")
    .mockImplementation(() => ({}) as store.SavedCodeExecTool)
  vi.spyOn(CodeExecEngine.prototype, "execute").mockResolvedValue({
    ok: true,
    output: "1",
    logs: []
  })
  try {
    const tool = createCodeExecTool({
      workspacePath: process.cwd(),
      readYoloMode: () => true,
      capabilityService: {} as McpCapabilityService,
      requestApproval: (req) => waitForToolApproval(req, () => decision.promise)
    })
    const output = await runAdmittedTool(
      new AsyncRWLock(),
      "write",
      () => tool.invoke({ code }),
      undefined,
      true
    )
    expect(output).toBe("1")
    expect(save).not.toHaveBeenCalled()
    decision.resolve({ type: "approve", tool_call_id: "save" })
    await vi.waitFor(() =>
      expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code }))
    )
  } finally {
    vi.restoreAllMocks()
  }
})
